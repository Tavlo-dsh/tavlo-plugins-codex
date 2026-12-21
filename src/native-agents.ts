import type { NativeAgent, NativeState } from './native-state.ts'
import type { NativeItem, RpcNotification } from './protocol.ts'
import { record, text } from './protocol.ts'

const terminal = new Set(['completed', 'failed', 'errored', 'shutdown', 'notFound', 'interrupted', 'systemError'])
export const runningAgent = (agent: NativeAgent): boolean => !terminal.has(agent.status) && !['idle', 'notLoaded', 'connectionLost'].includes(agent.status)
const turnEnds = new Set(['completed', 'failed', 'interrupted'])
const threadStates = new Set(['notLoaded', 'idle', 'systemError', 'active'])
const collabStates = new Set(['pendingInit', 'running', 'interrupted', 'completed', 'errored', 'shutdown', 'notFound'])

/** Only parentThreadId describes subagent ownership; fork/attachment/session ids do not. */
export function ownsAgent(state: NativeState, id: string): boolean {
  const root = state.threadId, seen = new Set<string>()
  if (!root || root === id) return false
  while (id !== root) {
    if (!id || seen.has(id) || seen.size >= 256 || !Object.hasOwn(state.agents, id)) return false
    const entry = state.agents[id]
    if (!entry || entry.threadId !== id || !entry.parentThreadId) return false
    seen.add(id)
    id = entry.parentThreadId
  }
  return true
}

function mayShowText(item: Record<string, unknown>): boolean {
  if ((item.isSecret !== undefined && item.isSecret !== false) || item.synthetic === true || item.delivery != null
    || (item.questions != null && (!Array.isArray(item.questions) || item.questions.length > 0))) return false
  const moderation = record(item.moderation), display = record(moderation.display)
  if (moderation.display != null) return display.mode === 'show' && display.version === 1
  return item.moderation == null || moderation.moderated === false
}

/** Recovery only: an async question or a hidden answer is not a child report. */
export function visibleAgentMessage(item: Record<string, unknown>): string {
  return item.type === 'agentMessage' && mayShowText(item) ? text(item.text) : ''
}

function remember(set: Set<string>, key: string): void {
  set.add(key)
  if (set.size > 2048) set.delete(set.values().next().value!)
}

