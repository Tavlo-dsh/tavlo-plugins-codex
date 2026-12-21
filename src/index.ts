/** DSH provider backed by the locally installed Codex app-server. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { SessionTitleProviderId, normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { CodexAdapter } from './adapter.ts'
import { AppServerClient } from './app-server.ts'
import { AuxiliaryRouter } from './auxiliary.ts'
import type { AuxiliaryConfig } from './auxiliary.ts'
import { CodexSession } from './codex-session.ts'
import type { PermissionAsk } from './codex-session.ts'
import { createCodexTool } from './codex-tool.ts'
import { MIRROR_TOOL_NAME, PLUGIN_HOME, PROVIDER } from './constants.ts'
import { publishContextWindow } from './context-window.ts'
import { locateCodexHere } from './executable.ts'
import type { CodexExecutable } from './executable.ts'
import { fetchCodexModels, ModelCatalog } from './models.ts'
import { nativePolicy } from './permissions.ts'
import type { EffectivePermissions, PermissionPresets } from './permissions.ts'
import type { DshAnswer, DshQuestion } from './questions.ts'
import { SessionRegistry } from './session-registry.ts'
import type { SessionStart } from './session-registry.ts'
import { codexSpawnSpec } from './spawn.ts'
import { initialNativeState, nativeStateProjectionWithDefaults } from './native-state.ts'
import type { NativeState } from './native-state.ts'
import { openOperationStore, type OperationStore } from './operation-store.ts'
import { SessionOperations } from './operation-binding.ts'
import { openViewStore, type ViewOwner, type ViewStore } from './view-store.ts'
import { viewBinding, ViewStream } from './view-stream.ts'
import { codexCommand } from './commands.ts'
import { codexInitializeParams, DEFAULT_CLIENT_NAME } from './client-identity.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tavloCodex: TavloCodex
    dshHomePath?: (...segments: string[]) => string
    userQuestions?: {
      ask(request: { questions: DshQuestion[]; agent?: Agent; signal?: AbortSignal }): Promise<DshAnswer>
    }
  }
}
export interface Config {
  executable: string
  clientName: string
  fastMode?: boolean
  inheritCredentials: boolean
  env: Record<string, string>
  requestTimeoutMs: number
  cancelGraceMs: number
  disposeGraceMs: number
  auxiliary: AuxiliaryConfig
}
const AUXILIARY_SCHEMA: z<AuxiliaryConfig> = z.object({
  enabled: z.boolean().default(true),
  routes: z.array(z.object({ provider: z.string().required(), model: z.string().required() })).default([]),
  discovery: z.boolean().default(true),
})

export default class TavloCodex extends Service {
  static inject = ['llm', 'agents', 'tools', 'subprocess', 'sessionProjections', 'commands']
  static Config: z<Config> = z.object({
    executable: z.string().default(''),
    clientName: z.string().default(DEFAULT_CLIENT_NAME),
    fastMode: z.boolean().description('Codex Fast 模式；不设置时沿用原生配置，会话内可用 /codex fast on|off 切换。'),
    inheritCredentials: z.boolean().default(true),
    env: z.dict(z.string()).default({}),
    requestTimeoutMs: z.natural().min(1).default(60_000),
    cancelGraceMs: z.natural().min(1).default(10_000),
    disposeGraceMs: z.natural().min(1).default(3_000),
    auxiliary: AUXILIARY_SCHEMA.default({}),
  })
  private readonly registry: SessionRegistry
  readonly typertRemote = viewBinding<TavloCodex>(this)
  private readonly views: ViewStream
  private operations?: OperationStore
  private snapshots?: ViewStore
  private readonly invalidViews = new WeakSet<Session>()
  private readonly persisting = new Map<Session, Promise<void>>()
  private readonly pending = new Map<Session, NativeState>()
  private readonly catalog: ModelCatalog
  private readonly executable: CodexExecutable | undefined
  private nativeStateHandle: ProjectionHandle<NativeState> | undefined
  private discoveryClient: AppServerClient | undefined
  private discoveryPromise: Promise<void> | undefined
  private readonly modelRestore: Promise<void>
  private discoveryStopped = false

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'tavloCodex')
    codexInitializeParams(config.clientName)
    this.executable = locateCodexHere(config.executable || undefined)
    if (this.executable) ctx.logger.info(`using Codex at ${this.executable.path}, client ${config.clientName ?? DEFAULT_CLIENT_NAME}`)
    else ctx.logger.warn('未找到本机 Codex。请安装 @openai/codex 并登录，或配置 executable。')
    const homePath = ctx.get('dshHomePath') ?? ((...parts: string[]) => join(homedir(), '.dsh', ...parts))
    this.catalog = new ModelCatalog(PROVIDER, homePath(PLUGIN_HOME, 'models.json'),
      () => ctx.emit('llm/models-updated', PROVIDER), message => ctx.logger.warn(message))
    this.modelRestore = this.catalog.restore()
    this.registry = new SessionRegistry({
      getAgent: id => ctx.agents.get(id as SessionId),
      ask: (agent, request, signal) => this.ask(agent, request, signal),
      warn: message => ctx.logger.warn(message),
      createSession: (agent, id, cwd, start) => this.createSession(agent, id, cwd, start),
    })
    this.views = new ViewStream(ctx, (owner, _signal, inherited) => {
      const candidate = ctx.get('sessions')?.get(owner.sessionId as SessionId)
      const exact = candidate && candidate.header.createdAt === owner.createdAt && candidate.header.cwd === owner.cwd ? candidate : undefined
      const data = exact && this.registry.peek(exact)?.state || (owner.cwd ? this.snapshots?.get(owner) : undefined)
      if (data) return nativeStateProjectionWithDefaults(this.config.fastMode).wire.view(data)
      // Never issue permission to fall back to a parent's legacy projection.
      if (inherited || exact?.inheritedEventCount) return nativeStateProjectionWithDefaults(this.config.fastMode).wire.view(initialNativeState())
      return undefined
    })
    ctx.effect(() => ctx.commands.register(codexCommand({
      fastMode: config.fastMode,
      state: agent => {
        if (ctx.agents.get(agent.id) !== agent) return initialNativeState()
        return this.registry.peek(agent)?.state ?? this.displayState(agent.session)
      },
      resolve: agent => this.registry.resolveSession(agent),
      peek: agent => this.registry.peek(agent),
      rename: (agent, title) => {
        const titles = ctx.get('sessionTitle')
        if (!titles) throw new Error('DSH session-title 服务不可用。')
        return titles.rename(agent.session, title).title
      },
    })), 'tavloCodex.command')
    const auxiliary = new AuxiliaryRouter(ctx.llm, config.auxiliary, PROVIDER)
    ctx.on('llm/adapters-updated', () => auxiliary.reset())
    ctx.llm.registerAdapter([PROVIDER], new CodexAdapter({
      catalog: this.catalog, auxiliary, ensureModels: () => this.discoverModels(),
      resolveSession: id => this.registry.resolveSession(id),
      currentTurnMessageIds: (id, expected) => this.registry.currentTurnMessageIds(id, expected),
    }))
    const mirror = createCodexTool({ waitForTool: exec => this.registry.waitForTool(exec) })
    const visible = (scope?: object) => {
      if (!scope || !('id' in scope) || typeof scope.id !== 'string') return false
      const agent = ctx.agents.get(scope.id as SessionId)
      return agent === scope && this.registry.isOwnRoute(agent.model.current()?.provider ?? '')
    }
    ctx.tools.include({
      get: (name, scope) => name === mirror.name && visible(scope) ? mirror : undefined,
      getAll: scope => visible(scope) ? [mirror] : [],
    })
    ctx.on('session/event', (session, event) => {
      this.registry.observeEvent(session, event)
      if (event.type !== 'session/title' || event.data.source.kind === 'provider' && event.data.source.provider === 'tavlo-codex/native') return
      // Session append observers cannot recursively append another record.
      const live = this.registry.peek(session)
      if (!live) return
      queueMicrotask(() => {
        const agent = ctx.agents.get(session.id)
        const selection = agent?.model.current()
        if (agent?.session !== session || this.registry.peek(session) !== live || selection?.provider !== PROVIDER) return
        void live.setName(event.data.title, event.data.source.kind === 'user', { messages: [], model: selection.model, reasoningEffort: selection.reasoningEffort, currentTurnMessageIds: new Set() })
          .catch(error => ctx.logger.warn(`Codex name synchronization failed: ${String(error)}`))
      })
    })
    ctx.on('agent/disposed', ({ agent }) => this.registry.disposeSession(agent))
    const refreshGoal = (sessionId: string | Agent): void => {
      void this.registry.peek(sessionId)?.refreshHostGoal().catch(error => ctx.logger.warn(`Codex goal synchronization failed: ${String(error)}`))
    }
    ctx.on('goal/changed', ({ agent }) => refreshGoal(agent))
    ctx.on('goal/activation-changed', ({ sessionId }) => refreshGoal(sessionId))
    ctx.effect(() => async () => {
      this.discoveryStopped = true
      this.views.close()
      await Promise.allSettled([this.discoveryClient?.close(), this.registry.disposeAll('tavlo-plugins-codex 已停止或重新加载，这条回复没有完成。')])
      await Promise.allSettled(this.persisting.values())
      const closed = await Promise.allSettled([this.operations?.close(), this.snapshots?.close()])
      if (closed.some(result => result.status === 'rejected')) ctx.logger.warn('Codex 存储关闭未确认，请核实持久状态。')
    }, 'tavloCodex.sessions()')
  }
  protected async [Service.init](): Promise<void> {
    this.nativeStateHandle = await this.ctx.sessionProjections.register(nativeStateProjectionWithDefaults(this.config.fastMode))
    const storage: unknown = this.ctx.get('storageDomain')
    if (storage) {
      try { this.operations = await openOperationStore(storage) }
      catch { this.ctx.logger.warn('Codex 操作账本不可用；禁止向原生线程提交。') }
      try { this.snapshots = await openViewStore(storage) }
      catch { this.ctx.logger.warn('Codex 状态存储不可用；保留历史只读入口。') }
    }
    if (this.discoveryStopped) {
      await Promise.allSettled([this.operations?.close(), this.snapshots?.close()])
      return
    }
    this.views.register()
    void this.discoverModels()
  }
  watch(sessionId: string, signal: AbortSignal) { return this.views.watch(sessionId, signal, this.ctx) }

  private owner(session: Session): ViewOwner {
    return { sessionId: session.id, createdAt: session.header.createdAt, cwd: session.header.cwd ?? '' }
  }
  private displayState(session: Session): NativeState {
    const owner = this.owner(session)
    if (owner.cwd && this.snapshots) {
      try {
        const snapshot = this.snapshots.get(owner)
        if (snapshot) return snapshot
      } catch { this.invalidViews.add(session); return initialNativeState() }
    }
    const legacy = this.nativeStateHandle?.stateOf(session)
    if (!legacy || session.inheritedEventCount && legacy.dshSessionId !== owner.sessionId ||
        legacy.threadId && legacy.dshSessionId !== owner.sessionId) return initialNativeState()
    return structuredClone(legacy)
  }
  /** Keep one write and the newest state per current session; no journal of raw deltas. */
  private publish(session: Session, state: NativeState): void {
    if (this.discoveryStopped || !state.threadId || state.dshSessionId !== session.id) return
    this.views.publish(session, nativeStateProjectionWithDefaults(this.config.fastMode).wire.view(state))
    const store = this.snapshots
    if (!store || this.invalidViews.has(session)) return
    this.pending.set(session, state)
    if (this.persisting.has(session)) return
    const owner = this.owner(session)
    const persist = async () => {
      try {
        for (let next; (next = this.pending.get(session));) {
          this.pending.delete(session)
          await store.put(owner, next)
        }
      } catch {
        this.pending.delete(session)
        this.invalidViews.add(session)
        this.ctx.logger.warn('Codex 状态保存未确认；不要根据旧快照判断操作结果。')
      } finally { this.persisting.delete(session) }
    }
    this.persisting.set(session, Promise.resolve().then(persist))
  }
  private discoverModels(): Promise<void> {
    if (!this.executable) return Promise.resolve()
    if (this.discoveryPromise) return this.discoveryPromise
    const operation = this.runModelDiscovery()
    this.discoveryPromise = operation
    void operation.then(() => {
      if (this.discoveryPromise === operation) this.discoveryPromise = undefined
    })
    return operation
  }
  private async runModelDiscovery(): Promise<void> {
    await this.modelRestore
    if (!this.executable || this.discoveryStopped) return
    let client: AppServerClient | undefined
    let reportedFailure = false
    try {
      const environment = { ...(this.config.inheritCredentials ? process.env : scrubbedParentEnv()), ...this.config.env }
      let activeClient: AppServerClient | undefined
      client = new AppServerClient(
        this.ctx.subprocess.spawn(codexSpawnSpec(this.executable, process.cwd(), environment, this.config.disposeGraceMs)),
        {
          notification() {},
          request: message => activeClient?.reject(message.id, 'Model discovery does not handle interactive requests'),
          failure: error => {
            reportedFailure = true
            if (!this.discoveryStopped) this.ctx.logger.warn(`could not discover Codex models: ${String(error)}`)
          },
        },
        this.config.requestTimeoutMs,
        line => this.ctx.logger.debug(`codex model discovery: ${line}`),
      )
      activeClient = client
      this.discoveryClient = client
      await client.request('initialize', codexInitializeParams(this.config.clientName))
      if (this.discoveryStopped) return
      const models = await fetchCodexModels(client)
      if (!this.discoveryStopped) this.catalog.update(models)
    } catch (error) {
      if (!reportedFailure && !this.discoveryStopped) this.ctx.logger.warn(`could not discover Codex models: ${String(error)}`)
    } finally {
      if (this.discoveryClient === client) this.discoveryClient = undefined
      await client?.close().catch(() => undefined)
    }
  }
  private ask(agent: Agent, request: PermissionAsk, signal: AbortSignal): Promise<ApprovalOutcome> {
    if (signal.aborted || this.ctx.agents.get(agent.id) !== agent || agent.model.current()?.provider !== PROVIDER) return Promise.resolve('cancelled')
    // A native callback explicitly asks for approval. A sandbox setting cannot
    // stand in for the user's decision, even when the native defaults are broad.
    const approval = this.ctx.get('approval')
    return approval === undefined ? Promise.resolve('unavailable') : approval.request({
      agent, toolName: MIRROR_TOOL_NAME, reason: request.reason, signal,
      ...(request.callId === undefined ? {} : { callId: request.callId as ToolRunContext['callId'] }),
    })
  }
  private effectivePermissions(session: Session): EffectivePermissions | undefined {
    const sandbox = this.ctx.get('sandboxPolicy') as { resolve(request: { session: Session }): { mode: string; additionalWritableRoots?: readonly string[] } } | undefined
    if (!sandbox) return undefined
    const policy = sandbox.resolve({ session }), approval = this.ctx.get('approval')
    return { sandbox: policy.mode, approval: approval?.overrideOf(session) ?? approval?.config.policy ?? 'ask', writableRoots: policy.additionalWritableRoots }
  }
  private createSession(agent: Agent, id: string, cwd: string, start: SessionStart): CodexSession {
    const owner = start.hostSession
    const isCurrent = () => start.isCurrent() && agent.model.current()?.provider === PROVIDER
    const assertCurrent = () => { if (!isCurrent()) throw new Error('Codex 会话或连接已切换，拒绝旧操作。') }
    assertCurrent()
    const ctxGoal = () => isCurrent() ? this.ctx.get('goals')?.get(agent) : undefined
    const projection = this.nativeStateHandle
    if (!projection) throw new Error('Codex 会话状态尚未就绪。')
    const ledger = this.operations, sessions = this.ctx.get('sessions')
    if (!ledger || !sessions || !this.snapshots || this.discoveryStopped) throw new Error('操作账本不可用，未启动原生会话。')
    const state = this.displayState(owner)
    if (this.invalidViews.has(owner)) throw new Error('原生状态存储不可用，未启动会话。')
    const operations = new SessionOperations({
      fileRequestText: ref => { assertCurrent(); return this.ctx.llm.fileRequestText(ref) },
      session: owner, cwd, store: async () => ledger,
      isCurrent: () => isCurrent() && sessions.get(owner.id) === owner && !this.discoveryStopped,
      openTurnStartSeq: () => this.ctx.agents.turnBoundaryOf(owner).openTurnStartSeq,
      flush: async () => isCurrent() && sessions.get(owner.id) === owner && await sessions.flush(owner),
      legacy: () => projection.stateOf(owner),
    })
    // View snapshots alone must not confer ownership. A real operation binding
    // must independently corroborate the thread before using stored settings.
    if (state.threadId && this.snapshots.get(this.owner(owner))) {
      const record = ledger.scope({ sessionId: id, createdAt: owner.header.createdAt, provider: 'codex' }, cwd).inspect({ requireExisting: true })
      if (record.binding?.threadId !== state.threadId) throw new Error('原生快照与操作账本归属冲突，已拒绝启动。')
    }
    // Legacy tool keys and live child handles are not transferable between connections.
    state.tools = Object.fromEntries(Object.entries(state.tools).filter(([key, row]) =>
      /^tavlo_[a-f0-9]{64}$/.test(key) || key === JSON.stringify([row.threadId, row.turnId, row.itemId])))
    const hostTitle = this.ctx.get('sessionTitle')?.get(agent.session)
    if (hostTitle) state.name = { ...state.name, title: hostTitle.title, pinned: hostTitle.source.kind === 'user' }
    return new CodexSession({
      dshSessionId: id, cwd, provider: PROVIDER, clientName: this.config.clientName,
      isCurrent, operations,
      fastMode: this.config.fastMode,
      sentMessageIds: start.sentMessageIds, inheritedReplay: start.inheritedReplay, after: start.after,
      cancelGraceMs: this.config.cancelGraceMs,
      nativeState: state,
      hostGoal: {
        current: () => ctxGoal(),
        settle: (ref, phase, reason) => {
          const service = this.ctx.get('goals'), current = ctxGoal()
          if (!service || !current || current.id !== ref.id || current.revision !== ref.revision || current.phase !== 'active') return
          if (phase === 'complete') service.complete(agent, current)
          else if (phase === 'paused') service.pause(agent, current)
          else service.block(agent, current, reason ?? { code: 'codex-blocked', message: 'Codex 目标受阻。' })
        },
      },
      publishNativeState: state => { if (isCurrent()) this.publish(owner, state) },
      onNativeName: title => {
        if (!isCurrent()) return
        const current = this.ctx.get('sessionTitle')?.get(agent.session)
        if (current?.source.kind === 'user' || current?.title === title) return
        const normalized = normalizeSessionTitle(title, 1024)
        if (normalized) agent.session.append('session/title', { title: normalized, messageSeqs: [], source: { kind: 'provider', provider: SessionTitleProviderId('tavlo-codex/native') } })
      },
      policy: () => { assertCurrent(); return nativePolicy(this.ctx.get('permissionPresets') as PermissionPresets | undefined, owner, cwd, this.effectivePermissions(owner)) },
      startServer: handlers => {
        assertCurrent()
        if (!this.executable) throw new Error('未找到本机 Codex。请运行 npm install -g @openai/codex，再用 codex login 登录。')
        const environment = { ...(this.config.inheritCredentials ? process.env : scrubbedParentEnv()), ...this.config.env }
        return new AppServerClient(
          this.ctx.subprocess.spawn(codexSpawnSpec(this.executable, cwd, environment, this.config.disposeGraceMs)),
          handlers, this.config.requestTimeoutMs, line => this.ctx.logger.debug(`codex: ${line}`),
        )
      },
      readImage: async (ref, signal) => {
        assertCurrent()
        const attachments = this.ctx.get('attachments')
        if (attachments === undefined) throw new Error('attachment service is not available')
        return (await attachments.readImage(ref as Parameters<typeof attachments.readImage>[0], signal)).data
      },
      imageStore: () => {
        assertCurrent()
        const attachments = this.ctx.get('attachments')
        return attachments ? { maxBytes: attachments.imageLimits.maxImageBytes, save: input => { assertCurrent(); return attachments.saveImage(input) } } : undefined
      },
      askQuestion: (questions, signal) => { assertCurrent(); return this.ctx.get('userQuestions')?.ask({ questions, agent, signal }) ?? Promise.resolve(undefined) },
      onModels: models => { if (isCurrent()) this.catalog.update(models) },
      onDefaultModel: model => { if (isCurrent()) this.catalog.setDefault(model) },
      onContextWindow: (model, capacity) => {
        if (!isCurrent()) return
        this.catalog.updateContextWindow(model, capacity)
        if (this.ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null) publishContextWindow(agent.session, PROVIDER, model, capacity)
      },
      warn: message => this.ctx.logger.warn(`codex: ${message}`),
    })
  }
}
