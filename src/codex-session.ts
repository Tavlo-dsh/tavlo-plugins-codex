/** One persistent Codex app-server and native thread for one DSH conversation. */
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { SessionOperations } from './operation-binding.ts'
import type { Operation } from './operation-store.ts'
import type { FinishReason, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { AppServer, ServerHandlers } from './app-server.ts'
import { RpcError } from './app-server.ts'
import { AsyncQueue, abortReason, untilAborted } from './async-queue.ts'
import { DEFAULT_MODEL_ID, MIRROR_TOOL_NAME } from './constants.ts'
import { providerLlmError } from './llm-error.ts'
import { restricted, TOOL_TYPES } from './events.ts'
import { ReceiptLimit, ToolResults, terminalItem, type Receipt } from './tool-results.ts'
import type { ToolOutcome } from './events.ts'
import { mirrorArgs } from './mirror-args.ts'
import { resolveCodexEffort } from './models.ts'
import { APPROVAL_METHODS, approvedFileTargets, canApproveOnce, permissionReason, permissionResult } from './permissions.ts'
import type { ModelInfo, NativeItem, RpcNotification, RpcRequest, UserInput as NativeInput } from './protocol.ts'
import { positiveInteger, record, text, turnDurationMs } from './protocol.ts'
import { answerElicitation, filterCodexAnswers, toDshQuestions } from './questions.ts'
import type { AskQuestions } from './questions.ts'
import { nativeReplayState, readNativeReplay, unseenUserInput } from './request-input.ts'
import type { ImageRef, UserInput } from './request-input.ts'
import { StepBlocks } from './stream-blocks.ts'
import { goalSchema, initialNativeState, nativeStateSchema } from './native-state.ts'
import type { NativeState } from './native-state.ts'
import { UsageTracker } from './usage-tracker.ts'
import { NativeControls, collaborationMode, sameNativeGoal, goalLimited } from './native-controls.ts'
import { GoalExecution } from './goal-execution.ts'
import type { Mode } from './native-controls.ts'
import { NativeAgents, ownsAgent, runningAgent, visibleAgentMessage } from './native-agents.ts'
import { NativeLifecycle } from './native-lifecycle.ts'
import { HostGoalBridge, type HostGoalPort } from './host-goal.ts'
import type { NativeImageStore } from './native-images.ts'
import { NativeProgress } from './native-progress.ts'
import { classifyFailure, NativeDiagnostics, PERMISSION_SYNC_FAILURE } from './native-diagnostics.ts'
import { fetchCodexModels } from './models.ts'
import { codexInitializeParams } from './client-identity.ts'

export interface PermissionAsk { readonly reason: string; readonly callId?: string }
export type AskFn = (request: PermissionAsk, signal: AbortSignal) => Promise<ApprovalOutcome>
export interface StepRequest {
  readonly textOnlyImages?: boolean
  readonly messages: readonly RequestMessage[]
  readonly signal?: AbortSignal
  readonly model: string
  readonly reasoningEffort?: string
  readonly currentTurnMessageIds: ReadonlySet<string>
}
export interface CodexSessionDeps {
  /** The DSH entry always supplies this. Pure protocol peers can run without a host. */
  readonly operations?: SessionOperations
  readonly hostGoal?: HostGoalPort
  readonly dshSessionId: string
  readonly cwd: string
  readonly provider: string
  readonly clientName?: string
  readonly fastMode?: boolean
  readonly now?: () => number
  readonly sentMessageIds: ReadonlySet<string>
  readonly inheritedReplay?: ReturnType<typeof readNativeReplay>
  readonly nativeState: NativeState
  publishNativeState(state: NativeState): void
  onNativeName?(name: string): void
  readonly cancelGraceMs: number
  readonly after: Promise<void>
  isCurrent?(): boolean
  startServer(handlers: ServerHandlers): AppServer
  policy(): Record<string, unknown>
  readImage(ref: ImageRef, signal: AbortSignal): Promise<Uint8Array>
  imageStore?(): NativeImageStore | undefined
  onModels(models: readonly ModelInfo[]): void
  onDefaultModel?(model: string): void
  onContextWindow(model: string, capacity: number): void
  askQuestion: AskQuestions
  warn(message: string): void
}
type ReaderEvent =
  | { type: 'text' | 'reasoning'; text: string }
  | { type: 'tool'; key: string; args: string }
  | { type: 'end'; reason: FinishReason }
  | { type: 'failure'; error: Error }
interface PendingRequest {
  message: RpcRequest
  fileScope?: Receipt['fileScope']
  key: string
  turn: AbortSignal
  cancel: AbortController
  timer: ReturnType<typeof setTimeout>
  bytes: number
  asking: boolean
}
interface QueuedInput { input: UserInput; request: StepRequest; receipt?: Operation }
interface PermissionBoundary { turnId: string; completed(status: string): void }
interface StagedEvents { frames: RpcNotification[]; bytes: number }
const PROGRESS_KIND = new Map([
  ['item/commandExecution/outputDelta', 'commandExecution'], ['item/fileChange/outputDelta', 'fileChange'],
  ['item/fileChange/patchUpdated', 'fileChange'], ['item/mcpToolCall/progress', 'mcpToolCall'],
])
const NEVER = new AbortController().signal
const PERMISSION_CONTINUATION = 'DSH 已按用户刚刚选择的权限停止上一原生回合，并用新的沙箱和审批设置接续同一任务。请根据线程历史继续尚未完成的工作；不要重新执行已完成的操作。中断时尚未确认结果的操作应先检查实际状态，再决定是否重试。'
const ABORTED: FinishReason = { kind: 'aborted', failure: { message: '已停止', code: 'ABORTED' } }

// AsyncUserInputQuestion has no request id. Show it once as text, never
// invent a server response or present a control that cannot deliver an answer.
function asyncQuestions(item: NativeItem): string {
  if (item.delivery !== 'async' || !Array.isArray(item.questions) || !item.questions.length) return ''
  const lines: string[] = []
  let size = 0
  for (const raw of item.questions) {
    const q = record(raw)
    if (q.isSecret === true || !text(q.title).trim()) continue
    const options = Array.isArray(q.options) ? q.options.filter((v): v is string => typeof v === 'string' && !!v.trim()) : []
    const row = [text(q.title), ...options.map(option => `- ${option}`)].join('\n')
    if ((size += row.length + 2) > 32_000) { lines.push('异步问题内容过长，部分内容未展示。'); break }
    lines.push(row)
  }
  return lines.length ? [...lines, '原生端未提供直接回答通道，不能在此卡片回复。'].join('\n\n') : ''
}

/** Broadcast notification whose aborting waiters are actually removed. */
class Changes {
  private waiters = new Set<() => void>()
  notify(): void { for (const wake of [...this.waiters]) wake() }
  next(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortReason(signal))
    return new Promise((resolve, reject) => {
      const clean = (): void => { this.waiters.delete(wake); signal.removeEventListener('abort', abort) }
      const wake = (): void => { clean(); resolve() }
      const abort = (): void => { clean(); reject(abortReason(signal)) }
      this.waiters.add(wake)
      signal.addEventListener('abort', abort, { once: true })
    })
  }
}

export class CodexSession {
  private server: AppServer | undefined
  private threadId: string | undefined
  private turnId: string | undefined
  private staged?: StagedEvents
  private interrupted = false
  private readonly closedTurns = new Set<string>()
  private completedPlan?: NativeState['plan']
  private signingPlan?: Promise<void>
  private readonly childTurns = new Map<string, AbortSignal>()
  private readonly compacted = new Set<string>()
  private overloaded = false
  private overloadTimer?: ReturnType<typeof setTimeout>
  private turnStartedAt: number | undefined
  private defaultModel: string | undefined
  private defaultEffort: string | null = null
  private appliedModel = DEFAULT_MODEL_ID
  private readonly sent: Set<string>
  private readonly reserved = new Set<string>()
  private readonly events = new AsyncQueue<ReaderEvent>()
  private readonly changes = new Changes()
  private readonly calls: ToolResults
  private readonly requests = new Map<RpcRequest['id'], PendingRequest>()
  private readonly seenRequests = new Set<RpcRequest['id']>()
  private requestBytes = 0
  private queued: QueuedInput[] = []
  private activeOperation?: string
  private startupRetry?: string
  private submitting = false
  private dispatchSignal?: AbortSignal
  private readonly queueRevocations = new Set<Promise<void>>()
  private readonly localSteers = new Map<string, { id: string; phase: 'pending' | 'rejected' | 'accepted' | 'unknown' }>()
  private readonly streamed = new Map<string, string>()
  private readonly finalized = new Set<string>()
  private readonly hiddenItems = new Set<string>()
  private childInputUnsupported = false
  private busy = false
  private turnAbort = new AbortController()
  private readonly lifetime = new AbortController()
  private cancellation: Promise<void> | undefined
  private finishCancellation: (() => void) | undefined
  private terminalStop?: { call: Receipt; ack: PromiseWithResolvers<boolean>; controller: AbortController }
  private failure: Error | undefined
  private failureRead = false
  private nativeState: NativeState
  private readonly usageTracker: UsageTracker
  private startupUsage: RpcNotification[] = []
  private initialization: Promise<void> | undefined
  private controlling = false
  // Titles are metadata, not execution settings. One writer plus one coalesced successor.
  private titleWrite?: { title: string; pinned: boolean; done: Promise<void> }
  private nextTitle?: { title: string; pinned: boolean; signal?: AbortSignal; completion: PromiseWithResolvers<void> }
  private readonly controls: NativeControls
  private goalBoundary: Promise<void> = Promise.resolve()
  private hostGoalUpdates: Promise<void> = Promise.resolve()
  private readonly hostGoals: HostGoalBridge
  private independent?: GoalExecution
  private preparingHost?: { observed: boolean }
  private childrenBoundary: Promise<void> = Promise.resolve()
  private readonly agents: NativeAgents
  private readonly lifecycle: NativeLifecycle
  private lifecycleTimer: ReturnType<typeof setTimeout> | undefined
  private modelsReady: Promise<void> = Promise.resolve()
  private nativeModels: readonly ModelInfo[] = []
  private readonly progress: NativeProgress
  private readonly diagnostics: NativeDiagnostics
  private readonly now: () => number
  private progressTimer: ReturnType<typeof setTimeout> | undefined
  private appliedPolicy: string | undefined
  private activeRequest: StepRequest | undefined
  private permissionUpdates: Promise<void> = Promise.resolve()
  private permissionSyncing = false
  private permissionBoundary: PermissionBoundary | undefined
  private permissionAbort = new AbortController()
  private permissionTransition?: AbortController
  private handoff?: ReturnType<HostGoalBridge['permissionHandoff']>
  private readonly startupTurns = new Set<string>()

  constructor(private readonly deps: CodexSessionDeps) {
    this.sent = new Set(deps.sentMessageIds)
    this.nativeState = structuredClone(deps.nativeState ?? initialNativeState())
    for (const id of this.nativeState.sentInputIds) this.sent.add(id)
    this.usageTracker = new UsageTracker(this.nativeState.usage, false)
    this.controls = new NativeControls({
      state: () => this.nativeState,
      canEditGoal: () => !this.hostGoals.managed() && this.deps.isCurrent?.() !== false,
      update: patch => this.updateState(patch),
      request: (method, params) => method === 'thread/goal/set' && params.status === 'active' && this.deps.operations
        ? this.activateGoal(params, this.deps.operations) : this.server!.request(method, { ...params, threadId: this.threadId }),
    })
    this.hostGoals = new HostGoalBridge({ host: deps.hostGoal, state: () => this.nativeState,
      bind: hostGoal => this.updateState({ hostGoal }), controls: this.controls,
      request: (method, params) => this.server!.request(method, { ...params, threadId: this.threadId }),
    })
    this.agents = new NativeAgents(() => this.nativeState, agents => {
      for (const [id, old] of Object.entries(this.nativeState.agents)) {
        if (old.activeTurnId && old.activeTurnId !== agents[id]?.activeTurnId) this.finishChild(id, old.activeTurnId)
      }
      this.updateState({ agents })
    })
    this.lifecycle = new NativeLifecycle({ state: () => this.nativeState, agents: this.agents, signal: this.lifetime.signal,
      request: (method, params) => this.server!.request(method, params) })
    this.progress = new NativeProgress(() => this.nativeState, (patch, final) => final ? this.updateState(patch) : this.deferState(patch))
    this.calls = new ToolResults(deps.dshSessionId, {
      progress: this.progress, output: key => this.nativeState.tools[key],
      viewRoot: deps.cwd,
      imageStore: () => deps.imageStore?.(), wake: () => this.changes.notify(), warn: message => deps.warn(message),
    })
    this.diagnostics = new NativeDiagnostics(() => this.nativeState, diagnostics => this.updateState({ diagnostics }))
    this.now = deps.now ?? Date.now
  }
  get sentMessageIds(): ReadonlySet<string> { return this.sent }
  get state(): NativeState { return structuredClone(this.nativeState) }
  patch(callId: string, page: number): string | undefined {
    if (this.failure || this.deps.isCurrent?.() === false) return
    return this.calls.patch(callId, page)
  }
  get replaceable(): boolean { return this.failure !== undefined && this.failureRead }
  private async activateGoal(params: Record<string, unknown>, ops: SessionOperations): Promise<unknown> {
    const { goal, hostGoal } = this.nativeState, host = this.hostGoals.current()
    if (!goal || goalLimited(goal) || goal.status === 'complete') throw new Error('原生目标不允许恢复。')
    const signal = this.dispatchSignal ?? this.lifetime.signal
    const current = () => !this.failure && !signal.aborted && this.deps.isCurrent?.() !== false && !this.preparingHost?.observed &&
      isDeepStrictEqual(this.nativeState.goal, goal) && isDeepStrictEqual(this.nativeState.hostGoal, hostGoal) && isDeepStrictEqual(host, this.hostGoals.current())
    const { operationId } = await ops.admitAction('goal', JSON.stringify([hostGoal, goal]))
    if (!await ops.claim(operationId, { signal, current }) || !current()) {
      await ops.notSent(operationId)
      throw new Error('原生目标授权已改变，未派发。')
    }
    try {
      const result = await this.server!.request('thread/goal/set', { ...params, threadId: this.threadId })
      const confirmed = goalSchema.parse(record(result).goal)
      if (!sameNativeGoal(goal, confirmed) || confirmed.status !== 'active' || confirmed.updatedAt < goal.updatedAt || confirmed.tokenBudget !== goal.tokenBudget) throw new Error('目标回执冲突。')
      await ops.ack(operationId)
      return result
    } catch {
      await ops.unknown(operationId).catch(() => {})
      throw new Error(`原生目标操作 ${operationId} 结果未知，请核查原生线程，不要再次恢复。`)
    }
  }
  get checkpoint(): ReturnType<typeof readNativeReplay> {
    // A fork source is never a checkpoint of the new owner, even on startup failure.
    if (this.threadId === undefined) {
      const inherited = this.deps.inheritedReplay
      return inherited?.dshSessionId === this.deps.dshSessionId ? inherited : undefined
    }
    return {
      codexSessionId: this.threadId, dshSessionId: this.deps.dshSessionId,
      ...(this.turnId === undefined ? {} : { codexTurnId: this.turnId }),
    }
  }