/** Native Codex owns dispatch; this reducer only keeps observable identities and relationships. */
export class NativeAgents {
  private readonly completedCalls = new Set<string>()
  private readonly closedTurns = new Set<string>()
  private readonly interrupts = new Map<string, string>()
  // A lost connection removes control authority, not the identity to reconcile.
  private readonly unresolved = new Map<string, string>()
  constructor(private readonly state: () => NativeState, private readonly update: (agents: NativeState['agents']) => void) {}
  interruptRequested(id: string): void {
    const agent = this.state().agents[id]
    if (!ownsAgent(this.state(), id) || !agent?.activeTurnId) return
    this.interrupts.set(id, agent.activeTurnId)
    this.patch(id, agent.parentThreadId, { interruptRequested: true })
  }
  snapshot(metadata: Record<string, unknown>, turns: unknown[]): void {
    const id = text(metadata.id), known = this.state().agents[id]
    if (!known || !ownsAgent(this.state(), id) || metadata.parentThreadId !== known.parentThreadId) return
    const runtime = text(record(metadata.status).type), recent = turns.map(record), last = recent[0]
    const turnId = text(last?.id), state = text(last?.status), expected = known.activeTurnId || this.unresolved.get(id)
    // A descending history page may contain interrupted or obsolete prior work. Only
    // its head can identify a live target, and only in a currently active thread.
    const ambiguous = recent.slice(1).some(turn => turn.status === 'inProgress' || turn.id === turnId)
      || (last && (!turnId || (!turnEnds.has(state) && state !== 'inProgress')))
      || (expected && turnId && turnId !== expected
        && !recent.some(turn => turn.id === expected && turnEnds.has(text(turn.status))))
    const active = !ambiguous && runtime === 'active' && state === 'inProgress' && !this.closedTurns.has(JSON.stringify([id, turnId]))
    let status = 'connectionLost'
    if (active) status = 'running'
    else if (!ambiguous && state !== 'inProgress') {
      if (runtime === 'active') status = 'pendingInit'
      else if (runtime === 'idle' || runtime === 'notLoaded') status = state || runtime
    }
    if (!ambiguous) for (const turn of recent) {
      if (text(turn.id) && turnEnds.has(text(turn.status))) remember(this.closedTurns, JSON.stringify([id, turn.id]))
    }
    const messages: string[] = []
    if (!ambiguous && (active || turnEnds.has(state)) && last && (last.itemsView === 'full' || last.itemsView === undefined) && Array.isArray(last.items)) {
      let remaining = 32_000
      for (let i = last.items.length - 1; i >= 0 && remaining > 0; i--) {
        const message = visibleAgentMessage(record(last.items[i])).slice(-remaining)
        if (message) { messages.push(message); remaining -= message.length + 1 }
      }
    }
    this.patch(id, known.parentThreadId, {
      status, activeTurnId: active ? turnId : '', message: messages.reverse().join('\n') || undefined,
      ...(active && known.activeTurnId !== turnId ? { interruptRequested: this.interrupts.get(id) === turnId } : {}),
      ...(text(metadata.model) ? { model: text(metadata.model) } : {}),
      ...(text(metadata.reasoningEffort) ? { reasoningEffort: text(metadata.reasoningEffort) } : {}),
    }, true)
    // Descendant discovery belongs to thread/list + thread/read, not replayed tool payloads.
  }
  private patch(id: string, parent: string, changes: Partial<NativeAgent>, canRestart = false): void {
    const state = this.state()
    if (!id || id === state.threadId || id === parent || !parent || (parent !== state.threadId && !ownsAgent(state, parent))) return
    const previous = Object.hasOwn(state.agents, id) ? state.agents[id] : undefined
    if (previous && (previous.threadId !== id || previous.parentThreadId !== parent)) return
    if (!previous && Object.keys(this.state().agents).length >= 256) return
    const patch = { ...changes }
    if (previous && terminal.has(previous.status) && patch.status && !terminal.has(patch.status) && !canRestart) delete patch.status
    const next = { ...previous, threadId: id, parentThreadId: parent, status: previous?.status ?? 'pendingInit', ...patch }
    if (terminal.has(next.status) || ['idle', 'notLoaded', 'connectionLost'].includes(next.status)) next.activeTurnId = ''
    if (next.activeTurnId || turnEnds.has(next.status) || next.status === 'idle' || next.status === 'errored') this.unresolved.delete(id)
    else if (previous?.activeTurnId) this.unresolved.set(id, previous.activeTurnId)
    if (JSON.stringify(next) === JSON.stringify(previous)) return
    this.update({ ...this.state().agents, [id]: next })
  }
  item(item: NativeItem, sender: string, completed: boolean): void {
    const state = this.state()
    if (!sender || !item.id || (sender !== state.threadId && !ownsAgent(state, sender))) return
    const turnId = sender === state.threadId ? state.turnId : state.agents[sender]?.activeTurnId
    const key = JSON.stringify([sender, turnId, item.type, item.id])
    if (this.completedCalls.has(key)) return
    if (item.type === 'collabAgentToolCall') {
      if (item.senderThreadId !== sender) return
      if (completed) remember(this.completedCalls, key)
      const tool = text(item.tool), visible = mayShowText(item)
      const targets = new Set((Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []).map(text).filter(Boolean))
      const states = record(item.agentsStates)
      for (const id of Object.keys(states)) if (ownsAgent(state, id)) targets.add(id)
      for (const id of targets) {
        const agent = record(states[id]), previous = Object.hasOwn(state.agents, id) ? state.agents[id] : undefined
        if (previous ? previous.parentThreadId !== sender : tool !== 'spawnAgent') continue
        this.patch(id, sender, {
          operation: tool,
          ...(!previous?.activeTurnId && collabStates.has(text(agent.status)) ? { status: text(agent.status) } : {}),
          ...(!previous?.task && tool === 'spawnAgent' && visible && text(item.prompt) ? { task: text(item.prompt).slice(0, 16000) } : {}),
          ...(!previous?.model && text(item.model) ? { model: text(item.model) } : {}),
          ...(!previous?.reasoningEffort && text(item.reasoningEffort) ? { reasoningEffort: text(item.reasoningEffort) } : {}),
          ...(!previous?.activeTurnId && visible && mayShowText(agent) && typeof agent.message === 'string' ? { message: agent.message.slice(0, 32000) } : {}),
        }, ['spawnAgent', 'resumeAgent', 'sendInput', 'followupTask'].includes(tool) && !completed)
      }
    } else if (item.type === 'subAgentActivity') {
      const id = text(item.agentThreadId), kind = text(item.kind)
      if (!['started', 'interacted', 'completed', 'interrupted'].includes(kind)) return
      const ended = kind === 'completed' || kind === 'interrupted'
      if (ended && !completed) return
      if (completed) remember(this.completedCalls, key)
      const previous = Object.hasOwn(state.agents, id) ? state.agents[id] : undefined
      // The first observation can be the final activity of a fast child. Record
      // it for display; it supplies neither an active turn nor control authority.
      if (previous ? previous.parentThreadId !== sender : kind !== 'started' && !ended) return
      this.patch(id, sender, {
        ...(!previous?.activeTurnId ? { status: ended ? kind : 'running' } : {}),
        ...(text(item.model) ? { model: text(item.model) } : {}),
        ...(text(item.reasoningEffort) ? { reasoningEffort: text(item.reasoningEffort) } : {}),
        ...(text(item.agentPath) ? { path: text(item.agentPath) } : {}),
      }, kind === 'started')
    }
  }
  notification({ method, params }: RpcNotification): boolean {
    const state = this.state(), root = state.threadId, id = text(params.threadId), known = ownsAgent(state, id) ? state.agents[id] : undefined
    if (!root) return false
    if (method === 'thread/started') {
      const thread = record(params.thread), parent = text(thread.parentThreadId), target = text(thread.id)
      if (!target || target === root || (parent !== root && !ownsAgent(state, parent))) return false
      if (Object.hasOwn(state.agents, target)) return ownsAgent(state, target) && state.agents[target]?.parentThreadId === parent
      const status = text(record(thread.status).type)
      this.patch(target, parent, {
        status: threadStates.has(status) ? status : 'pendingInit',
        ...(text(thread.model) ? { model: text(thread.model) } : {}),
        ...(text(thread.reasoningEffort) ? { reasoningEffort: text(thread.reasoningEffort) } : {}),
      })
      return true
    }
    if (id !== root && !known) return false
    if (method === 'item/started' || method === 'item/completed') {
      if (!text(params.turnId) || params.turnId !== (known ? known.activeTurnId : state.turnId)) return !!known
      const item = record(params.item)
      if (text(item.id) && text(item.type)) this.item(item as NativeItem, id, method === 'item/completed')
    }
    if (known) {
      if (method === 'turn/started' || method === 'turn/completed') {
        const turn = record(params.turn), turnId = text(turn.id), key = JSON.stringify([id, turnId])
        const expected = known.activeTurnId || this.unresolved.get(id)
        if (!turnId || this.closedTurns.has(key) || (expected && expected !== turnId)) return true
        if (method === 'turn/started') {
          if (known.activeTurnId || (turn.status !== undefined && turn.status !== 'inProgress')) return true
          this.patch(id, known.parentThreadId, { status: 'running', activeTurnId: turnId, interruptRequested: this.interrupts.get(id) === turnId, message: undefined }, true)
        } else if (turnEnds.has(text(turn.status))) {
          remember(this.closedTurns, key)
          this.patch(id, known.parentThreadId, { status: turn.status === 'failed' ? 'errored' : text(turn.status), activeTurnId: '' })
        }
      }
      if (method === 'thread/status/changed') {
        const status = text(record(params.status).type)
        if (threadStates.has(status) && (!known.activeTurnId || status === 'notLoaded' || status === 'systemError')) this.patch(id, known.parentThreadId, { status })
      }
      if (method === 'thread/closed') this.patch(id, known.parentThreadId, { status: 'connectionLost', activeTurnId: '' })
      return true
    }
    return false
  }
  disconnected(): void {
    const agents = Object.fromEntries(Object.entries(this.state().agents).map(([id, agent]) => [id, runningAgent(agent) ? { ...agent, status: 'connectionLost', activeTurnId: '' } : agent]))
    if (JSON.stringify(agents) !== JSON.stringify(this.state().agents)) this.update(agents)
  }
}
