/** One live CodexSession generation. Only the plugin owns/closes the shared writer. */
import { isDeepStrictEqual } from 'node:util'
import { createUserMessage, freezeMessage, MessageId, type RequestMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { RpcError, type AppServer } from './app-server.ts'
import { PROVIDER } from './constants.ts'
import { untilAborted } from './async-queue.ts'
import type { InputContentProjection } from './content-evidence.ts'
import type { ClaimOptions, Operation, OperationScope, OperationSnapshot, OperationStore } from './operation-store.ts'
import { record, text } from './protocol.ts'
import { hasSteerMessage, readSessionEvidence, verifiedInputs, type SessionEvidence } from './session-evidence.ts'

interface LegacyState {
  threadId?: string
  dshSessionId?: string
  turnId?: string
  sentInputIds?: readonly string[]
  untrusted?: boolean
  steering?: { id?: string; status: string; turnId: string; text: string }
}
export interface SessionOperationsDeps {
  fileRequestText?: InputContentProjection['fileRequestText']
  session: Session
  cwd: string
  store(): Promise<OperationStore>
  isCurrent(): boolean
  openTurnStartSeq(): number | null
  flush(): Promise<boolean>
  legacy?(): LegacyState | undefined
}
export interface ConnectionPlan {
  readonly method: 'thread/start' | 'thread/fork' | 'thread/resume'
  readonly threadId?: string
  readonly lastTurnId?: string
  readonly turnId?: string
  readonly retryOf?: string
}
type Request = AppServer['request']
export interface SteerOptions {
  text: string
  expectedTurnId: string
  commandId?: string
  signal: AbortSignal
  /** Checks the exact native connection and active turn, not just the session. */
  current(): boolean
  request: Request
  retryOf?: string
}

const stale = 'Codex 会话、连接或原轮已变化，拒绝旧操作。'
const conflict = 'Codex 历史与线程归属冲突，请先核查原会话。'
const uncertain = (id: string) => `Codex 操作 ${id} 结果未知，请先核查原操作，不要重发。`
const duplicate = (op: Operation) => `Codex 操作 ${op.operationId} 已有凭证（${op.phase}），请核查原操作，未重复提交。`
function check(condition: unknown, message = conflict): asserts condition {
  if (!condition) throw new Error(message)
}
function blocked(snapshot: OperationSnapshot, except?: string) {
  return snapshot.operations.find(op => op.operationId !== except && (op.phase === 'unknown' || op.phase === 'dispatching'))
}
function checkSettled(snapshot: OperationSnapshot) {
  const pending = blocked(snapshot)
  if (pending) throw new Error(uncertain(pending.operationId))
}
const startsTurn = (op: Operation) => op.kind === 'start' || op.kind === 'continuation'

// A visible prefix proves neither delivery nor completion. An accepted start is
// the only receipt with the original host message ids *and* their log positions.
function checkInterruptions(proof: SessionEvidence, snapshot: OperationSnapshot, connected?: string) {
  const { binding, operations } = snapshot
  checkSettled(snapshot)
  check(binding && (!connected || connected === binding.threadId) && (!proof.own || proof.own.threadId === binding.threadId) &&
    binding.threadId !== proof.fork?.threadId && isDeepStrictEqual(binding.fork, proof.fork))
  const accepted = operations.filter(op => startsTurn(op) && op.phase === 'accepted')
  check(new Set(accepted.map(op => op.turnId)).size === accepted.length)
  let next = 0
  for (const interrupted of proof.interruptions) {
    const index = accepted.findIndex((op, i) => i >= next && op.kind === 'start' && op.inputs[0]?.id === interrupted.inputs[0]?.id)
    const op = accepted[index]
    if (interrupted.previousTurnId) check(accepted.some((prior, i) => i < index && prior.turnId === interrupted.previousTurnId))
    check(op?.turnId && op.threadId === binding.threadId && isDeepStrictEqual(op.inputs, interrupted.inputs) &&
      (!interrupted.threadId || interrupted.threadId === binding.threadId) && (!interrupted.turnId || interrupted.turnId === op.turnId),
    'Codex 中断历史与已签收的输入、线程或轮次不符，请先核查原操作。')
    next = index + 1
    // Do not let an unrelated or input-less receipt silently replace this turn.
    const later = accepted[next]
    check(!later || later.kind === 'start' && later.inputs.every(input => input.seq !== null && input.seq > interrupted.seq))
  }
}

// Only the matching turn/steer response can produce this classification.
class RejectedSteer extends RpcError {}

export class SessionOperations {
  private readonly session: Session
  private readonly current: () => boolean
  private opening?: Promise<OperationScope>
  private opened?: OperationScope
  private connected?: string
  private connecting = false
  // Only this generation can dispatch its fresh admissions. Keep no message bodies.
  // A null boundary is a verified idle goal command; undefined means no permit.
  private readonly origins = new Map<string, number | null>()
  private readonly excluded = new Set<string>()

  constructor(private readonly deps: SessionOperationsDeps) {
    const { session, cwd } = deps
    this.session = session
    const { header, id, inheritedEventCount } = session, { createdAt } = header
    this.current = () => deps.isCurrent() && session === deps.session && session.header === header &&
      session.id === id && header.id === id && header.createdAt === createdAt && header.cwd === cwd &&
      cwd === deps.cwd && session.inheritedEventCount === inheritedEventCount
  }

  private get scope(): OperationScope {
    check(this.opened, 'Codex 操作账本尚未就绪。')
    return this.opened
  }
  private async open(): Promise<OperationScope> {
    check(this.current(), stale)
    const { id: sessionId, header: { createdAt } } = this.session
    this.opening ??= this.deps.store().then(store => store.scope({ sessionId, createdAt, provider: PROVIDER }, this.deps.cwd))
    this.opened = await this.opening
    check(this.current(), stale)
    return this.opened
  }
  async evidence(): Promise<SessionEvidence> {
    const proof = await readSessionEvidence(this.session, this.current, () => this.deps.openTurnStartSeq())
    // A live connection does not call plan() again between host turns.
    if (proof.interruptions.length) {
      const scope = this.opened ?? await this.open()
      proof.assertCurrent()
      checkInterruptions(proof, scope.inspect({ requireExisting: true }), this.connected)
    }
    return proof
  }
  private async flushed(signal?: AbortSignal): Promise<boolean> {
    // A host listener may reject with arbitrary private data. Do not forward it.
    signal?.throwIfAborted()
    const deadline = AbortSignal.timeout(10_000)
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
    try { return await untilAborted(this.deps.flush(), stop) === true && !stop.aborted } catch { return false }
  }
  inspect(): OperationSnapshot {
    check(this.current(), stale)
    return this.scope.inspect()
  }
  /** The diagnostic path deliberately works even when plan() would refuse a connection. */
  async snapshot(): Promise<OperationSnapshot> {
    await this.open()
    return this.inspect()
  }

  private async resolve(retryOf?: string): Promise<{ plan: ConnectionPlan; proof: SessionEvidence }> {
    const scope = await this.open()
    const proof = await this.evidence()
    proof.assertCurrent()
    const { own, fork, requireExisting } = proof
    let saved = this.deps.legacy?.()
    check(!saved?.untrusted)
    // The projection may still be showing the inherited prefix, never a child binding.
    if (fork && saved?.dshSessionId === proof.parentSessionId && saved?.threadId === fork.threadId) saved = undefined
    if (saved && (saved.threadId !== undefined || saved.dshSessionId !== undefined || saved.turnId !== undefined ||
      saved.sentInputIds?.length || saved.steering)) {
      check(saved.threadId?.trim() && saved.dshSessionId === this.session.id && (!own || saved.threadId === own.threadId))
    }
    check(saved?.steering?.status !== 'unknown' && saved?.steering?.status !== 'submitting', '旧插话结果未知，请先核查原线程。')
    const known = own?.threadId ?? saved?.threadId
    check(!known || known !== fork?.threadId)
    let snapshot = scope.inspect({ requireExisting })
    checkSettled(snapshot)
    if (!snapshot.binding && known) {
      check(!requireExisting && !snapshot.rev && (!fork || own))
      await scope.bindExisting({ threadId: known })
      proof.assertCurrent()
      snapshot = scope.inspect({ requireExisting: true })
      checkSettled(snapshot)
    }
    const { binding, operations } = snapshot
    if (binding) {
      check(!retryOf && (!known || known === binding.threadId) && binding.threadId !== fork?.threadId)
      check(isDeepStrictEqual(binding.fork, fork) || !binding.fork && fork && own && !operations.some(o => o.kind === 'thread/start'))
      const accepted = operations.filter(op => startsTurn(op) && op.phase === 'accepted')
      if (proof.interruptions.length && saved?.turnId) check(accepted.some(op => op.turnId === saved.turnId))
      if (requireExisting && own?.turnId) check(accepted.some(op => op.turnId === own.turnId))
      const turnId = accepted.at(-1)?.turnId ?? own?.turnId ?? saved?.turnId
      check(turnId === undefined || !!turnId && turnId.trim() === turnId && turnId.length <= 256)
      for (const id of saved?.sentInputIds ?? []) this.excluded.add(id)
      return { proof, plan: { method: 'thread/resume', threadId: binding.threadId, ...(turnId && { turnId }) } }
    }
    check(!requireExisting && !known && !saved?.turnId && !saved?.sentInputIds?.length && !saved?.steering)
    const prior = operations.at(-1)
    if (prior && (!retryOf || retryOf !== prior.operationId || !['cancelled', 'notSent'].includes(prior.phase))) throw new Error(duplicate(prior))
    check(!retryOf || prior)
    const plan: ConnectionPlan = fork
      ? { method: 'thread/fork', threadId: fork.threadId, lastTurnId: fork.lastTurnId, ...(retryOf && { retryOf }) }
      : { method: 'thread/start', ...(retryOf && { retryOf }) }
    return { proof, plan }
  }
  async plan(options: { retryOf?: string } = {}): Promise<ConnectionPlan> {
    return (await this.resolve(options.retryOf)).plan
  }

  /** Revalidate after process startup. No reservation is consumed by a failed spawn. */
  async connect(candidate: ConnectionPlan, request: Request, params: Record<string, unknown>, signal?: AbortSignal) {
    check(!this.connected && !this.connecting, 'Codex 线程已绑定或正在连接。')
    this.connecting = true
    try {
      signal?.throwIfAborted()
      const { plan, proof } = await this.resolve(candidate.retryOf)
      proof.assertCurrent()
      check(isDeepStrictEqual(candidate, plan), stale)
      const { method, threadId, lastTurnId, turnId, retryOf } = plan
      check((params.cwd === undefined || params.cwd === this.deps.cwd) && (params.threadId === undefined || params.threadId === threadId) &&
        (params.lastTurnId === undefined || params.lastTurnId === lastTurnId) && params.path == null && params.history == null && !params.deferGoalContinuation)
      const args = { ...params, cwd: this.deps.cwd, ...(threadId && { threadId, excludeTurns: true }), ...(lastTurnId && { lastTurnId }) }
      signal?.throwIfAborted()
      const connect = async (id?: string) => {
        const response = record(await request(method, args))
        const thread = record(response.thread)
        const native = text(thread.id)
        check(this.current(), stale)
        check(native && native.trim() === native && thread.parentThreadId == null &&
          (response.cwd == null || response.cwd === this.deps.cwd) && (thread.cwd == null || thread.cwd === this.deps.cwd), 'Codex 恢复或创建回执不符。')
        if (method === 'thread/resume') {
          check(native === threadId && (thread.forkedFromId == null || thread.forkedFromId === proof.fork?.threadId), '恢复回执指向另一个原生线程。')
        } else if (method === 'thread/fork') {
          check(native !== threadId && thread.forkedFromId === threadId)
          signal?.throwIfAborted()
          const tail = record(await request('thread/turns/list', { threadId: native, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 }))
          const last = record(Array.isArray(tail.data) && tail.data.length === 1 ? tail.data[0] : undefined)
          check(this.current() && last.id === lastTurnId && last.status === 'completed')
          signal?.throwIfAborted()
          const goal = record(await request('thread/goal/get', { threadId: native }))
          check(this.current() && goal.goal === null)
        } else check(thread.forkedFromId == null)
        if (id) await this.scope.ack(id, { threadId: native, ...(method === 'thread/fork' && { forkedFromId: threadId }) })
        return { response, threadId: native, turnId }
      }
      let result
      if (method === 'thread/resume') result = await connect()
      else {
        const admission = await this.scope.admit(proof.fork ? { kind: 'thread/fork', fork: proof.fork, retryOf } : { kind: 'thread/start', retryOf })
        check(admission.fresh, duplicate(admission.operation))
        result = await this.dispatch(admission.operation.operationId, signal, () => { proof.assertCurrent(); return true }, connect)
      }
      // A valid startup receipt must survive cancellation or failures in later initialization.
      signal?.throwIfAborted()
      check(this.current(), stale)
      checkSettled(this.inspect())
      this.connected = result.threadId
      return result
    } finally { this.connecting = false }
  }

  private thread(): string {
    const snapshot = this.inspect()
    check(this.connected && snapshot.binding?.threadId === this.connected, stale)
    checkSettled(snapshot)
    return this.connected
  }
  private remember(result: { fresh: boolean; operation: Operation }, boundary: number | null): Operation {
    check(result.fresh, duplicate(result.operation))
    check(boundary !== null || result.operation.kind === 'goal' || result.operation.kind === 'planExecute', stale)
    this.origins.set(result.operation.operationId, boundary)
    return result.operation
  }
  async admitInput(messages: readonly RequestMessage[], ids: readonly string[], options: { queued?: boolean; retryOf?: string; signal?: AbortSignal; textOnlyImages?: boolean } = {}): Promise<Operation> {
    const proof = await this.evidence()
    const inputs = verifiedInputs(proof, messages, ids, { fileRequestText: this.deps.fileRequestText, textOnlyImages: options.textOnlyImages })
    check(!inputs.some(input => this.excluded.has(input.id)), '旧记录已包含该输入，请先核查原操作。')
    check(await this.flushed(options.signal), '无法确认宿主输入已记账，未提交。')
    options.signal?.throwIfAborted()
    proof.assertCurrent()
    const threadId = this.thread()
    const result = await this.scope.admit({ kind: 'start', threadId, inputs, queued: options.queued, retryOf: options.retryOf })
    return this.remember(result, proof.openTurnStartSeq)
  }
  async admitAction(kind: 'goal' | 'childSteer' | 'planExecute', key: string, retryOf?: string): Promise<Operation> {
    const proof = await this.evidence()
    proof.assertCurrent()
    check(kind === 'goal' || kind === 'planExecute' && proof.openTurnStartSeq === null || kind === 'childSteer' && proof.openTurnStartSeq !== null, stale)
    const op = this.remember(await this.scope.admit({ kind, key, threadId: this.thread(), retryOf }), proof.openTurnStartSeq)
    if (!this.current() || this.deps.openTurnStartSeq() !== proof.openTurnStartSeq) {
      await this.notSent(op.operationId)
      throw new Error(stale)
    }
    return op
  }
  async admitContinuation(operationId: string, turnId: string, status: 'interrupted'): Promise<Operation> {
    const threadId = this.thread(), previous = this.scope.lookup(operationId)
    const boundary = this.origins.get(operationId)
    check(previous && startsTurn(previous) && previous.phase === 'accepted' && previous.turnId === turnId &&
      previous.interruptIssued && status === 'interrupted' && boundary !== undefined && boundary === this.deps.openTurnStartSeq(), stale)
    const key = JSON.stringify([operationId, turnId, status])
    return this.remember(await this.scope.admit({ kind: 'continuation', threadId, key }), boundary)
  }
  /** Capture the exact host boundary before a mode change. A followup may itself open a new turn. */
  async planPermit(turnId: string, body: string, signal: AbortSignal) {
    const proof = await this.evidence()
    check(proof.openTurnStartSeq === null && proof.own?.turnId === turnId && proof.own.threadId === this.thread(), stale)
    const last = this.inspect().operations.findLast(op => startsTurn(op) && op.phase === 'accepted')
    check(last?.turnId === turnId && !last.cancelRequested, stale)
    const { operationId } = await this.admitAction('planExecute', JSON.stringify([turnId, body]))
    return {
      withdraw: () => this.notSent(operationId),
      submit: async (valid: () => boolean, followup: () => void) => {
        // Duplicate commands add log events, but only a new host turn invalidates the plan.
        const latest = await this.evidence()
        await this.dispatch(operationId, signal, () => {
          latest.assertCurrent()
          return latest.openTurnStartSeq === null && latest.latestStart === proof.latestStart && isDeepStrictEqual(latest.own, proof.own) && valid()
        }, async id => { followup(); await this.ack(id) })
      },
    }
  }
  async childSteer(child: string, turnId: string, body: string, signal: AbortSignal, valid: () => boolean, request: Request) {
    const { operationId } = await this.admitAction('childSteer', JSON.stringify([child, turnId, body]))
    await this.dispatch(operationId, signal, () => this.deps.openTurnStartSeq() === this.origins.get(operationId) && valid(), async id => {
      let response
      try {
        response = await request('turn/steer', { threadId: child, expectedTurnId: turnId, clientUserMessageId: id,
          input: [{ type: 'text', text: body, text_elements: [] }] })
      } catch (error) {
        if (error instanceof RpcError && error.code === -32600 && error.message.includes('direct app-server input is not allowed for multi-agent v2 sub-agents')) {
          throw new RejectedSteer(error.code, 'direct app-server input is not allowed for multi-agent v2 sub-agents')
        }
        throw error
      }
      check(record(response).turnId === turnId)
      await this.ack(id)
    })
  }
  private canDispatch(id: string, current?: () => boolean): boolean {
    try { return this.current() && (current?.() ?? true) && !blocked(this.scope.inspect(), id) }
    catch { return false }
  }
  async claim(id: string, options: ClaimOptions = {}): Promise<boolean> {
    const boundary = this.origins.get(id)
    if (boundary === undefined || !this.connected) return false
    const current = () => this.canDispatch(id, () => this.deps.openTurnStartSeq() === boundary && (options.current?.() ?? true))
    return this.scope.claim(id, { ...options, current })
  }
  /** Do not return a permit across another await: a cancellation could run in that gap. */
  private async dispatch<T>(id: string, signal: AbortSignal | undefined, validate: () => boolean, send: (id: string) => Promise<T>): Promise<T> {
    const current = () => this.canDispatch(id, validate)
    const claimed = await this.scope.claim(id, { signal, current })
    if (!claimed || !current() || signal?.aborted) {
      const op = this.scope.lookup(id)
      if (op?.phase === 'prepared' || op?.phase === 'dispatching') await this.scope.notSent(id)
      throw new Error(`Codex 操作 ${id} 未派发，请先核查原操作。`)
    }
    let cancelling: Promise<void> | undefined
    const cancel = () => { cancelling = this.scope.cancel(id); void cancelling.catch(() => {}) }
    signal?.addEventListener('abort', cancel, { once: true })
    try { return await send(id) }
    catch (error) {
      if (error instanceof RejectedSteer) {
        try { await this.scope.notSent(id) } catch { throw new Error(uncertain(id)) }
        throw error
      }
      await this.failUnknown(id)
      throw new Error(uncertain(id))
    } finally {
      signal?.removeEventListener('abort', cancel)
      await cancelling
    }
  }
  async ack(id: string, turnId?: string): Promise<void> {
    check(this.connected && this.origins.has(id), stale)
    if (!this.current() || this.scope.lookup(id)?.kind === 'goal' && this.deps.openTurnStartSeq() !== this.origins.get(id)) {
      await this.failUnknown(id)
      throw new Error(uncertain(id))
    }
    await this.scope.ack(id, { threadId: this.connected, turnId })
  }
  private async failUnknown(id: string) {
    // A failed confirmation write may seal the domain. Its earlier dispatching
    // receipt is still a replay barrier; never attempt a new admission here.
    try { await this.scope.unknown(id) } catch { /* keep the original operation id */ }
  }
  async unknown(id: string): Promise<void> {
    check(this.origins.has(id), stale)
    await this.scope.unknown(id)
  }
  async notSent(id: string): Promise<void> {
    check(this.origins.has(id), stale)
    if (this.scope.lookup(id)?.phase !== 'notSent') await this.scope.notSent(id)
  }
  async cancel(id: string): Promise<void> {
    check(this.current(), stale)
    await this.scope.cancel(id)
  }
  async claimInterrupt(id: string, activeTurnId: string): Promise<boolean> {
    return this.current() && this.origins.has(id) && await this.scope.claimInterrupt(id, activeTurnId) && this.current()
  }

  async steer(options: SteerOptions): Promise<{ operation: Operation; duplicate: boolean }> {
    const { expectedTurnId, text: body, commandId, signal, current, request, retryOf } = options
    signal.throwIfAborted()
    const proof = await this.evidence()
    proof.assertCurrent()
    const boundary = proof.openTurnStartSeq
    check(boundary !== null && current(), stale)
    const threadId = this.thread()
    const previous = this.deps.legacy?.()?.steering
    if (previous?.turnId === expectedTurnId && previous.text === body) {
      check(this.inspect().operations.some(o => o.kind === 'steer' && o.expectedTurnId === expectedTurnId &&
        o.inputs[0]?.id === previous.id), '旧记录已有相同插话，未重复提交。')
    }
    const content = [{ type: 'text' as const, text: body }], source = { kind: 'user' as const }
    const { fresh, operation } = await this.scope.admit({ kind: 'steer', threadId, expectedTurnId, text: body, commandId, retryOf,
      createMessageId: () => createUserMessage({ content, source }).id })
    const id = operation.operationId
    if (!fresh) check(operation.phase === 'accepted', duplicate(operation))
    else {
      this.origins.set(id, boundary)
      await this.dispatch(id, signal, () => current() && this.deps.openTurnStartSeq() === boundary, async () => {
        let result
        try {
          result = record(await request('turn/steer', { threadId, expectedTurnId, clientUserMessageId: operation.clientUserMessageId,
            input: [{ type: 'text', text: body, text_elements: [] }] }))
        } catch (error) {
          if (error instanceof RpcError && error.code === -32602) {
            throw new RejectedSteer(error.code, `Codex 插话 ${id} 参数被明确拒绝，未接收。`)
          }
          throw error
        }
        check(this.current() && result.turnId === expectedTurnId)
        await this.ack(id, expectedTurnId)
      })
    }
    const message = freezeMessage<UserMessage>({ id: MessageId(operation.inputs[0]!.id), role: 'user', source, content })
    // An acknowledged cancellation race cannot authorize a new host append.
    // Keep the original pending journal receipt for reconciliation.
    if (signal.aborted) return { operation: this.scope.lookup(id)!, duplicate: !fresh }
    try {
      await this.journal(id, message, body, current, signal)
    } catch {
      throw new Error(`Codex 插话 ${id} 已签收，宿主记账未确认，请核查原操作，不要重发。`)
    }
    return { operation: this.scope.lookup(id)!, duplicate: !fresh }
  }

  private async journal(id: string, message: UserMessage, body: string, current: () => boolean, signal: AbortSignal) {
    const proof = await this.evidence()
    const op = this.scope.lookup(id)
    check(op?.phase === 'accepted' && op.kind === 'steer' && current())
    const exists = hasSteerMessage(proof, message.id, body)
    if (op.journalStatus === 'done') return check(exists)
    if (!exists) {
      const boundary = proof.openTurnStartSeq
      const origin = this.origins.get(id)
      // On a cold open the digest proves content, not host-turn membership.
      // Require the matching native start and its original committed messages.
      check(boundary !== null && (origin !== undefined ? origin === boundary : this.inspect().operations.some(start =>
        start.kind === 'start' && start.phase === 'accepted' && start.turnId === op.turnId &&
        start.inputs.every(input => input.seq !== null && input.seq > boundary && proof.currentTurnMessageIds.has(input.id)))))
      proof.assertCurrent()
      this.session.append('user/message', message, { surfaceOp: 'append' })
    }
    check(await this.flushed(signal) && this.current() && !signal.aborted)
    await this.scope.journal(id)
  }
}
