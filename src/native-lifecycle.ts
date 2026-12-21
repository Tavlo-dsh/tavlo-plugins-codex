/** Read-only reconciliation: never resume a child merely to observe it. */
import { setTimeout as delay } from 'node:timers/promises'
import type { NativeAgent, NativeState } from './native-state.ts'
import { record, text } from './protocol.ts'
import { ownsAgent, runningAgent, type NativeAgents } from './native-agents.ts'
import { untilAborted } from './async-queue.ts'

export class UnconfirmedChildren extends Error {
  constructor(readonly threadIds: readonly string[]) {
    super(`子代理停止未确认：${threadIds.join('、')}`)
    this.name = 'UnconfirmedChildren'
  }
}

export interface LifecycleDeps {
  state(): NativeState
  agents: NativeAgents
  request(method: string, params: Record<string, unknown>): Promise<unknown>
  signal: AbortSignal
}

export class NativeLifecycle {
  private chain: Promise<void> = Promise.resolve()
  constructor(private readonly deps: LifecycleDeps) {}

  refresh(): Promise<void> {
    return this.enqueue(this.deps.signal).then(() => undefined)
  }

  private enqueue(signal: AbortSignal): Promise<Set<NativeAgent>> {
    const root = this.deps.state().threadId
    const next = this.chain.then(() => this.scan(root, signal))
    this.chain = next.then(() => undefined, () => undefined)
    return untilAborted(next, signal)
  }

  private async scan(root: string | undefined, signal: AbortSignal): Promise<Set<NativeAgent>> {
    const { agents, request, state } = this.deps
    const checked = new Set<NativeAgent>()
    const check = () => {
      signal.throwIfAborted()
      if (state().threadId !== root) throw new Error('Codex root identity changed')
    }
    check()
    if (!root) return checked
    // A parent can finish before its spawn event reaches this client. Discover
    // persisted descendants too, including nested children, before declaring idle.
    const candidates: Record<string, unknown>[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = record(await request('thread/list', { ancestorThreadId: root, sourceKinds: ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'], limit: 100, ...(cursor ? { cursor } : {}) }))
      check()
      if (!Array.isArray(page.data)) throw new Error('Codex did not return a descendant thread list')
      if (candidates.length + page.data.length > 256) throw new Error('Codex descendant limit exceeded')
      candidates.push(...page.data.map(record))
      if (page.nextCursor != null && !text(page.nextCursor)) throw new Error('Codex descendant cursor invalid')
      cursor = text(page.nextCursor) || undefined
      if (cursor && cursors.has(cursor)) throw new Error('Codex descendant cursor repeated')
      if (cursor) cursors.add(cursor)
      if (cursors.size >= 256) throw new Error('Codex descendant page limit exceeded')
    } while (cursor)
    // Verify parents first. Neither the list nor a stored child entry alone grants control.
    const parents = new Map<string, string>()
    for (const [id, agent] of Object.entries(state().agents)) {
      if (ownsAgent(state(), id)) parents.set(id, agent.parentThreadId)
      else if (runningAgent(agent)) throw new Error('Codex child identity invalid')
    }
    for (const thread of candidates) {
      const id = text(thread.id), parent = text(thread.parentThreadId)
      if (!id || !parent || id === root || id === parent || (parents.has(id) && parents.get(id) !== parent)) throw new Error('Codex child identity changed')
      parents.set(id, parent)
    }
    const verified = new Set([root])
    for (;;) {
      const size = verified.size
      for (const [id, parent] of parents) {
        if (!verified.has(parent) || verified.has(id)) continue
        check()
        const previous = Object.hasOwn(state().agents, id) ? state().agents[id] : undefined
        const metadata = record(record(await request('thread/read', { threadId: id, includeTurns: false })).thread)
        check()
        if (metadata.id !== id || metadata.parentThreadId !== parent) throw new Error('Codex child identity changed')
        const observed = Object.hasOwn(state().agents, id) ? state().agents[id] : undefined
        if (!observed) agents.notification({ method: 'thread/started', params: { thread: metadata } })
        const agent = state().agents[id]
        if (!agent || !ownsAgent(state(), id) || agent.parentThreadId !== parent) throw new Error('Codex child identity or limit invalid')
        verified.add(id)
        if (previous !== observed) continue
        const response = record(await request('thread/turns/list', { threadId: id, limit: 3, sortDirection: 'desc', itemsView: 'full' }))
        check()
        if (!Array.isArray(response.data)) throw new Error('Codex did not return child turns')
        // A live event arriving during either read supersedes the snapshot.
        if (state().agents[id] !== agent) continue
        agents.snapshot(metadata, response.data)
        const current = state().agents[id]
        if (current && ownsAgent(state(), id) && current.parentThreadId === parent) checked.add(current)
      }
      if (verified.size === size) return checked
    }
  }

  /** An interrupt acknowledgement is not proof that the child has stopped. */
  async stop(signal: AbortSignal): Promise<void> {
    signal = AbortSignal.any([signal, this.deps.signal])
    const root = this.deps.state().threadId
    for (;;) {
      signal.throwIfAborted()
      const checked = await this.enqueue(signal)
      signal.throwIfAborted()
      if (this.deps.state().threadId !== root) throw new Error('Codex root identity changed')
      const known = Object.values(this.deps.state().agents).filter(agent => ownsAgent(this.deps.state(), agent.threadId))
      if (!known.some(runningAgent)) {
        const unknown = known.filter(agent => ['notLoaded', 'connectionLost', 'systemError', 'notFound'].includes(agent.status))
        if (unknown.length) throw new UnconfirmedChildren(unknown.map(agent => agent.threadId))
        return
      }
      for (const agent of known) {
        signal.throwIfAborted()
        if (!checked.has(agent) || !agent.activeTurnId || agent.interruptRequested || !runningAgent(agent)) continue
        const state = this.deps.state()
        if (state.threadId !== root || !ownsAgent(state, agent.threadId)) throw new Error('Codex child identity changed')
        if (state.agents[agent.threadId] !== agent) continue
        // Claim before sending. A delayed reply must not mutate the next child turn.
        this.deps.agents.interruptRequested(agent.threadId)
        await untilAborted(this.deps.request('turn/interrupt', { threadId: agent.threadId, turnId: agent.activeTurnId }), signal)
      }
      await delay(50, undefined, { signal })
    }
  }
}