  /** Native permissions are frozen per turn: interrupt, then continue once. */
  refreshPermissions(): Promise<void> {
    const update = this.permissionUpdates.then(() => this.syncPermissions())
    this.permissionUpdates = update.catch(() => undefined)
    return update
  }
  private async syncPermissions(): Promise<void> {
    if (!this.server || !this.threadId || this.failure || this.cancellation || this.deps.isCurrent?.() === false) return
    const transition = this.permissionTransition = new AbortController()
    const original = this.busy ? this.activeRequest : undefined
    const handoff = this.handoff = original && this.hostGoals.permissionHandoff()
    const signal = AbortSignal.any([this.lifetime.signal, transition.signal, original?.signal ?? NEVER])
    const check = (): void => {
      if (this.deps.isCurrent?.() === false || (original && original !== this.activeRequest) || handoff?.current() === false) transition.abort()
      signal.throwIfAborted()
    }
    this.permissionSyncing = true
    let boundary: PermissionBoundary | undefined
    try {
      const policy = this.deps.policy()
      if (JSON.stringify(policy) === this.appliedPolicy) return
      // A settings event may race the response to turn/start. Never interrupt
      // an unknown id or start a second turn until that submission settles.
      while (this.busy && !this.turnId) await this.changes.next(signal)
      check()
      let status: string | undefined
      if (this.busy && this.turnId) {
        const ended = new Promise<string>(resolve => { boundary = { turnId: this.turnId!, completed: resolve } })
        this.permissionBoundary = boundary
        this.diagnostics.set({ id: 'permissions', kind: 'permissions', severity: 'info', message: '权限已变更，正在停止旧回合并按新设置接续。' })
        this.permissionAbort.abort(new Error('Codex 权限已变更，取消旧回合输入请求。'))
        this.cancelRequests()
        this.stopChildren()
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.deps.cancelGraceMs)])
        const interrupted = this.sendInterrupt(boundary!.turnId)
          .catch(error => {
            // The turn may have naturally finished just before the interrupt.
            // Only its observed terminal event makes this race unambiguous.
            if (!this.busy && error instanceof RpcError) return
            throw error
          })
        const [terminal] = await untilAborted(Promise.all([ended, interrupted]), deadline)
        // turn/completed can extend these chains; capture them only after it.
        await untilAborted(Promise.all([this.childrenBoundary, this.goalBoundary]), deadline)
        status = terminal
      }
      check()
      // Coalesce further selections made while the old turn was stopping.
      const latest = this.deps.policy()
      await untilAborted(this.server.request('thread/settings/update', { threadId: this.threadId, ...latest }), signal)
      check()
      this.appliedPolicy = JSON.stringify(latest)
      if (status === 'interrupted' && this.activeRequest) {
        this.permissionBoundary = undefined
        await this.submit({ ids: [], blocks: [{ type: 'text', text: PERMISSION_CONTINUATION }] }, this.activeRequest, signal, true)
      }
      this.diagnostics.set({ id: 'permissions', kind: 'permissions', severity: 'info', message: 'Codex 已应用当前会话的沙箱与审批设置。' })
    } catch (error) {
      if (signal.aborted) {
        if (boundary && !this.failure && !original?.signal?.aborted && !this.busy) this.events.push({ type: 'end', reason: ABORTED })
        return
      }
      const failure = providerLlmError(PERMISSION_SYNC_FAILURE, 'CODEX_PERMISSION_UPDATE_FAILED')
      this.diagnostics.set({ id: 'permissions', kind: 'permissions', severity: 'error', message: failure.message })
      this.die(failure)
      throw failure
    } finally {
      if (this.permissionBoundary === boundary) this.permissionBoundary = undefined
      if (this.permissionTransition === transition) { this.permissionTransition = undefined; this.handoff = undefined }
      this.permissionSyncing = false
      this.changes.notify()
    }
  }

  async compact(request: StepRequest): Promise<void> {
    return this.control(request, async () => {
    this.updateState({ compaction: { status: 'requested' } })
    try { await this.server!.request('thread/compact/start', { threadId: this.threadId }) }
    catch (error) {
      this.updateState({ compaction: { status: 'failed' } })
      throw error
    }
    })
  }
  async setMode(mode: Mode, request: StepRequest): Promise<void> {
    await this.control(request, async () => {
      await this.modelsReady
      request.signal?.throwIfAborted()
      this.throwIfDead()
      await this.controls.setMode(mode, this.selectedModel(request.model), this.selectedEffort(request))
    })
  }
  async executePlan(request: StepRequest, valid: () => boolean, followup: () => void): Promise<void> {
    const { plan } = this.nativeState, ops = this.deps.operations, turnId = this.turnId
    const signal = request.signal ?? NEVER
    if (!ops || !turnId || this.signingPlan || this.completedPlan !== plan || !plan.final || !plan.text.trim() ||
        plan.turnId !== turnId || this.nativeState.mode.selected !== 'plan') throw new Error('没有可核验的本轮最终计划，未提交。')
    const permit = await ops.planPermit(turnId, plan.text, signal)
    const current = () => this.completedPlan === plan && this.nativeState.plan === plan && this.turnId === turnId &&
      !this.failure && !this.busy && !this.independent && !this.permissionSyncing && !this.controlling && valid()
    try {
      if (!current()) throw new Error('计划已失效，未提交。')
      await this.setMode('default', request)
    } catch { await permit.withdraw(); throw new Error('无法切回 Default，未提交计划。请核查当前模式。') }
    try {
      await (this.signingPlan = permit.submit(() => current() && this.nativeState.mode.selected === 'default', followup))
    } finally { this.signingPlan = undefined }
  }
  async setFast(enabled: boolean, request: StepRequest): Promise<void> {
    await this.control(request, () => this.controls.setFast(enabled))
  }
  async setName(title: string, pinned: boolean, request: StepRequest): Promise<void> {
    const { signal } = request
    signal?.throwIfAborted()
    this.throwIfDead()
    title = title.replace(/\s+/g, ' ').trim()
    if (!title || Buffer.byteLength(title) > 1024) throw new Error('会话名称需非空且不超过 1024 UTF-8 字节。')
    const active = this.titleWrite, next = this.nextTitle
    if (!pinned && (this.nativeState.name.pinned || active?.pinned || next?.pinned)) return
    if (active) {
      if (next?.title === title && next.pinned === pinned && !next.signal?.aborted) return next.completion.promise
      if (!next && active.title === title && active.pinned === pinned) return active.done
      next?.completion.reject(new Error('会话名称已被较新的修改取代。'))
      const completion = Promise.withResolvers<void>()
      this.nextTitle = { title, pinned, signal, completion }
      return completion.promise
    }
    // A fallback session/title may arrive during the first prompt, before the
    // host even calls stream(). It must not take the mode/goal/permission lock.
    const done = this.writeTitle(title, pinned, signal, this.ensureInitialized(request, signal ?? NEVER))
    this.titleWrite = { title, pinned, done }
    return done
  }
  private async writeTitle(title: string, pinned: boolean, signal: AbortSignal | undefined, ready = this.initialization): Promise<void> {
    try {
      await ready
      signal?.throwIfAborted()
      this.throwIfDead()
      if (!this.threadId || !this.server || this.permissionSyncing) throw new Error('会话状态未确认，未同步名称。')
      await this.controls.setName(title, pinned)
      this.throwIfDead()
    } finally {
      this.titleWrite = undefined
      const next = this.nextTitle
      if (next) {
        this.nextTitle = undefined
        const done = this.writeTitle(next.title, next.pinned, next.signal)
        this.titleWrite = { title: next.title, pinned: next.pinned, done }
        void done.then(next.completion.resolve, next.completion.reject)
      }
    }
  }
  async goal(action: 'get' | 'set' | 'pause' | 'resume' | 'clear' | 'budget', request: StepRequest, value?: string | number | null): Promise<string | undefined> {
    if (action !== 'get' && this.hostGoals.managed()) throw new Error('当前目标由 DSH 管理，请使用已有目标栏或 /goal 命令。')
    return this.control(request, async () => {
      if (action === 'get') await this.controls.getGoal()
      else if (action === 'set') await this.controls.setGoal(typeof value === 'string' ? value : '')
      else if (action === 'resume') return this.resumeIndependent(request.signal ?? NEVER)
      else if (this.independent && (action === 'pause' || action === 'clear')) {
        const run = this.independent
        if (!sameNativeGoal(run.original, this.nativeState.goal)) throw new Error('目标已被替换，不能控制其他原生任务。')
        run.stopping = true
        await this.controls.changeGoal('pause')
        if (!run.finished && run.turn && this.independent === run && sameNativeGoal(run.original, this.nativeState.goal)) {
          await this.interruptIndependent(run)
        }
        if (!run.finished) throw new Error('目标已暂停，但原生回合停止未确认，请先核查。')
        if (action === 'clear') await this.controls.changeGoal('clear')
        this.independent = undefined
      }
      else await this.controls.changeGoal(action, typeof value === 'number' || value === null ? value : undefined)
      return undefined
    }, action === 'pause' || action === 'clear' || action === 'get')
  }
  private async interruptIndependent(run: GoalExecution): Promise<void> {
    this.throwIfDead()
    if (run !== this.independent || run.finished || !run.turn || run.interrupted) return
    run.interrupted = true
    await this.server!.request('turn/interrupt', { threadId: this.threadId, turnId: run.turn })
  }
  private async pauseIndependent(run: GoalExecution): Promise<void> {
    if (this.hostGoals.managed() || this.failure || this.deps.isCurrent?.() === false) return
    const current = await this.controls.getGoal()
    this.throwIfDead()
    if (current?.status === 'active' && sameNativeGoal(run.original, current) && !this.hostGoals.managed()) {
      await this.controls.writeGoal(current, { status: 'paused' }, 'automatic')
    }
  }
  private finishIndependent(run: GoalExecution): void {
    if (!run.finished || !run.acknowledged || this.independent !== run || run.stopping) return
    this.independent = undefined
    this.goalBoundary = this.goalBoundary.then(() => this.pauseIndependent(run))
    void this.goalBoundary.catch(() => this.die(new Error('原生目标未确认暂停，请先核查原生线程。')))
  }
  private async resumeIndependent(signal: AbortSignal): Promise<string | undefined> {
    const original = await this.controls.getGoal()
    signal.throwIfAborted(); this.throwIfDead()
    if (!original || original.status === 'complete' || original.status === 'active' || this.hostGoals.managed()) throw new Error('目标已在执行、已完成、不存在或已被接管，不能再次启动。')
    if (goalLimited(original)) throw new Error('目标预算或用量已耗尽，不能继续。')
    const run = this.independent = new GoalExecution(original)
    this.dispatchSignal = signal
    try {
      try { await this.controls.writeGoal(original, { status: 'active' }, 'user') }
      catch (error) {
        // Completion can overtake the activation receipt. A stale active ACK
        // must never undo it or launch a replacement turn.
        if (!run.completed) throw error
        const latest = await this.controls.getGoal()
        if (!sameNativeGoal(original, latest) || latest?.status !== 'complete') throw error
      }
      await run.wait(this.deps.cancelGraceMs, AbortSignal.any([signal, this.lifetime.signal]))
      signal.throwIfAborted(); this.throwIfDead()
      if (!sameNativeGoal(original, this.nativeState.goal) || this.hostGoals.managed()) throw new Error('目标归属已改变，未追加任何任务。')
      if (!run.turn) {
        run.stopping = true
        await this.pauseIndependent(run)
        this.independent = undefined
        return '未确认独立目标的执行回合，未再次派工。请核对原生历史和实际结果。'
      }
      run.acknowledged = true
      this.finishIndependent(run)
      if (run.finished) await this.goalBoundary
      return undefined
    } catch (error) {
      run.stopping = true
      try {
        if (this.independent === run && sameNativeGoal(original, this.nativeState.goal)) {
          await this.pauseIndependent(run)
          if (signal.aborted && run.turn && !run.finished) await this.interruptIndependent(run)
        }
      } finally { if (this.independent === run) this.independent = undefined }
      throw error
    } finally { this.dispatchSignal = undefined }
  }
  async operations(argument: string): Promise<string> {
    const ops = this.deps.operations
    if (!ops) throw new Error('操作账本不可用。')
    const match = /^(?:(cancel|retry)\s+)?([0-9a-f-]{36})$/.exec(argument)
    if (argument && !match) throw new Error('用法：/codex operations [操作号]、cancel <未派发操作号> 或 retry <确认未发的线程启动号>')
    const state = await ops.snapshot()
    const op = match && state.operations.find(o => o.operationId === match[2])
    if (match && !op) throw new Error('当前会话中没有此操作。')
    if (match?.[1] === 'retry' && op) {
      if (this.initialization || this.failure || this.startupRetry || state.binding || state.operations.at(-1) !== op ||
          !['thread/start', 'thread/fork'].includes(op.kind) || !['notSent', 'cancelled'].includes(op.phase)) {
        throw new Error('只能明确重试最后一条确定未发的线程启动操作，不能重放原消息。')
      }
      this.startupRetry = op.operationId
      return `已登记一次线程启动重试 ${op.operationId}；下一次初始化重新核验，尚未启动或提交消息。`
    }
    if (match?.[1] === 'cancel' && op) {
      if (!['queued', 'prepared'].includes(op.phase)) throw new Error('只允许撤回未派发的操作；请核查原生线程。')
      await ops.cancel(op.operationId)
      const confirmed = ops.inspect().operations.find(o => o.operationId === op.operationId)
      if (confirmed?.phase !== 'cancelled') throw new Error('操作可能已经提交，取消未确认，先核查原生记录。')
      this.queued = this.queued.filter(entry => entry.receipt?.operationId !== op.operationId)
      for (const input of op.inputs) this.reserved.delete(input.id)
      return `已撤回未派发的操作 ${op.operationId}。`
    }
    const rows = op ? [op] : state.operations.filter((o, i) => i >= state.operations.length - 8 || o.journalStatus === 'pending' ||
      ['unknown', 'dispatching', 'queued', 'prepared'].includes(o.phase))
    return [`原生线程：${state.binding?.threadId ?? '未确认'}。签收不代表执行成功；结果未知须核查原生记录及实际产物，切勿重放。`,
      ...rows.map(o => `${o.operationId} · ${o.kind} · ${o.phase} · ${o.turnId ?? o.expectedTurnId ?? '轮次未确认'}${o.cancelRequested ? ' · 已请求取消' : ''}${o.journalStatus === 'pending' ? ' · 宿主记账待核实' : ''}`),
      ...(state.queue.length ? ['可用 /codex operations cancel <操作号> 撤回未发送的队列项。'] : []),
      ...(!state.binding && ['cancelled', 'notSent'].includes(state.operations.at(-1)?.phase ?? '') ? ['可用 /codex operations retry <操作号> 允许下次重新初始化。'] : [])].join('\n')
  }
  private canSteer(turn: string): boolean {
    return !!turn && !!this.server && this.busy && this.turnId === turn && !this.failure && !this.cancellation && !this.controlling &&
      !this.permissionSyncing && !this.permissionBoundary && !this.overloaded && !this.hostGoals.invalidated() && this.deps.isCurrent?.() !== false
  }
  /** The host command uses a single permit for native submission and a separate journal receipt. */
  async steerCommand(message: string, signal: AbortSignal, commandId: string | undefined,
    local: (reuseId?: string) => { id: string; append(): void }): Promise<boolean> {
    signal.throwIfAborted(); this.throwIfDead()
    const turn = this.turnId, server = this.server, ops = this.deps.operations
    if (!turn || !server || !this.canSteer(turn)) throw new Error('没有可追加消息的活跃 Codex 回合。')
    const key = createHash('sha256').update(JSON.stringify([turn, message])).digest('hex')
    const previous = this.localSteers.get(key)
    if (!previous && this.localSteers.size >= 512) throw new Error('本轮插话记录已满，未派发。')
    if (previous?.phase === 'pending') throw new Error('同一插话尚未收到确认，未重复提交。')
    const entry = { id: previous?.id ?? '', phase: 'pending' as 'pending' | 'rejected' | 'accepted' | 'unknown' }
    this.localSteers.set(key, entry)
    try {
      if (ops) {
        const result = await ops.steer({ text: message, expectedTurnId: turn, commandId, signal,
          current: () => this.canSteer(turn) && server === this.server,
          ...(previous?.phase === 'rejected' ? { retryOf: previous.id } : {}),
          request: (method, params) => {
            entry.id = text(params.clientUserMessageId)
            return server.request(method, params)
          } })
        entry.id = result.operation.operationId
        this.sent.add(result.operation.inputs[0]!.id)
        if (signal.aborted || result.operation.cancelRequested) throw new Error('取消后原生端已签收，请核查原操作，不得重发。')
        entry.phase = 'accepted'
        this.updateState({ sentInputIds: [...this.sent].slice(-8192), steering: { id: entry.id, turnId: turn, status: 'accepted', text: '' } })
        return result.duplicate
      }
      if (previous && previous.phase !== 'rejected') throw new Error('已有插话记录，请先核查原操作，未重发。')
      const draft = local(previous?.id)
      entry.id = draft.id
      await this.steer(draft.id, message, signal)
      try { draft.append() } catch { throw new Error('原生端已签收，宿主日志未确认，请核查原操作，不得重发。') }
      entry.phase = 'accepted'
      return false
    } catch (error) {
      const rejected = error instanceof RpcError && error.code === -32602
      entry.phase = rejected ? 'rejected' : 'unknown'
      if (ops && entry.id && this.deps.isCurrent?.() !== false) {
        this.updateState({ steering: { id: entry.id, turnId: turn, text: '', status: entry.phase,
          error: rejected ? '本次输入已被明确拒绝。' : '提交或记账状态待核查，请查阅 /codex operations。' } })
      }
      const receipt = ops && entry.id ? ` ${entry.id}` : ''
      if (signal.aborted) throw new Error(`已取消插话${receipt}；如已提交，结果未知，请核查原操作。`)
      if (rejected) throw error
      throw new Error(`插话${receipt} 提交或记账未确认，请先核查原操作，切勿重发。`)
    }
  }
  async steer(id: string, message: string, signal: AbortSignal = NEVER): Promise<void> {
    signal.throwIfAborted(); this.throwIfDead()
    if (this.deps.operations) throw new Error('当前会话必须通过带操作凭证的插话命令提交。')
    if (this.sent.has(id)) return
    if (!this.server || !this.busy || !this.turnId || this.cancellation || this.controlling || this.permissionSyncing || this.overloaded || this.hostGoals.invalidated()) throw new Error('没有可追加消息的活跃 Codex 回合，或目标授权已失效；普通输入会排队到下一轮。')
    if (!id || !message.trim()) throw new Error('追加消息不能为空。')
    const turnId = this.turnId
    this.sent.add(id)
    let submitted = false
    try {
      this.updateState({ sentInputIds: [...this.sent].slice(-8192), steering: { id, turnId, text: message, status: 'submitting' } })
      signal.throwIfAborted()
      submitted = true
      const result = record(await this.server.request('turn/steer', { threadId: this.threadId, expectedTurnId: turnId, clientUserMessageId: id, input: [{ type: 'text', text: message, text_elements: [] }] }))
      if (text(result.turnId) !== turnId) throw new Error('Codex steer 应答与目标回合不一致；提交结果不确定。')
      if (signal.aborted || !this.canSteer(turnId)) throw new Error('取消或回合结束后收到插话回执，结果未知，请核查原操作。')
      this.updateState({ steering: { id, turnId, text: message, status: 'accepted' } })
    } catch (error) {
      const rejected = !submitted || error instanceof RpcError && (error.code === -32602 || error.code === -32600 && error.message === 'turn already completed')
      if (rejected) this.sent.delete(id)
      this.updateState({ sentInputIds: [...this.sent].slice(-8192), steering: { id, turnId, text: message, status: rejected ? 'rejected' : 'unknown', error: rejected ? '输入被拒绝或未发送。' : '结果未知，请先核查原生记录。' } })
      if (!rejected && !signal.aborted && this.busy && !(error instanceof RpcError)) this.die(error instanceof Error ? error : new Error(String(error)))
      throw error
    }
  }
  async agentDetail(id: string, request: StepRequest): Promise<string> {
    return this.control(request, async () => {
      const { turns, check } = await this.readAgent(id, request.signal)
      check()
      let remaining = 32_000
      return turns.map(t => {
        const messages: string[] = []
        if ((t.itemsView === 'full' || t.itemsView === undefined) && Array.isArray(t.items)) for (const raw of t.items) {
          if (remaining <= 0) break
          const message = visibleAgentMessage(record(raw)).slice(0, Math.min(remaining, 8000))
          if (message) { messages.push(message); remaining -= message.length + 1 }
        }
        return `${text(t.id)}: ${text(t.status)}\n${messages.join('\n')}`
      }).join('\n')
    }, true)
  }
  async agentInput(id: string, message: string | undefined, request: StepRequest): Promise<void> {
    await this.control(request, async () => {
      const unsupported = '官方 Codex 不支持向 multi-agent v2 子代理直接追加消息，未转发给父代理。'
      if (message !== undefined && this.childInputUnsupported) throw new Error(unsupported)
      const { turns, check } = await this.readAgent(id, request.signal)
      check()
      const target = this.nativeState.agents[id]!
      const turnId = target.activeTurnId
      if (!turnId || !runningAgent(target) || turns[0]?.status !== 'inProgress' || turns[0].id !== turnId) throw new Error('此子代理没有可核实的活跃回合。')
      if (target.interruptRequested) throw new Error('已请求中断该回合，尚未确认停止。')
      if (message !== undefined) {
        if (!message.trim()) throw new Error('补充消息不能为空。')
        try {
          const ops = this.deps.operations
          if (ops) {
            await ops.childSteer(id, turnId, message, request.signal ?? NEVER, () => {
              check()
              return !this.failure && !this.cancellation && !this.permissionSyncing && !target.interruptRequested && target.activeTurnId === turnId
            }, (method, args) => this.server!.request(method, args))
            return
          }
          const ack = record(await this.server!.request('turn/steer', { threadId: id, expectedTurnId: turnId, input: [{ type: 'text', text: message, text_elements: [] }] }))
          if (ack.turnId !== turnId || this.deps.isCurrent?.() === false) throw new Error('子代理回合与应答不一致，送达未确认，请先核查。')
        } catch (error) {
          if (error instanceof RpcError && error.message.includes('direct app-server input is not allowed for multi-agent v2 sub-agents')) {
            this.childInputUnsupported = true
            throw new Error(unsupported)
          }
          throw error
        }
      } else {
        this.agents.interruptRequested(id)
        await this.server!.request('turn/interrupt', { threadId: id, turnId })
      }
    }, true)
  }
  private async readAgent(id: string, outer: AbortSignal = NEVER) {
    const root = this.threadId, signal = AbortSignal.any([outer, this.lifetime.signal])
    if (!root || !ownsAgent(this.nativeState, id)) throw new Error('这不是当前会话已知的原生子代理。')
    const chain = new Map<string, NativeState['agents'][string]>()
    for (let cursor = id; cursor !== root;) {
      const entry = this.nativeState.agents[cursor]!
      chain.set(cursor, entry)
      cursor = entry.parentThreadId
    }
    const check = (): void => {
      signal.throwIfAborted()
      if (this.threadId !== root || this.deps.isCurrent?.() === false || !ownsAgent(this.nativeState, id)
        || [...chain].some(([key, previous]) => this.nativeState.agents[key] !== previous)) throw new Error('子代理身份或回合已变化，无法确认控制目标。')
    }
    check()
    let metadata: Record<string, unknown> = {}
    for (const [threadId, agent] of [...chain].reverse()) {
      metadata = record(record(await untilAborted(this.server!.request('thread/read', { threadId, includeTurns: false }), signal)).thread)
      check()
      if (metadata.id !== threadId || metadata.parentThreadId !== agent.parentThreadId) throw new Error('子代理身份／父会话不一致。')
    }
    const result = record(await untilAborted(this.server!.request('thread/turns/list', { threadId: id, limit: 3, sortDirection: 'desc', itemsView: 'full' }), signal))
    check()
    if (!Array.isArray(result.data) || result.data.length > 3) throw new Error('无法确认子代理回合列表。')
    const turns = result.data.map(record)
    this.agents.snapshot(metadata, turns)
    chain.set(id, this.nativeState.agents[id]!)
    return { turns, check }
  }
  private stopChildren(): void {
    if (!this.server || !this.threadId || this.failure !== undefined) return
    this.childrenBoundary = this.childrenBoundary.then(async () => {
      const deadline = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.deps.cancelGraceMs)])
      await untilAborted(this.lifecycle.stop(deadline), deadline)
    })
    void this.childrenBoundary.catch(error => this.die(new Error(`Codex 子代理边界中断失败：${String(error)}`)))
  }
  private observeLifecycle(): void {
    if (this.lifecycleTimer || this.failure || !this.threadId) return
    this.lifecycleTimer = setTimeout(() => {
      this.lifecycleTimer = undefined
      if (this.failure || (!this.busy && !Object.values(this.nativeState.agents).some(runningAgent))) return
      void this.lifecycle.refresh().then(() => {
        if (!this.failure) this.diagnostics.remove('agents-sync')
      }).catch(error => {
        if (!this.failure) this.diagnostics.set({ id: 'agents-sync', kind: 'agents', severity: 'warning', message: '子代理状态同步失败，将重试。', details: String(error).slice(0, 2000) })
      }).finally(() => { if (!this.failure) this.observeLifecycle() })
    }, 1000)
    this.lifecycleTimer.unref()
  }
  /** Goal events may fire inside a host log append; defer native writes. */
  refreshHostGoal(): Promise<void> {
    if (this.hostGoals.reporting || !this.threadId || this.failure !== undefined) return Promise.resolve()
    if (!this.busy && this.handoff?.current() === false) this.permissionTransition?.abort()
    const update = this.hostGoalUpdates.then(async () => {
      const interrupted = this.busy && this.hostGoals.invalidated()
      if (interrupted) this.abandonTurn(false, false)
      await this.cancellation
      await Promise.all([this.goalBoundary, this.childrenBoundary])
      this.throwIfDead()
      if (!this.busy) await this.hostGoals.sync()
      // Edit/clear do not necessarily abort the host request signal. Release its
      // reader too, so DSH can reach idle and consider the new goal revision.
      if (interrupted && !this.activeRequest?.signal?.aborted) this.events.push({ type: 'end', reason: ABORTED })
    })
    this.hostGoalUpdates = update.catch(error => this.die(error instanceof Error ? error : new Error(String(error))))
    return update
  }
  private pauseGoalAtBoundary(failure?: string): void {
    if (!this.server || !this.threadId) return
    const expected = this.independent?.original ?? this.nativeState.goal
    if (this.nativeState.goal?.status !== 'active' && !this.hostGoals.managed()) return
    // Capture this round now; later changes must not attribute it to a new goal revision.
    const finishHostGoal = this.hostGoals.managed() ? this.hostGoals.finish(failure) : undefined
    void finishHostGoal?.catch(() => undefined)
    this.goalBoundary = this.goalBoundary.then(async () => {
      const deadline = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.deps.cancelGraceMs)])
      await untilAborted(finishHostGoal ?? (async () => {
        const goal = await this.controls.getGoal()
        if (goal?.status === 'active' && sameNativeGoal(expected, goal) && !this.hostGoals.managed()) await this.controls.writeGoal(goal, { status: 'paused' }, 'automatic')
      })(), deadline)
    })
    void this.goalBoundary.catch(error => this.die(new Error(`Codex 目标边界暂停失败，已停止进程防止失管续跑：${String(error)}`)))
  }
  private async control<T>(request: StepRequest, action: () => Promise<T>, allowActive = false): Promise<T> {
    if (this.controlling || this.permissionSyncing || (!allowActive && (this.busy || this.independent || this.events.size || ['requested', 'running'].includes(this.nativeState.compaction.status)))) throw new Error('请先等待 Codex 当前任务结束，再修改会话。')
    this.controlling = true
    try {
      await this.ensureInitialized(request, request.signal ?? NEVER)
      await Promise.all([this.goalBoundary, this.childrenBoundary, this.hostGoalUpdates])
      request.signal?.throwIfAborted()
      this.throwIfDead()
      return await action()
    } finally { this.controlling = false }
  }
  private updateState(patch: Partial<NativeState>): void {
    clearTimeout(this.progressTimer); this.progressTimer = undefined
    this.nativeState = { ...this.nativeState, ...patch }
    this.deps.publishNativeState(this.nativeState)
  }
  private deferState(patch: Partial<NativeState>): void {
    this.nativeState = { ...this.nativeState, ...patch }
    this.progressTimer ??= setTimeout(() => {
      this.progressTimer = undefined
      try { this.deps.publishNativeState(this.nativeState) } catch (error) { this.deps.warn(String(error)) }
    }, 100)
    this.progressTimer.unref()
  }
  private selectedModel(model: string): string { return model === DEFAULT_MODEL_ID ? this.defaultModel ?? DEFAULT_MODEL_ID : model }
  private selectedEffort(request: StepRequest): string | null {
    const model = this.selectedModel(request.model)
    const nativeDefault = model === this.defaultModel || request.model === DEFAULT_MODEL_ID ? this.defaultEffort : null
    return resolveCodexEffort(request.reasoningEffort, nativeDefault, this.nativeModels.find(m => m.model === model))
  }
  private speedParams(): { serviceTier?: string | null } {
    const selected = this.nativeState.speed.selected
    const enabled = selected === 'inherit' ? this.deps.fastMode : selected === 'fast'
    return enabled === undefined ? {} : { serviceTier: enabled ? 'fast' : null }
  }
  private elapsedTurnDuration(): number | undefined {
    const startedAt = this.turnStartedAt
    this.turnStartedAt = undefined
    if (startedAt === undefined) return undefined
    const duration = Math.round(this.now() - startedAt)
    return Number.isSafeInteger(duration) && duration > 0 ? duration : undefined
  }

  private async ensureInitialized(request: StepRequest, signal: AbortSignal): Promise<void> {
    if (this.initialization === undefined) this.initialization = this.initialize(request, signal).catch(error => {
      this.die(error instanceof Error ? error : new Error('初始化失败'))
      this.failureRead = true
      throw error
    })
    await this.initialization
  }

  async *stream(request: StepRequest): AsyncGenerator<StreamChunk> {
    const signal = request.signal ?? NEVER
    let admittingQueue = false
    try {
      if (this.signingPlan) await untilAborted(this.signingPlan, signal)
      signal.throwIfAborted()
      this.throwIfDead()
      if (this.independent) throw new Error('独立原生目标正在执行或停止未确认，未启动第二个回合。')
      if (this.controlling) throw new Error('Codex 会话设置正在更新，请稍后重试。')
      await this.cancellation
      signal.throwIfAborted()
      if (this.submitting) throw new Error('上一条消息仍在提交中，请先等待确认。')
      const ops = this.deps.operations
      const authoritative = ops ? (await ops.evidence()).currentTurnMessageIds : request.currentTurnMessageIds
      const collect = (held = true) => unseenUserInput(request.messages, held ? new Set([...this.sent, ...this.reserved]) : this.sent, authoritative, round => this.hostGoals.accepts(round))
      const validate = (input: UserInput): void => {
        if (input.ids.length && !input.blocks.some(b => b.type === 'image' || b.text.trim())) {
          throw new Error(`Codex 不支持此输入或内容为空（${input.omitted?.join('、') ?? '无正文'}），未发送。`)
        }
      }
      validate(collect())
      await this.ensureInitialized(request, signal)
      await this.permissionUpdates
      signal.throwIfAborted()
      const held = !this.busy && this.events.size === 0 ? this.queued[0] : undefined
      if (held?.receipt) throw new Error('原轮未成功，排队输入未发送。请核查 /codex operations 并撤回队首后再决定是否重新提交。')
      const input = collect(!held)
      if (ops && !this.busy && !this.events.size && !input.ids.length) {
        // An interrupted host may repeat a request without an assistant reply.
        // A real continuation has a tool/assistant boundary and no such input tail.
        const tail = unseenUserInput(request.messages, new Set(), authoritative, round => this.hostGoals.accepts(round))
        if (tail.ids.length) {
          const prior = ops.inspect().operations.findLast(op => op.phase === 'accepted' && op.inputs.some(i => tail.ids.includes(i.id)))
          if (prior) throw new Error(`原生操作 ${prior.operationId} 已签收，执行结果请先核查，未重复提交。`)
        }
      }
      if (held && !isDeepStrictEqual(held.input, input)) throw new Error('上一回合未成功，队首仍待发送；请先核查原消息或使用 /codex operations 撤回。')
      validate(input)
      if (input.omitted?.length) {
        const kinds = { audio: '音频', image: '无效图片', file: '独立文件', other: '其他不支持的内容' }
        this.diagnostics.set({ id: 'omittedInput', kind: 'input', severity: 'warning', message: `以下输入未发送：${input.omitted.map(k => kinds[k]).join('、')}。路径文本不等于已上传附件。` })
      }
      if (input.blocks.length || input.ids.length) {
        if (this.busy || this.events.size > 0) {
          admittingQueue = true
          if (this.queued.length >= 32 || Buffer.byteLength(JSON.stringify(input)) > 2 * 1024 * 1024) throw new Error('排队容量已满，未接收该输入。')
          for (const id of input.ids) this.reserved.add(id)
          try {
            const receipt = await ops?.admitInput(request.messages, input.ids, { queued: true, signal, textOnlyImages: request.textOnlyImages })
            if (signal.aborted || this.failure || input.ids.some(id => !this.reserved.has(id))) {
              if (receipt) await ops!.cancel(receipt.operationId)
              throw new Error('原生排队操作已撤回。')
            }
            this.queued.push({ input, request: { ...request, messages: [], currentTurnMessageIds: new Set() }, receipt })
            admittingQueue = false
          } catch (error) { for (const id of input.ids) this.reserved.delete(id); throw error }
        } else await this.submit(input, request, signal, false, held)
      }
      if (!this.busy && this.events.size === 0) {
        yield { type: 'finish', reason: { kind: 'stop' }, ...this.replay() }
        return
      }
      yield* this.readStep(signal)
    } catch (error) {
      if (signal.aborted) {
        if (!admittingQueue) this.abandonTurn()
        yield { type: 'finish', reason: ABORTED, ...this.replay() }
      } else { if (this.failure !== undefined) this.failureRead = true; throw error }
    }
  }

  async waitForTool(callId: string, ask: AskFn, signal: AbortSignal): Promise<ToolOutcome> {
    const call = this.calls.get(callId)
    if (!call) throw new Error('工具不属于当前连接，结果未知，先核查原生记录，切勿重放。')
    const combined = AbortSignal.any([signal, call.turn, this.lifetime.signal])
    const active = (): boolean => this.busy && !call.closed && call.turn === this.turnAbort.signal
    const onAbort = (): void => { if (active() && !call.outcome) this.abandonTurn() }
    call.readers++
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    try {
      for (;;) {
        combined.throwIfAborted()
        if (this.deps.isCurrent?.() === false) {
          call.consumed = true
          return { isError: true, text: '旧会话已失效，未返回工具内容；请核查原生结果。' }
        }
        this.throwIfDead()
        if (call.outcome !== undefined) { call.consumed = true; return call.outcome }
        const pending = active() ? [...this.requests.values()].find(r => !r.asking && r.turn === call.turn &&
          (r.key === callId || (r.message.method !== 'item/tool/requestUserInput' || r.message.params.isBlocking !== false))) : undefined
        if (pending !== undefined) {
          pending.asking = true
          await this.answer(pending, callId, ask, combined)
          continue
        }
        await this.changes.next(combined)
      }
    } catch (error) {
      if (this.failure !== undefined) this.failureRead = true
      throw error
    } finally {
      if (combined.aborted) call.consumed = true
      call.readers--
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** A normal host boundary is not an instruction to discard unsent inputs. */
  hostTurnEnded(): void {
    if (this.busy || this.permissionTransition) this.abandonTurn(true)
  }
  abandonTurn(preserveQueue = false, stopCommand = !preserveQueue): void {
    this.permissionTransition?.abort()
    this.permissionAbort.abort(new Error('Codex turn interrupted'))
    if (this.failure === undefined) this.pauseGoalAtBoundary()
    this.stopChildren()
    // A stop request is not proof of either the command's exit or its failure.
    // Keep registered receipts alive until their native evidence / deadline.
    if (this.busy) this.calls.interruptRequested(this.turnAbort.signal)
    if (!preserveQueue) {
      for (const { receipt } of this.queued) {
        if (!receipt || !this.deps.operations) continue
        const write = this.deps.operations.cancel(receipt.operationId).catch(() => this.deps.warn('队列取消未获确认，请核查操作账本。'))
        this.queueRevocations.add(write)
        void write.finally(() => this.queueRevocations.delete(write))
      }
      this.queued = []
      this.reserved.clear()
    }
    this.events.clear()
    this.calls.releaseReaders(this.turnAbort.signal)
    if (this.busy) this.turnAbort.abort(new Error('Codex turn interrupted'))
    this.cancelRequests()
    if (!this.busy || this.cancellation !== undefined) { this.changes.notify(); return }
    if (this.deps.operations && this.activeOperation && !this.turnId) {
      // Record intent before an eventual ACK supplies a safe interrupt target.
      const write = this.deps.operations.cancel(this.activeOperation).catch(() => this.deps.warn('取消意图未能记账，请核查操作。'))
      this.queueRevocations.add(write)
      void write.finally(() => this.queueRevocations.delete(write))
    }
    const call = stopCommand && !this.permissionBoundary && !this.interrupted && this.turnId && this.calls.singleTerminal(this.turnAbort.signal)
    if (call && !call.closed) this.terminalStop = { call, ack: Promise.withResolvers<boolean>(), controller: new AbortController() }
    this.cancellation = new Promise(resolve => {
      const timer = setTimeout(() => {
        if (this.busy) this.die(new Error('Codex 停止回合超时，已请求关闭连接；命令可能仍在执行，请核查。'))
        else { this.warnTerminal(); this.completeCancellation() }
        resolve()
      }, this.deps.cancelGraceMs)
      timer.unref()
      this.finishCancellation = () => { clearTimeout(timer); resolve() }
    })
    this.interrupt()
    this.changes.notify()
  }
  async dispose(reason?: string): Promise<void> {
    try { this.hostGoals.suspend() } catch (error) { this.deps.warn(`DSH 目标暂停失败：${String(error)}`) }
    if (!this.failure && this.threadId) {
      this.pauseGoalAtBoundary()
      this.stopChildren()
      const deadline = AbortSignal.timeout(this.deps.cancelGraceMs)
      await untilAborted(Promise.all([this.goalBoundary, this.childrenBoundary]), deadline).catch(error => this.deps.warn(`Codex 关闭前状态核对失败：${String(error)}`))
    }
    this.die(providerLlmError(reason ?? 'Codex 会话已关闭。', 'CODEX_STOPPED'))
    await Promise.allSettled(this.queueRevocations)
    await this.server?.close()
  }

  private async initialize(request: StepRequest, signal: AbortSignal): Promise<void> {
    await this.deps.after
    signal.throwIfAborted()
    this.throwIfDead()
    if (this.deps.isCurrent?.() === false) throw new Error('DSH 会话已被替换，拒绝启动旧连接。')
    const ops = this.deps.operations
    const retryOf = this.startupRetry
    this.startupRetry = undefined
    const plan = await ops?.plan({ retryOf })
    signal.throwIfAborted(); this.throwIfDead()
    const server = this.deps.startServer({
      notification: message => { if (this.deps.isCurrent?.() !== false && !this.failure) this.notification(message) },
      request: message => {
        if (this.failure || this.deps.isCurrent?.() === false) { this.server?.reject(message.id, 'Inactive session owner'); return }
        this.serverRequest(message)
      },
      failure: error => this.die(error),
    })
    this.server = server
    const cancelStartup = (): void => { void server.close() }
    signal.addEventListener('abort', cancelStartup, { once: true })
    try {
      await server.request('initialize', codexInitializeParams(this.deps.clientName))
      signal.throwIfAborted()
      server.notify('initialized')
      void server.request('account/read', { refreshToken: false }).then(value => {
        if (this.failure !== undefined) return
        const account = record(value), type = text(record(account.account).type)
        if (!type && account.requiresOpenaiAuth === true) this.diagnostics.set({ id: 'auth', kind: 'auth', severity: 'warning', message: 'Codex 账户未登录；请运行 codex login。' })
        else this.diagnostics.remove('auth')
      }).catch(error => { if (this.failure === undefined) this.diagnostics.set({ id: 'auth', kind: 'auth', severity: 'warning', message: '无法确认 Codex 登录状态；请检查本机登录与工作区路由。', details: String(error).slice(0, 2000) }) })
      void server.request('windowsSandbox/readiness', {}).then(value => {
        if (this.failure !== undefined) return
        if (text(record(value).status) === 'updateRequired') this.diagnostics.set({ id: 'windows-sandbox', kind: 'sandbox', severity: 'warning', message: 'Windows sandbox 需要更新；请在本机 Codex 中完成 setup。' })
      }).catch(error => this.deps.warn(`Windows sandbox readiness unavailable: ${String(error)}`))
      const { threadId: saved, dshSessionId: owner } = this.nativeState
      if (saved && !owner?.trim()) throw new Error('旧记录缺少宿主会话所有者，无法核验线程归属。')
      const resume = plan ? (plan.threadId ? { codexSessionId: plan.threadId, dshSessionId: this.deps.dshSessionId, codexTurnId: plan.lastTurnId ?? plan.turnId } : undefined)
        : this.deps.inheritedReplay ?? readNativeReplay(request.messages, this.deps.provider)
          ?? (saved ? { codexSessionId: saved, dshSessionId: owner!, codexTurnId: this.nativeState.turnId } : undefined)
      if (!plan && resume && (!resume.dshSessionId.trim() || !resume.codexSessionId.trim() || (saved && (saved !== resume.codexSessionId || owner !== resume.dshSessionId)))) {
        throw new Error('宿主历史和原生投影的线程归属冲突，请先核查。')
      }
      const fork = resume !== undefined && (plan ? plan.method === 'thread/fork' : resume.dshSessionId !== this.deps.dshSessionId)
      // A fork without a native boundary could silently include newer parent turns.
      if (fork && !resume.codexTurnId?.trim()) throw new Error('这条历史没有 Codex 回合边界，无法安全分叉。请从已完成的 Codex 回复分叉。')
      const policy = this.deps.policy()
      const { sandboxPolicy, ...common } = policy
      const sandbox = record(sandboxPolicy).type
      const params: Record<string, unknown> = {
        ...common,
        ...this.speedParams(),
        cwd: this.deps.cwd,
        ...(sandbox === undefined ? {} : { sandbox: sandbox === 'dangerFullAccess' ? 'danger-full-access' : sandbox === 'workspaceWrite' ? 'workspace-write' : 'read-only' }),
        ...(resume === undefined ? {} : { threadId: resume.codexSessionId, excludeTurns: true }),
        ...(fork ? { lastTurnId: resume.codexTurnId } : {}),
      }
      const response = plan && ops ? (await ops.connect(plan, (method, args) => server.request(method, args), params, signal)).response
        : record(await server.request(resume === undefined ? 'thread/start' : fork ? 'thread/fork' : 'thread/resume', params))
      const thread = record(response.thread), id = text(thread.id)
      signal.throwIfAborted()
      this.throwIfDead()
      if (!id.trim()) throw new Error('Codex did not return a thread id')
      if (this.startupTurns.has(id)) throw new Error('连接期间检测到未确认归属的原生回合，已拒绝接管。')
      this.startupTurns.clear()
      if (plan?.method === 'thread/resume') {
        const environments = thread.environments
        const roots = record(sandboxPolicy).writableRoots
        const allowed = new Set([this.deps.cwd, ...(Array.isArray(roots) ? roots.filter(root => typeof root === 'string') : [])])
        const withinScope = (paths: unknown) => Array.isArray(paths) && paths.every(path => allowed.has(path))
        // Codex 0.179 reserves 'local' (exec-server/src/environment.rs). Neither a
        // matching path nor ready status by itself proves a local environment.
        const local = Array.isArray(environments) && environments.length === 1 ? record(environments[0]) : undefined
        const valid = environments === null || Array.isArray(environments) && !environments.length ||
          local?.environmentId === 'local' && local.cwd === this.deps.cwd && withinScope(local.runtimeWorkspaceRoots)
        if (record(thread.status).type !== 'idle' || thread.attachedToThreadId !== null || thread.parentThreadId !== null ||
          thread.cwd !== this.deps.cwd || response.cwd !== this.deps.cwd || thread.canAcceptDirectInput === false ||
          !withinScope(response.runtimeWorkspaceRoots) || !valid) {
          throw new Error('恢复时未能核实原生线程空闲、本地环境及独立归属，未向该线程发送操作。')
        }
      }
      if (!plan && fork) {
        if (id === resume.codexSessionId || thread.forkedFromId !== resume.codexSessionId || thread.parentThreadId != null) {
          throw new Error('原生分支未返回可信的父线程和独立子线程。')
        }
        const page = record(await server.request('thread/turns/list', { threadId: id, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 }))
        const last = record(Array.isArray(page.data) && page.data.length === 1 ? page.data[0] : undefined)
        if (last.id !== resume.codexTurnId || last.status !== 'completed') throw new Error('原生分支历史末尾不是指定的已完成回合，请核查分支边界。')
      } else if (!fork && resume && id !== resume.codexSessionId) throw new Error('恢复回执指向另一个原生线程，已拒绝继续。')
      signal.throwIfAborted()
      this.throwIfDead()
      this.threadId = id
      this.turnId = resume?.codexTurnId
      if (resume === undefined) {
        this.usageTracker.resetThread()
      } else if (this.nativeState.threadId !== resume.codexSessionId) this.usageTracker.rebaseUnknown()
      if (fork) {
        this.sent.clear()
        this.usageTracker.resetThread()
        this.usageTracker.rebaseUnknown()
        this.nativeState = { ...initialNativeState(), speed: { selected: this.nativeState.speed.selected, capability: 'unknown' } }
      }
      if (ops) {
        const snapshot = ops.inspect()
        for (const op of snapshot.operations) if (op.phase === 'accepted') for (const input of op.inputs) this.sent.add(input.id)
        if (snapshot.queue.length) this.diagnostics.set({ id: 'queue', kind: 'queue', severity: 'warning', message: '上次会话仍有未发送消息，未自动重放。请使用 /codex operations 核查或撤回。' })
      }
      this.nativeState = { ...this.nativeState, threadId: this.threadId, turnId: this.turnId, dshSessionId: this.deps.dshSessionId, usage: this.usageTracker.snapshot, compaction: { status: 'idle' } }
      this.defaultModel = text(response.model) || undefined
      if (this.defaultModel) this.deps.onDefaultModel?.(this.defaultModel)
      this.defaultEffort = text(response.reasoningEffort) || null
      this.controls.restoreSpeed(response.serviceTier)
      await this.controls.getGoal().catch(error => {
        if (this.nativeState.goal) throw error
        this.deps.warn(`Codex goal state unavailable: ${String(error)}`)
      })
      if (this.nativeState.goal?.status === 'active') await this.controls.changeGoal('pause', undefined, 'automatic')
      // Recovery reconciles stored descendants without reopening their processes.
      if (resume && !fork) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.deps.cancelGraceMs)])
        await untilAborted(this.lifecycle.stop(deadline), deadline)
      }
      this.controls.restoreMode(response.collaborationMode)
      const nativeName = this.controls.observeName(record(response.thread).name)
      if (nativeName) this.deps.onNativeName?.(nativeName)
      this.appliedModel = request.model
      for (const notification of this.startupUsage.splice(0)) {
        if (notification.params.threadId !== this.threadId || fork || (this.turnId && notification.params.turnId !== this.turnId)) continue
        if (notification.method === 'thread/tokenUsage/updated') this.recordUsage(notification.params, false)
        else if (this.turnId) this.notification(notification)
      }
      this.deps.publishNativeState(this.nativeState)
      if (!this.titleWrite && this.nativeState.name.title && this.nativeState.name.title !== this.nativeState.name.nativeTitle) {
        void this.setName(this.nativeState.name.title, this.nativeState.name.pinned, request)
          .catch(error => this.deps.warn(`Codex name synchronization failed: ${String(error)}`))
      }
      signal.throwIfAborted()
      // Model discovery is optional metadata; a CLI without model/list can still run.
      this.modelsReady = this.loadModels(server).catch(error => this.deps.warn(`could not list Codex models: ${String(error)}`))
    } catch (error) {
      this.die(error instanceof Error ? error : new Error(String(error)))
      await server.close()
      throw error
    } finally { signal.removeEventListener('abort', cancelStartup) }
  }
  private async loadModels(server: AppServer): Promise<void> {
    const models = await fetchCodexModels(server)
    if (!this.lifetime.signal.aborted) { this.nativeModels = models; this.deps.onModels(models) }
  }

  private async submit(input: UserInput, request: StepRequest, signal: AbortSignal, permissionContinuation = false, queued?: QueuedInput): Promise<void> {
    if (this.submitting) throw new Error('同一会话的输入正在派发，未重复提交。')
    this.submitting = true
    try { await this.dispatchInput(input, request, signal, permissionContinuation, queued) }
    finally { this.submitting = false; this.dispatchSignal = undefined; this.preparingHost = undefined }
  }
  private async dispatchInput(input: UserInput, request: StepRequest, signal: AbortSignal, permissionContinuation: boolean, queued?: QueuedInput): Promise<void> {
    if (!permissionContinuation) await this.permissionUpdates
    await Promise.all([this.goalBoundary, this.childrenBoundary, this.hostGoalUpdates])
    signal.throwIfAborted()
    this.throwIfDead()
    if (this.overloaded) throw new Error('工具记录已满，存在未核查的操作；请先核查原生历史和实际产物。')
    if (['requested', 'running'].includes(this.nativeState.compaction.status)) throw new Error('Codex 正在压缩上下文，请稍后重试。')
    for (const id of input.ids) this.reserved.add(id)
    const ops = this.deps.operations
    let operation = queued?.receipt
    let submitted = false
    let signed = false
    try {
      if (ops && !operation) {
        const state = ops.inspect()
        if (!permissionContinuation && state.queue.length) throw new Error('存在未处理的排队输入，未越过队首。请使用 /codex operations 核查或撤回。')
        const previous = state.operations.findLast(o => o.kind === 'start' && o.inputs.some(i => input.ids.includes(i.id)))
        operation = permissionContinuation
          ? await ops.admitContinuation(this.activeOperation!, this.turnId!, 'interrupted')
          : await ops.admitInput(request.messages, input.ids, { signal, textOnlyImages: request.textOnlyImages, retryOf: previous?.phase === 'notSent' ? previous.operationId : undefined })
      }
      if (request.reasoningEffort !== undefined) await this.modelsReady
      const effort = this.selectedEffort(request)
      if (input.blocks.some(block => block.type === 'image')) {
        await this.modelsReady
        signal.throwIfAborted()
        const model = this.nativeModels.find(m => m.model === this.selectedModel(request.model))
        if (!model?.inputModalities?.includes('image')) throw new Error('此 Codex 模型未声明图片输入能力；请选择支持 image 的模型后重试。')
      }
      const content: NativeInput[] = []
      for (const block of input.blocks) {
        signal.throwIfAborted()
        if (block.type === 'text') content.push({ type: 'text', text: block.text, text_elements: [] })
        else {
          const data = await this.deps.readImage(block.ref, signal)
          signal.throwIfAborted()
          content.push({ type: 'image', url: `data:${block.ref.mediaType};base64,${Buffer.from(data).toString('base64')}` })
        }
      }
      signal.throwIfAborted()
      this.throwIfDead()
      if (this.independent || this.controlling) throw new Error('原生会话或目标已被占用，未启动新回合。')
      this.dispatchSignal = signal
      const preparing = { observed: false }
      if (input.goalRound) this.preparingHost = preparing
      if (permissionContinuation && this.handoff) {
        const original = this.handoff
        const latest = await untilAborted(this.controls.getGoal(), signal).catch(() => undefined)
        if (!latest || this.handoff !== original || !original.restore()) { this.permissionTransition?.abort(); signal.throwIfAborted(); throw new Error('目标授权失效。') }
      } else if (!await this.hostGoals.prepare(input.goalRound)) return
      const current = () => !this.failure && !this.busy && !this.controlling && !this.independent && !this.cancellation &&
        this.deps.isCurrent?.() !== false && !preparing.observed && !this.hostGoals.invalidated() && (!queued || this.queued[0] === queued)
      if (preparing.observed || this.hostGoals.invalidated()) {
        await this.hostGoals.finish('激活期间检测到原生自启或授权失效，未重复派工。请核实原生状态。')
        return
      }
      if (operation && ops && !await ops.claim(operation.operationId, { signal, current, previousSucceeded: !!queued })) throw new Error('未获得本轮唯一发送许可，请核查 /codex operations。')
      signal.throwIfAborted()
      this.throwIfDead()
      if (!current()) throw new Error('派发前回合归属或目标已改变，未启动第二轮。')
      this.preparingHost = undefined
      const policy = this.deps.policy()
      this.activeOperation = operation?.operationId
      this.localSteers.clear()
      this.turnAbort = new AbortController()
      this.permissionAbort = new AbortController()
      this.interrupted = false
      this.activeRequest = { ...request, messages: [], currentTurnMessageIds: new Set() }
      this.appliedPolicy = JSON.stringify(policy)
      this.busy = true
      this.observeLifecycle()
      this.turnId = undefined
      this.turnStartedAt = undefined
      this.appliedModel = request.model
      this.usageTracker.beginTurn(request.model)
      this.nativeState = { ...this.nativeState, usage: this.usageTracker.snapshot }
      this.deps.publishNativeState(this.nativeState)
      this.streamed.clear()
      this.finalized.clear()
      this.updateState({ plan: { steps: [], text: '', final: false } })
      this.completedPlan = undefined
      for (const id of input.ids) this.sent.add(id)
      this.updateState({ sentInputIds: [...this.sent].slice(-8192) })
      signal.throwIfAborted()
      if (this.deps.isCurrent?.() === false || this.hostGoals.invalidated()) throw new Error('会话已替换或目标授权失效，拒绝将旧输入提交给原生线程。')
      this.staged = { frames: [], bytes: 0 }
      if (queued) this.queued.shift()
      submitted = true
      const onAbort = (): void => this.abandonTurn()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        this.turnStartedAt = this.now()
        const result = record(await this.server!.request('turn/start', {
          threadId: this.threadId, input: content, ...policy,
          ...(operation ? { clientUserMessageId: operation.clientUserMessageId } : {}),
          ...this.speedParams(),
          ...(request.model === DEFAULT_MODEL_ID ? (this.defaultModel ? { model: this.defaultModel } : {}) : { model: request.model }),
          effort,
          ...(this.nativeState.mode.explicit ? { collaborationMode: collaborationMode(this.nativeState.mode.selected, this.selectedModel(request.model), effort) } : {}),
        }))
        this.throwIfDead()
        const acknowledged = text(record(result.turn).id)
        if (!acknowledged || this.closedTurns.has(acknowledged)) throw new Error('Codex 启动回执缺少有效的新回合编号；提交结果未知，请先核查。')
        if (ops && operation) {
          await ops.ack(operation.operationId, acknowledged)
          signed = true
          this.throwIfDead()
        }
        const staged = this.staged.frames
        this.staged = undefined
        this.turnId = acknowledged
        if (staged.some(frame => frame.method === 'turn/started' && text(record(frame.params.turn).id) !== acknowledged)) {
          this.diagnostics.set({ id: 'turnIdentity', kind: 'turnIdentity', severity: 'warning', message: '回合开始通知与启动回执不一致；已隔离未确认的事件，只接收回执确认的回合。' })
        }
        this.changes.notify()
        this.usageTracker.setActiveTurnId(this.turnId)
        this.nativeState = { ...this.nativeState, turnId: this.turnId, usage: this.usageTracker.snapshot }
        this.deps.publishNativeState(this.nativeState)
        // Replay only the server-assigned turn, never an id inferred from busy.
        for (const frame of staged) {
          if (this.frameTurn(frame) === acknowledged) this.notification(frame)
        }
        if (this.cancellation !== undefined) this.interrupt()
        signal.throwIfAborted()
      } finally { signal.removeEventListener('abort', onAbort) }
    } catch (error) {
      this.staged = undefined
      this.turnStartedAt = undefined
      // Transport failure is ambiguous: Codex might already be acting on the prompt.
      const rejected = !submitted || !signed && error instanceof RpcError && (error.code === -32602 || error.code === -32600 && error.message === 'model unavailable')
      if (submitted && operation && !signed) {
        try {
          if (rejected) await ops!.notSent(operation.operationId)
          else await ops!.unknown(operation.operationId)
        } catch { this.die(new Error('无法确认派发凭证，请核查 /codex operations，切勿重放。')) }
      }
      if (rejected) {
        for (const id of input.ids) this.sent.delete(id)
        this.busy = false
        this.completeCancellation()
        this.changes.notify()
        this.updateState({ sentInputIds: [...this.sent].slice(-8192) })
        if (this.hostGoals.managed()) {
          this.pauseGoalAtBoundary(error instanceof Error ? error.message : '未能提交 Codex 回合。')
          await this.goalBoundary.catch(() => undefined)
        }
      }
      else if (submitted && !signal.aborted) {
        const failure = operation ? new Error(`原生操作 ${operation.operationId} ${signed ? '已签收，后续状态未确认' : '结果未知'}，请核查 /codex operations，不要重发。`)
          : error instanceof Error ? error : new Error(String(error))
        this.die(failure)
        this.failureRead = true
        throw failure
      }
      throw error
    } finally {
      if (operation && !submitted && !queued) await ops!.notSent(operation.operationId).catch(() => this.deps.warn('操作未发送，账本状态需核查。'))
      if (!queued || !this.queued.includes(queued)) for (const id of input.ids) this.reserved.delete(id)
    }
  }

  private admit(key: string, kind: string, synthetic = false, turn = this.turnAbort.signal) {
    if (this.overloaded) return undefined
    try { return this.calls.register(key, turn, kind, synthetic) }
    catch (error) {
      if (!(error instanceof ReceiptLimit)) throw error
      this.overloaded = true
      this.permissionAbort.abort(error)
      this.cancelRequests()
      try { this.diagnostics.set({ id: 'receiptLimit', kind: 'capacity', severity: 'error', message: error.message }) }
      catch { this.deps.warn(error.message) }
      // A local admission limit is not a protocol error. Keep listening to the
      // registered calls and stop only the positively identified current turn.
      if (this.busy && this.turnId && !this.closedTurns.has(this.turnId)) {
        const turnId = this.turnId, owner = this.turnAbort.signal
        this.overloadTimer = setTimeout(() => {
          this.overloadTimer = undefined
          if (this.failure || !this.busy || this.turnId !== turnId || this.turnAbort.signal !== owner) return
          // Do not simulate a native terminal. Keep the connection quarantined
          // and accept only evidence for previously registered calls.
          this.calls.finishTurn(owner, true)
          for (const child of this.childTurns.values()) this.calls.finishTurn(child, true)
          this.childTurns.clear()
          this.events.clear()
          this.events.push({ type: 'end', reason: { kind: 'error', failure: { message: '停止未确认，结果未知，先核查。', code: 'CODEX_STOP_UNCONFIRMED' } } })
          this.changes.notify()
        }, this.deps.cancelGraceMs)
        this.overloadTimer.unref()
        this.interrupt()
      }
      return undefined
    }
  }

  private enqueueMirror(key: string, item: NativeItem): void {
    const args = JSON.stringify(mirrorArgs(item))
    const safe = Buffer.byteLength(args) <= 512 * 1024 ? args : JSON.stringify({
      tool: item.type, title: '原生工具参数过大，已省略；请核查原生记录。', kind: 'other', input: {},
    })
    this.events.push({ type: 'tool', key, args: safe })
  }

  private finishChild(threadId: string, turnId: string): void {
    const id = JSON.stringify([threadId, turnId]), turn = this.childTurns.get(id)
    if (!turn) return
    this.childTurns.delete(id)
    this.calls.finishTurn(turn)
  }

  private childCall(thread: string, turn: string, id: string, type: string): Receipt | undefined {
    const key = this.calls.key(thread, turn, id), existing = this.calls.get(key)
    if (existing) return existing
    if (!this.busy || this.cancellation || this.overloaded || this.nativeState.agents[thread]?.activeTurnId !== turn) return
    const pair = JSON.stringify([thread, turn])
    const signal = this.childTurns.get(pair) ?? new AbortController().signal
    const call = this.admit(key, type, false, signal)
    if (call) {
      this.childTurns.set(pair, signal)
      call.childProgressKey = JSON.stringify([thread, turn, id])
      call.consumed = true
    }
    return call
  }

  private bindFiles(call: Receipt, thread: string, turn: string, item: NativeItem): void {
    const targets = !call.restricted && item.status === 'inProgress' && Array.isArray(item.changes) &&
      item.changes.every(change => typeof record(change).diff === 'string') ? approvedFileTargets(item) : undefined
    const fingerprint = targets && createHash('sha256').update(JSON.stringify(item.changes)).digest('hex')
    if (call.fileScope?.fingerprint !== fingerprint) {
      this.invalidateApprovals(thread, turn, item.id)
      call.fileScope = targets && fingerprint ? { targets, fingerprint } : undefined
    }
  }

  private toolEvent(threadId: string, turnId: string, item: NativeItem, end: boolean, snapshot: boolean): void {
    const key = this.calls.key(threadId, turnId, item.id)
    const existing = this.calls.get(key)
    const hidden = existing?.restricted || this.hiddenItems.has(key) || restricted(item)
    if (hidden && existing && !existing.restricted) this.calls.restrict(existing)
    const terminal = end && terminalItem(item, snapshot)
    // A repeated start, even during cancellation, cannot confer a second
    // capability. A deferred completion can represent a released background job.
    if (existing?.terminal && (!snapshot || terminal || hidden || item.outputDeferred === true || item.status !== 'inProgress')) existing.terminal = null
    if (hidden || terminal) this.invalidateApprovals(threadId, turnId, item.id)
    if (existing?.closed || this.cancellation || this.overloaded) {
      if (existing && terminal) this.calls.complete(existing, threadId, turnId, item)
      return
    }
    const child = threadId !== this.threadId
    if (!this.busy || (child ? this.nativeState.agents[threadId]?.activeTurnId !== turnId : turnId !== this.turnId) || (snapshot && !terminal)) return
    const call = existing ?? (child ? this.childCall(threadId, turnId, item.id, item.type) : this.admit(key, item.type))
    if (!call) return
    if (call.kind !== item.type) { this.invalidateApprovals(threadId, turnId, item.id); this.calls.conflict(call); return }
    if (hidden) call.restricted = true
    if (!end && item.type === 'fileChange' && !call.evidence) this.bindFiles(call, threadId, turnId, item)
    if (!child && !end && item.type === 'commandExecution' && call.terminal === undefined) {
      const id = text(item.processId)
      call.terminal = !hidden && !call.evidence && !call.outcome && item.source === 'unifiedExecStartup' &&
        item.status === 'inProgress' && item.cwd === this.deps.cwd && !item.outputDeferred &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(id) && /^\S{1,256}$/u.test(item.id)
        ? { processId: id, itemId: item.id } : null
    }
    if (!existing || call.progressOnly) {
      call.progressOnly = false
      const visible = hidden ? { id: item.id, type: item.type, isSecret: true } : item
      if (!child) this.enqueueMirror(key, visible)
      if (!terminal || (item.type === 'commandExecution' && item.status === 'failed' && item.exitCode === 0)) {
        this.progress.notification({ method: 'item/started', params: { threadId, turnId, item: visible } }, child ? undefined : key)
      }
    }
    if (terminal) this.calls.complete(call, threadId, turnId, item)
    this.changes.notify()
  }

  private finalMessage(item: NativeItem): void {
    const kind = item.type === 'reasoning' ? 'reasoning' : 'text'
    const key = `${item.id}:${kind}`
    if (restricted(item) || this.hiddenItems.has(this.calls.key(this.threadId!, this.turnId!, item.id))) { this.finalized.add(key); return }
    const full = item.type === 'reasoning' ? (Array.isArray(item.summary) ? item.summary : []).map(text).join('\n')
      : [text(item.text), asyncQuestions(item)].filter(Boolean).join('\n\n')
    if (!full) return
    const previous = this.streamed.get(key) ?? ''
    if (full !== previous) {
      const delta = full.startsWith(previous) ? full.slice(previous.length) : `\n\n更正：以下为最终内容，取代此前草稿。\n${full}`
      this.events.push({ type: kind, text: delta })
    }
    this.streamed.set(key, full)
    this.finalized.add(key)
  }

  private frameTurn({ method, params }: RpcNotification): string {
    return method === 'turn/started' || method === 'turn/completed' ? text(record(params.turn).id) : text(params.turnId)
  }

  private invalidateApprovals(thread: string, turn: string, itemId: string): void {
    for (const request of this.requests.values()) {
      const { method, params } = request.message
      if (APPROVAL_METHODS.has(method) && params.threadId === thread && params.turnId === turn && params.itemId === itemId) {
        this.expire(request, false)
      }
    }
  }

  private snapshotItems(params: Record<string, unknown>): NativeItem[] {
    const turn = record(params.turn)
    if (turn.itemsView !== 'full' || !Array.isArray(turn.items)) return []
    const hidden = restricted(params) || restricted(turn)
    return turn.items.map(raw => (hidden ? { ...record(raw), isSecret: true } : record(raw)) as NativeItem)
  }

  private notification({ method, params: p }: RpcNotification): void {
    if (!this.threadId && method === 'turn/started' && text(p.threadId)) {
      if (this.startupTurns.size >= 128) this.die(new Error('初始化期间原生启动事件过多，无法确认会话归属。'))
      else this.startupTurns.add(text(p.threadId))
      return
    }
    if (method === 'serverRequest/resolved') {
      const pending = this.requests.get(p.requestId as RpcRequest['id'])
      if (pending && pending.message.params.threadId === p.threadId) this.expire(pending, true)
      return
    }
    if (this.threadId === undefined && (method === 'thread/tokenUsage/updated' || ((method === 'item/started' || method === 'item/completed') && record(p.item).type === 'contextCompaction'))) {
      if (this.startupUsage.length >= 64 || Buffer.byteLength(JSON.stringify(p)) > 32_768) {
        this.die(new Error('恢复期间的计量通知超限，不能证明当前用量。')); return
      }
      this.startupUsage.push({ method, params: p })
      return
    }
    if (this.failure !== undefined) return
    const isRoot = this.threadId !== undefined && p.threadId === this.threadId
    const nativeItem: Record<string, unknown> = restricted(p) ? { ...record(p.item), isSecret: true } : record(p.item)
    const itemEvent = method === 'item/started' || method === 'item/completed'
    if (itemEvent && p.itemId !== undefined && p.itemId !== nativeItem.id) return
    const tool = itemEvent && TOOL_TYPES.has(text(nativeItem.type)) && !!text(nativeItem.id)
    const scoped = method.startsWith('item/') || method.startsWith('turn/')
    const frame = { method, params: p }
    const identity = this.frameTurn(frame)
    if (isRoot && scoped && !identity) return
    if (isRoot && method === 'turn/started' && identity !== this.turnId) this.terminalStop?.controller.abort()
    if (method === 'turn/completed' && !['completed', 'interrupted', 'failed'].includes(text(record(p.turn).status))) return
    if (isRoot && method === 'turn/completed' && this.closedTurns.has(identity)) {
      // A repeated, richer snapshot may resolve *registered* calls but must
      // never append old text, run goal transitions or create a new tool.
      for (const item of this.snapshotItems(p)) {
        if (TOOL_TYPES.has(item.type) && text(item.id)) this.toolEvent(this.threadId!, identity, item, true, true)
      }
      return
    }
    if (isRoot && !this.busy && identity && !this.closedTurns.has(identity) && !restricted(p)) {
      const run = this.independent
      if (method === 'turn/started' && this.preparingHost) { this.preparingHost.observed = true; return }
      if (run && method === 'turn/started' && record(p.turn).status === 'inProgress') { run.start(identity); return }
      if (run && method === 'thread/goal/updated') run.observe(identity, p.goal)
      if (run && method === 'turn/completed' && run.end(identity, text(record(p.turn).status))) {
        this.closedTurns.add(identity)
        if (this.closedTurns.size > 2048) this.closedTurns.delete(this.closedTurns.values().next().value!)
        this.finishIndependent(run)
        return
      }
    }
    if (isRoot && this.staged && (scoped || method === 'thread/tokenUsage/updated')) {
      if (!identity) return
      if (this.closedTurns.has(identity)) {
        if (tool && method === 'item/completed') this.toolEvent(this.threadId!, identity, nativeItem as NativeItem, true, false)
        return
      }
      const bytes = Buffer.byteLength(JSON.stringify(frame))
      if (this.staged.frames.length >= 256 || this.staged.bytes + bytes > 2 * 1024 * 1024) {
        const failure = new Error('启动回执前的事件超过容量上限；提交结果未知，请先核查原生记录，切勿重试。')
        this.staged = undefined
        this.die(failure)
        return
      }
      this.staged.frames.push(frame)
      this.staged.bytes += bytes
      return
    }
    if (isRoot && tool && text(p.turnId) && (!this.busy || this.cancellation || p.turnId !== this.turnId)) {
      // Old completions have their own, strictly narrower path. No active-turn
      // reducer, child state, new card, or cancellation is allowed on this path.
      this.toolEvent(this.threadId!, text(p.turnId), nativeItem as NativeItem, method === 'item/completed', false)
      return
    }
    if (isRoot && scoped && method !== 'turn/started' && identity !== this.turnId) return
    if (isRoot && method === 'turn/started' && (this.closedTurns.has(identity) || (this.busy && identity !== this.turnId))) return
    if (isRoot && method.startsWith('item/') && (!this.busy || this.cancellation) && nativeItem.type !== 'contextCompaction') return
    const thread = text(p.threadId)
    const child = !isRoot && ownsAgent(this.nativeState, thread) ? this.nativeState.agents[thread] : undefined
    if (!isRoot && thread && method !== 'thread/started') {
      if (!child) return
      if (identity && method === 'turn/completed') {
        for (const item of this.snapshotItems(p)) {
          if (text(item.id) && TOOL_TYPES.has(item.type)) this.toolEvent(thread, identity, item, true, true)
        }
        this.finishChild(thread, identity)
      }
      if (tool && method === 'item/completed' && identity && (identity !== child.activeTurnId || this.cancellation)) {
        this.toolEvent(thread, identity, nativeItem as NativeItem, true, false)
        return
      }
      if (method.startsWith('item/') && (!identity || identity !== child.activeTurnId)) return
      if (identity && !['turn/started', 'turn/completed'].includes(method) && identity !== child.activeTurnId) return
    }
    if (method.startsWith('item/')) {
      const itemId = text(nativeItem.id) || text(p.itemId)
      if (itemId) {
        const key = this.calls.key(thread, identity, itemId)
        if (restricted(p) || restricted(nativeItem)) {
          if (this.hiddenItems.size >= 8192 && !this.hiddenItems.has(key)) {
            this.die(new Error('受限条目身份记录已满，无法继续安全显示。请核查原生记录。')); return
          }
          this.hiddenItems.add(key)
          this.invalidateApprovals(thread, identity, itemId)
        }
        if (this.hiddenItems.has(key)) {
          // Only terminal status processing may inspect a restricted item. Do
          // not pass its arguments, deltas, child payloads or images onward.
          if ((isRoot || child) && tool) this.toolEvent(thread, identity, nativeItem as NativeItem, method === 'item/completed', false)
          return
        }
      } else if (restricted(p) || restricted(nativeItem)) return
    }
    if (!restricted(p) && (!identity || (isRoot ? identity === this.turnId : child?.activeTurnId === identity))) this.diagnostics.notification(frame)
    if (restricted(p) && !itemEvent && method !== 'turn/completed') return
    if (child && tool) this.toolEvent(thread, identity, nativeItem as NativeItem, method === 'item/completed', false)
    if (this.busy && this.cancellation === undefined && !tool && !(isRoot && p.turnId && p.turnId !== this.turnId)) {
      const kind = PROGRESS_KIND.get(method)
      if ((isRoot || child) && kind && identity) {
        const id = text(p.itemId)
        if (!id || (nativeItem.id !== undefined && nativeItem.id !== id)) return
        const key = this.calls.key(text(p.threadId), identity, id)
        const prior = this.calls.get(key)
        const call = prior ?? (child ? this.childCall(thread, identity, id, kind) : this.admit(key, kind))
        if (!call || call.kind !== kind || call.closed || call.evidence || call.conflict) return
        // Output can arrive before item/started. Track the deadline, not a
        // fabricated host tool call. A real start can still promote this row.
        if (!prior) call.progressOnly = true
        if (method === 'item/fileChange/patchUpdated' && !call.progressOnly) {
          this.bindFiles(call, thread, identity, { type: kind, id, changes: p.changes, status: 'inProgress' })
        }
        this.progress.notification(frame, child ? undefined : key)
      } else if (isRoot || (child?.activeTurnId === identity && identity)) {
        this.progress.notification(frame)
      }
    }
    if (this.agents.notification({ method, params: p })) {
      for (const pending of this.requests.values()) {
        if (pending.message.params.threadId === p.threadId && !this.requestOwner(pending.message)) this.expire(pending, false)
      }
      if (!this.busy && !this.controlling && Object.values(this.nativeState.agents).some(runningAgent)) this.stopChildren()
      else this.observeLifecycle()
      return
    }
    if (p.threadId !== this.threadId) return
    if (method === 'thread/settings/updated') {
      this.controls.restoreSpeed(record(p.threadSettings).serviceTier)
      return
    }
    if (method === 'thread/name/updated') {
      const name = this.controls.observeName(p.threadName)
      if (name) this.deps.onNativeName?.(name)
      return
    }
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      try { this.controls.observeGoal(method.endsWith('/cleared') ? null : p.goal) }
      catch (error) { this.deps.warn(String(error)) }
      if (!this.busy && !this.controlling && !this.independent && !this.hostGoals.synchronizing && this.hostGoals.managed()) this.pauseGoalAtBoundary()
      return
    }
    if (method === 'turn/started') {
      if (!this.busy && !['requested', 'running'].includes(this.nativeState.compaction.status)) {
        // An unsolicited start is not proof that this plugin owns the turn.
        this.diagnostics.set({ id: 'unownedTurn', kind: 'turnIdentity', severity: 'warning', message: '观察到归属未确认的原生回合，未中断或追加输入，请先核查。' })
        if (this.deps.operations) this.die(new Error('存在归属不明的原生回合，未接管或中断，请核查原生线程。'))
        return
      }
      if (this.nativeState.compaction.status === 'requested' && identity && identity !== this.turnId) {
        this.usageTracker.beginTurn(this.appliedModel)
        this.turnId = identity
      }
      this.usageTracker.setActiveTurnId(this.turnId)
      this.changes.notify()
      return
    }
    if ((method === 'item/started' || method === 'item/completed') && record(p.item).type === 'contextCompaction') {
      if (typeof p.turnId === 'string' && this.turnId && p.turnId !== this.turnId) return
      const id = text(record(p.item).id)
      const key = JSON.stringify([identity, id])
      if (!id || this.compacted.has(key)) return
      if (method === 'item/completed') {
        this.compacted.add(key)
        if (this.compacted.size > 2048) this.compacted.delete(this.compacted.values().next().value!)
      }
      this.usageTracker.clearSample()
      this.nativeState = { ...this.nativeState, usage: this.usageTracker.snapshot, compaction: {
        status: method === 'item/started' ? 'running' : 'completed', itemId: text(record(p.item).id),
      } }
      this.deps.publishNativeState(this.nativeState)
      return
    }
    if (identity && this.turnId && identity !== this.turnId) return
    if (method === 'model/rerouted') {
      if (!this.busy || this.cancellation || !identity || identity !== this.turnId) return
      const target = text(p.toModel)
      if (p.reason === 'highRiskCyberActivity' && p.fromModel === this.selectedModel(this.appliedModel) && /^[\w./:-]{1,200}$/.test(target)) {
        this.appliedModel = target
        this.diagnostics.set({ id: 'modelRoute', kind: 'modelRoute', severity: 'info', message: '原生服务已确认本轮模型改道，后续用量按新模型记录。' })
      } else this.diagnostics.set({ id: 'modelRoute', kind: 'modelRoute', severity: 'warning', message: '原生模型改道通知不完整，未改变计量归属。' })
      return
    }
    if (method === 'turn/completed') {
      const turn = record(p.turn)
      clearTimeout(this.overloadTimer); this.overloadTimer = undefined
      this.closedTurns.add(identity)
      if (this.closedTurns.size > 2048) this.closedTurns.delete(this.closedTurns.values().next().value!)
      if (this.busy && this.turnId) {
        for (const item of this.snapshotItems(p)) {
          if (!text(item.id) || !text(item.type)) continue
          if (TOOL_TYPES.has(item.type)) this.toolEvent(this.threadId!, this.turnId, item, true, true)
          else if (!this.cancellation && item.type === 'agentMessage') this.finalMessage(item)
        }
        this.usageTracker.setActiveTurnId(this.turnId)
        const wallClockDuration = this.elapsedTurnDuration()
        this.usageTracker.finishTurn(this.turnId, turnDurationMs(turn) ?? wallClockDuration)
      }
      this.nativeState = { ...this.nativeState, ...(this.turnId ? { turnId: this.turnId } : {}),
        usage: this.usageTracker.snapshot,
        ...(['requested', 'running'].includes(this.nativeState.compaction.status) ? { compaction: { status: turn.status === 'completed' ? 'completed' : 'failed' } } : {}) }
      this.deps.publishNativeState(this.nativeState)
      if (!this.busy) { this.changes.notify(); return }
      const hidden = restricted(p) || restricted(turn) || restricted(record(turn.error))
      if (turn.status === 'completed' && !hidden && !this.cancellation && this.nativeState.plan.final &&
          this.nativeState.plan.turnId === identity && this.nativeState.mode.selected === 'plan') this.completedPlan = this.nativeState.plan
      const failure = classifyFailure(hidden ? undefined : record(turn.error).codexErrorInfo, hidden ? '' : text(record(turn.error).message))
      const failureMessage = failure.details ?? failure.message
      this.pauseGoalAtBoundary(turn.status === 'failed' ? failureMessage || 'Codex 原生回合执行失败。' : undefined)
      this.stopChildren()
      this.busy = false
      this.permissionAbort.abort(new Error('Codex 回合已结束。'))
      this.cancelRequests()
      this.calls.finishTurn(this.turnAbort.signal)
      for (const child of this.childTurns.values()) this.calls.finishTurn(child)
      this.childTurns.clear()
      const permissionBoundary = this.permissionBoundary
      if (permissionBoundary && permissionBoundary.turnId === this.turnId) permissionBoundary.completed(text(turn.status))
      if (this.cancellation !== undefined) {
        if (this.terminalStop && turn.status === 'interrupted' && !hidden) void this.stopInterruptedTerminal(identity)
        else this.completeCancellation()
      }
      else if (permissionBoundary && permissionBoundary.turnId === this.turnId && turn.status === 'interrupted') {
        // Keep the DSH operation open; syncPermissions will resume this thread
        // without resending the user's input or discarding completed tools.
      }
      else {
        const status = text(turn.status)
        if (status === 'failed') this.diagnostics.set(failure)
        const reason: FinishReason = this.overloaded ? { kind: 'error', failure: { message: '工具记录已满，请核查原生记录和实际产物。', code: 'CODEX_RECEIPT_LIMIT' } }
          : status === 'completed' ? { kind: 'stop' } : status === 'interrupted' ? ABORTED
          : { kind: 'error', failure: { message: failureMessage || `Codex 回合失败（${status}）`, code: 'CODEX_TURN_FAILED' } }
        this.events.push({ type: 'end', reason })
      }
      this.changes.notify()
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      this.recordUsage(p, this.busy && this.cancellation === undefined)
      return
    } else if (method === 'turn/plan/updated') {
      if (!this.busy || this.cancellation !== undefined) return
      const parsed = nativeStateSchema.shape.plan.safeParse({ ...this.nativeState.plan, turnId: text(p.turnId), explanation: typeof p.explanation === 'string' ? p.explanation : undefined, steps: p.plan })
      if (parsed.success) this.updateState({ plan: parsed.data })
    } else if (method === 'item/plan/delta') {
      if (!this.busy || this.cancellation !== undefined || this.nativeState.plan.final) return
      this.updateState({ plan: { ...this.nativeState.plan, text: this.nativeState.plan.text + text(p.delta) } })
    } else if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
      if (!this.busy || this.cancellation !== undefined || p.isSecret === true || !text(p.itemId)) return
      const kind = method.includes('/reasoning/') ? 'reasoning' : 'text'
      const key = `${text(p.itemId)}:${kind}`
      if (this.finalized.has(key)) return
      this.streamed.set(key, (this.streamed.get(key) ?? '') + text(p.delta))
      this.events.push({ type: kind, text: text(p.delta) })
    } else if (method === 'item/started' || method === 'item/completed') {
      if (!this.busy || this.cancellation !== undefined) return
      const raw = record(p.item)
      if (!text(raw.id) || !text(raw.type)) return
      const item = raw as NativeItem
      if (method === 'item/completed' && (item.type === 'sleep' || item.type === 'functionCallOutput')) {
        this.diagnostics.set({ id: `native:${item.type}`, kind: 'nativeNotice', severity: 'info',
          message: item.type === 'sleep' ? '原生等待（sleep）已结束，未创建执行卡。' : '收到原生函数输出（functionCallOutput），未回显未核验正文。' })
        return
      }
      if (item.type === 'plan' && method === 'item/completed') {
        if (!this.nativeState.plan.final) {
          this.updateState({ plan: { ...this.nativeState.plan, turnId: identity, text: text(item.text), final: true } })
          this.events.push({ type: 'text', text: text(item.text) })
        }
        this.changes.notify()
        return
      }
      if (TOOL_TYPES.has(item.type)) {
        this.toolEvent(text(p.threadId), text(p.turnId), item, method === 'item/completed', false)
      } else if (method === 'item/completed' && ['agentMessage', 'plan', 'reasoning'].includes(item.type)) {
        this.finalMessage(item)
      }
    } else if (method === 'error' && p.willRetry !== true) {
      if (!this.busy || this.cancellation !== undefined) return
      // The authoritative failure arrives in turn/completed; retain useful diagnostics.
      this.deps.warn(classifyFailure(record(p.error).codexErrorInfo, text(record(p.error).message)).message)
    }
    this.changes.notify()
  }

  private recordUsage(p: Record<string, unknown>, active: boolean): void {
    const usage = record(p.tokenUsage)
    if (this.usageTracker.update(usage, text(p.turnId) || undefined, this.appliedModel, active, ['requested', 'running'].includes(this.nativeState.compaction.status))) {
      this.nativeState = { ...this.nativeState, usage: this.usageTracker.snapshot }
      this.deps.publishNativeState(this.nativeState)
      if (positiveInteger(usage.modelContextWindow)) this.deps.onContextWindow(this.appliedModel, usage.modelContextWindow)
    }
  }

  private requestOwner(message: RpcRequest): boolean {
    if (!this.busy || !this.threadId || !this.turnId || this.staged || this.overloaded || this.cancellation || this.failure || this.permissionBoundary
      || this.permissionAbort.signal.aborted || this.closedTurns.has(this.turnId) || this.deps.isCurrent?.() === false) return false
    const p = message.params, thread = text(p.threadId), turn = text(p.turnId)
    // MCP permits uncorrelated requests but this host has no standalone prompt
    // owner. Do not borrow a busy turn (nor invent an item id) to authorize one.
    if (!thread.trim() || !turn.trim() || (!text(p.itemId).trim() && message.method !== 'mcpServer/elicitation/request')) return false
    if (thread === this.threadId) return turn === this.turnId
    const agent = Object.hasOwn(this.nativeState.agents, thread) ? this.nativeState.agents[thread] : undefined
    return !!agent && agent.threadId === thread && agent.parentThreadId === this.threadId && agent.activeTurnId === turn
      && runningAgent(agent) && !agent.interruptRequested
  }
  private async confirmRequest(pending: PendingRequest, signal: AbortSignal): Promise<void> {
    const { message, turn } = pending
    const check = (): void => {
      signal.throwIfAborted()
      if (turn !== this.turnAbort.signal || this.requests.get(message.id) !== pending || !this.requestOwner(message)
        || this.appliedPolicy !== JSON.stringify(this.deps.policy())) throw new Error('审批身份或权限已改变。')
      const call = this.calls.get(pending.key)
      if (!call || call.closed || call.evidence || call.outcome || call.conflict) throw new Error('审批目标已关闭。')
      if (APPROVAL_METHODS.has(message.method)) {
        const p = message.params
        const key = this.calls.key(text(p.threadId), text(p.turnId), text(p.itemId))
        const actual = this.calls.get(key)
        if (message.method === 'item/fileChange/requestApproval' && (!pending.fileScope || pending.fileScope !== actual?.fileScope)) throw new Error('审批文件或补丁内容已改变。')
        if (this.hiddenItems.has(key) || actual?.restricted || actual?.evidence || actual?.closed || actual?.conflict || actual?.outcome ||
          (actual && message.method !== 'item/permissions/requestApproval' && actual.kind !== message.method.split('/')[1])) {
          throw new Error('原操作已结束或审批目标不明确。')
        }
      }
    }
    check()
    const id = text(message.params.threadId)
    if (id === this.threadId) return
    const metadata = record(record(await untilAborted(this.server!.request('thread/read', { threadId: id, includeTurns: false }), signal)).thread)
    check()
    if (metadata.id !== id || metadata.parentThreadId !== this.threadId || record(metadata.status).type !== 'active') throw new Error('原生父子线程身份未确认。')
    const list = record(await untilAborted(this.server!.request('thread/turns/list', { threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }), signal))
    check()
    const latest = record(Array.isArray(list.data) ? list.data[0] : undefined)
    if (latest.id !== message.params.turnId || latest.status !== 'inProgress') throw new Error('原生子线程回合未确认。')
  }
  private serverRequest(message: RpcRequest): void {
    const { id, method, params: p } = message
    const approval = APPROVAL_METHODS.has(method)
    if (this.seenRequests.has(id)) {
      const previous = this.requests.get(id)
      if (previous && (previous.message.method !== method || JSON.stringify(previous.message.params) !== JSON.stringify(p))) {
        this.expire(previous, false)
      }
      return
    }
    // IDs are scoped to this app-server connection. Never evict a resolved id
    // to re-authorize a later replay, and never retain a resolved payload.
    if (this.seenRequests.size >= 8192 || (typeof id === 'string' ? !id.trim() || id.length > 256 : !Number.isSafeInteger(id))) {
      this.server?.reject(id, 'Invalid or exhausted Codex request identity'); return
    }
    this.seenRequests.add(id)
    if (!approval && method !== 'item/tool/requestUserInput' && method !== 'mcpServer/elicitation/request') {
      this.server?.reject(id, 'Unsupported Codex client request'); return
    }
    const bytes = Buffer.byteLength(JSON.stringify(p))
    const owner = this.requestOwner(message)
    const hidden = restricted(p) || this.hiddenItems.has(this.calls.key(text(p.threadId), text(p.turnId), text(p.itemId)))
    const full = this.requests.size >= 128 || bytes + this.requestBytes > 2 * 1024 * 1024
    if (!owner || hidden || full || (approval && !canApproveOnce(message))) {
      this.respondCancelled(message)
      const reason = !owner ? '交互请求的身份或回合归属无法核验' : hidden ? '请求含受限内容'
        : full ? '交互请求超过容量上限' : '原生审批未提供可安全使用的一次允许选项'
      this.deps.warn(`${reason}，已拒绝。`)
      return
    }
    const threadId = text(p.threadId), turnId = text(p.turnId), itemId = text(p.itemId)
    const existing = this.calls.get(this.calls.key(threadId, turnId, itemId))
    if (method === 'item/fileChange/requestApproval' && (!existing?.fileScope || existing.progressOnly || existing.restricted || existing.closed || existing.outcome || existing.conflict)) {
      this.respondCancelled(message); this.deps.warn('文件审批无法核实完整的操作目标，已拒绝。'); return
    }
    const execution = approval && !existing?.progressOnly && !existing?.childProgressKey ? existing : undefined
    if (execution && (execution.evidence || execution.conflict || execution.closed || execution.outcome ||
      (method !== 'item/permissions/requestApproval' && execution.kind !== method.split('/')[1]))) {
      this.respondCancelled(message); return
    }
    const key = execution?.key ?? this.calls.key(threadId, turnId, itemId, id)
    if (!execution) {
      if (!this.admit(key, method, true)) { this.respondCancelled(message); return }
      this.enqueueMirror(key, { id: key, type: approval ? 'approval' : 'requestUserInput' })
    }
    const timeout = 600_000
    const timer = setTimeout(() => this.expire(pending, false), timeout)
    timer.unref()
    const pending: PendingRequest = { message, key, fileScope: existing?.fileScope, turn: this.turnAbort.signal, cancel: new AbortController(), bytes, timer, asking: false }
    this.requests.set(id, pending)
    this.requestBytes += bytes
    this.changes.notify()
  }
  private takeRequest(pending: PendingRequest): boolean {
    if (this.requests.get(pending.message.id) !== pending) return false
    this.requests.delete(pending.message.id)
    this.requestBytes -= pending.bytes
    clearTimeout(pending.timer)
    return true
  }
  private expire(pending: PendingRequest, resolved: boolean): void {
    if (!this.takeRequest(pending)) return
    pending.cancel.abort()
    const call = this.calls.get(pending.key)
    if (resolved && call?.synthetic) { call.suppressMirror = true; call.consumed = true }
    if (!resolved) this.respondCancelled(pending.message)
    this.calls.answer(pending.key, { text: resolved ? '请求已由原生端解决，未补发回答。' : '交互已取消、超时或失效，未授权。', isError: true })
    this.changes.notify()
  }
  private async answer(pending: PendingRequest, callId: string, ask: AskFn, outerSignal: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([outerSignal, this.permissionAbort.signal, pending.cancel.signal])
    const { message, key } = pending
    let result: unknown
    let failed = false
    try {
      await this.confirmRequest(pending, signal)
      signal.throwIfAborted()
      if (message.method === 'item/tool/requestUserInput') {
        const questions = toDshQuestions(message.params)
        const answer = questions.length ? await untilAborted(this.deps.askQuestion(questions, signal), signal) : undefined
        const reply = filterCodexAnswers(questions, answer)
        result = reply ?? { answers: {} }
        failed = !reply
      } else if (message.method === 'mcpServer/elicitation/request') {
        result = await untilAborted(answerElicitation(message.params, this.deps.askQuestion, signal), signal)
        failed = record(result).action !== 'accept'
      } else {
        const outcome = await untilAborted(ask({ reason: permissionReason(message, pending.fileScope?.targets), ...(key === callId ? { callId } : {}) }, signal), signal)
        result = permissionResult(message, signal.aborted ? 'cancelled' : outcome)
        failed = outcome !== 'allowed-once'
      }
      if (!failed) await this.confirmRequest(pending, signal)
      if (signal.aborted || !this.requestOwner(message) || this.appliedPolicy !== JSON.stringify(this.deps.policy())) {
        this.expire(pending, false); return
      }
      if (!this.takeRequest(pending)) return
      if (result === undefined) this.server?.reject(message.id, 'No safe Codex response is available')
      else this.server?.respond(message.id, result)
    } catch {
      if (this.requests.get(message.id) === pending) { this.expire(pending, false); return }
      // Once a response was attempted it is ambiguous, never send a second one.
      failed = true
      if (!signal.aborted) this.deps.warn('Codex 交互回执未确认，请核查原生状态。')
    }
    this.calls.answer(key, { text: failed ? 'DSH 未允许或未能完成这次请求。' : 'DSH 已回答这次请求，不代表工具执行成功。', isError: failed })
    this.changes.notify()
  }
  private respondCancelled(message: RpcRequest): void {
    const result = message.method === 'item/tool/requestUserInput' ? { answers: {} }
      : message.method === 'mcpServer/elicitation/request' ? { action: 'cancel', content: null, _meta: null }
        : permissionResult(message, 'cancelled')
    try {
      if (result === undefined) this.server?.reject(message.id, 'No permitted negative decision')
      else this.server?.respond(message.id, result)
    } catch { /* transport is already gone */ }
  }
  private cancelRequests(): void {
    for (const pending of this.requests.values()) this.expire(pending, false)
  }
  private interrupt(): void {
    if (!this.turnId || !this.server || !this.busy || this.interrupted || this.permissionBoundary?.turnId === this.turnId) return
    this.interrupted = true
    const stop = this.terminalStop
    void this.sendInterrupt(this.turnId).then(ack => stop?.ack.resolve(ack), () => {
      stop?.ack.resolve(false)
      this.deps.warn('Codex 中断未确认，请核查原生记录。')
    })
  }
  private async sendInterrupt(turn: string): Promise<boolean> {
    const ops = this.deps.operations, operation = this.activeOperation
    if (ops) {
      if (!operation) throw new Error('缺少中断操作所有者。')
      await ops.cancel(operation)
      if (!await ops.claimInterrupt(operation, turn)) throw new Error('未取得当前操作的中断许可。')
    }
    if (this.failure || !this.busy || turn !== this.turnId || operation !== this.activeOperation || this.deps.isCurrent?.() === false) return false
    await this.server!.request('turn/interrupt', { threadId: this.threadId, turnId: turn })
    return true
  }
  private warnTerminal(): void {
    try {
      if (!this.failure && this.deps.isCurrent?.() !== false) this.diagnostics.set({ id: 'terminalStop', kind: 'terminalStop', severity: 'warning',
        message: '回合已中断，但未确认命令退出。请核查原生终端和实际产物，切勿直接重试。' })
    } catch { /* a disposed projection must not retain the cancellation barrier */ }
  }
  /** Codex can acknowledge interruption and leave unified exec running. Wait for
   * both receipts before checking one exact ownership pair. No OS PID, command
   * string matching, thread-wide cleanup or retries. A terminate receipt is not
   * an item result: only the ordinary late tool path can settle that receipt. */
  private async stopInterruptedTerminal(turn: string): Promise<void> {
    const stop = this.terminalStop!, { call, controller: { signal } } = stop
    const server = this.server!, threadId = this.threadId!, terminal = call.terminal
    const current = () => this.terminalStop === stop && !signal.aborted && !this.failure && !this.busy && !this.independent && !this.controlling &&
      this.server === server && this.threadId === threadId && this.turnId === turn && this.deps.isCurrent?.() !== false &&
      call.terminal === terminal && this.calls.singleTerminal(this.turnAbort.signal) === call
    let confirmed = false
    try {
      if (!terminal || !await untilAborted(stop.ack.promise, signal) || !current()) return
      const result = record(await untilAborted(server.request('thread/backgroundTerminals/list', { threadId, limit: 8 }), signal))
      if (restricted(result) || !Array.isArray(result.data) || result.data.length > 8 || result.nextCursor !== null) return
      const { itemId, processId } = terminal
      const rows = result.data.map(record)
      if (rows.some(row => !text(row.itemId) || !text(row.processId) || !text(row.cwd) || restricted(row) ||
        (row.threadId !== undefined && row.threadId !== threadId) || (row.turnId !== undefined && row.turnId !== turn))) return
      const matches = rows.filter(row => row.itemId === itemId || row.processId === processId)
      if (matches.length !== 1 || matches[0]?.itemId !== itemId || matches[0].processId !== processId ||
        matches[0].cwd !== this.deps.cwd || !current()) return
      const reply = await untilAborted(server.request('thread/backgroundTerminals/terminate', { threadId, processId }), signal)
      confirmed = record(reply).terminated === true
    } catch { /* unsupported, timed out or superseded; no fallback */ }
    finally {
      if (this.terminalStop === stop) {
        if (!confirmed && !call.evidence) this.warnTerminal()
        this.completeCancellation()
      }
    }
  }
  private completeCancellation(): void {
    this.terminalStop?.controller.abort()
    this.terminalStop = undefined
    this.finishCancellation?.()
    this.finishCancellation = undefined
    this.cancellation = undefined
  }
  private die(error: Error): void {
    if (this.failure !== undefined) return
    this.failure = error
    this.staged = undefined
    clearTimeout(this.overloadTimer); this.overloadTimer = undefined
    this.childTurns.clear()
    this.calls.dispose()
    clearTimeout(this.progressTimer); this.progressTimer = undefined
    try { this.hostGoals.fail(error) } catch (cause) { this.deps.warn(`DSH 目标状态回传失败：${String(cause)}`) }
    this.busy = false
    clearTimeout(this.lifecycleTimer); this.lifecycleTimer = undefined
    if (this.nativeState.goal?.status === 'active') {
      this.nativeState = { ...this.nativeState, goalControl: { ...this.nativeState.goalControl, error: '连接已结束；恢复时将重新读取并暂停原生目标。' } }
    }
    try { this.progress.stop('connectionLost') } catch { /* session disposed */ }
    try { this.agents.disconnected() } catch { /* the DSH session may already be disposed */ }
    if (['requested', 'running'].includes(this.nativeState.compaction.status)) {
      this.nativeState = { ...this.nativeState, compaction: { status: 'failed' } }
      try { this.deps.publishNativeState(this.nativeState) } catch { /* session may already be disposed */ }
    }
    this.turnAbort.abort(error)
    this.lifetime.abort(error)
    this.cancelRequests()
    this.completeCancellation()
    this.events.push({ type: 'failure', error })
    this.changes.notify()
    void this.server?.close()
  }
  private throwIfDead(): void {
    if (this.failure !== undefined) { this.failureRead = true; throw this.failure }
    if (this.deps.isCurrent?.() === false) throw new Error('会话实例已切换，已拒绝旧连接操作。')
  }
  private replay(completed = false): { replayState?: ReturnType<typeof nativeReplayState> } {
    return this.threadId === undefined ? {} : { replayState: nativeReplayState(this.threadId, this.deps.dshSessionId, this.turnId,
      this.deps.operations ? { operationLedgerVersion: 1, ...(completed && this.activeOperation && this.turnId ? { codexTurnCompleted: true } : {}) } : undefined) }
  }
  private async *readStep(signal: AbortSignal): AsyncGenerator<StreamChunk> {
    const blocks = new StepBlocks()
    const onAbort = (): void => this.abandonTurn()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        const event = await this.events.next(signal)
        if (event.type === 'text' || event.type === 'reasoning') yield* blocks.delta(event.type, event.text)
        else if (event.type === 'tool') {
          if (this.calls.get(event.key)?.suppressMirror) continue
          // Commit the initial row when the host receives the card, not on every streamed delta.
          if (this.progressTimer && this.nativeState.tools[event.key]) {
            try { this.updateState({}) } catch { this.deps.warn('工具进度未能发布，请核查原生记录。') }
          }
          yield* blocks.toolCall({ id: ToolCallId(event.key), name: MIRROR_TOOL_NAME, arguments: event.args })
          yield { type: 'finish', reason: { kind: 'tool-calls' }, ...this.replay() }
          return
        } else if (event.type === 'end') {
          await this.goalBoundary
          await this.childrenBoundary
          const next = this.queued[0]
          if (next && event.reason.kind === 'stop') {
            await this.submit(next.input, next.request, signal, false, next)
            if (this.busy || this.events.size) continue
          }
          if (next && event.reason.kind !== 'stop') this.diagnostics.set({ id: 'queue', kind: 'queue', severity: 'warning', message: '上轮未成功，待发送消息已保留。请用 /codex operations 核查，不会自动重放。' })
          yield* blocks.close()
          yield { type: 'finish', reason: event.reason, ...this.replay(event.reason.kind === 'stop') }
          return
        } else if (event.type === 'failure') { this.failureRead = true; throw event.error }
      }
    } catch (error) {
      if (!signal.aborted) throw error
      yield* blocks.close()
      yield { type: 'finish', reason: ABORTED, ...this.replay() }
    } finally { signal.removeEventListener('abort', onAbort) }
  }
}
