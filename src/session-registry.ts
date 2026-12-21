/**
 * Maps DSH sessions to their live Codex sessions and follows each session log to know
 * where DSH turns begin and end. Holds no framework state, so `index.ts` stays wiring.
 * Turn tracking follows dsh-ccgui.
 * @module tavlo-plugins-codex/session-registry
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { CodexSession, PermissionAsk } from './codex-session.ts'
import { MIRROR_TOOL_NAME, PROVIDER } from './constants.ts'
import type { ToolOutcome } from './events.ts'
import { providerLlmError } from './llm-error.ts'

type HostSession = Agent['session']

/** Exact host owner and the memory a replacement of that owner can inherit. */
export interface SessionStart {
  readonly hostSession: HostSession
  /** True only for the still-registered process generation of this owner. */
  isCurrent(): boolean
  readonly sentMessageIds: ReadonlySet<string>
  readonly inheritedReplay?: CodexSession['checkpoint']
  /** Settles once the previous process has stopped. */
  readonly after: Promise<void>
}

/** DSH facilities the registry uses. */
export interface RegistryDeps {
  getAgent(sessionId: string): Agent | undefined
  ask(agent: Agent, request: PermissionAsk, signal: AbortSignal): Promise<ApprovalOutcome>
  warn(message: string): void
  createSession(agent: Agent, sessionId: string, cwd: string, start: SessionStart): CodexSession
}

/** The fields of a session log event the registry reads. */
export interface ObservedEvent {
  readonly type: string
  readonly data?: unknown
}

const NO_MESSAGES: ReadonlySet<string> = new Set()

interface Owner {
  readonly agent: Agent
  readonly hostSession: HostSession
}

interface Registration extends Owner {
  readonly approvals: AbortController
  codex?: CodexSession
  permissionPending?: boolean
}

function belongsTo<T extends Owner>(owner: T | undefined, agent: Agent, hostSession: HostSession): owner is T {
  return owner?.agent === agent && owner.hostSession === hostSession
}

/** Owns every live Codex session in this process. */
export class SessionRegistry {
  private readonly sessions = new Map<string, Registration>()
  private readonly stopping = new Map<string, Promise<void>>()
  private readonly turnMessages = new Map<string, Owner & { readonly ids: Set<string> }>()
  private closed = false

  constructor(private readonly deps: RegistryDeps) {}

  /** Whether a provider route is this plugin's. */
  isOwnRoute(provider: string): boolean {
    return provider === PROVIDER
  }

  /**
   * Follow live events from the exact host session, never from just an id. This
   * cache does not establish the input boundary of a cold-restored session.
   */
  observeEvent(hostSession: HostSession, event: ObservedEvent): void {
    if (this.closed) return
    const sessionId = hostSession.id
    const agent = this.deps.getAgent(sessionId)
    if (agent === undefined || agent.session !== hostSession) return
    const live = this.sessions.get(sessionId)
    const turn = this.turnMessages.get(sessionId)
    switch (event.type) {
      case 'permission/preset':
      case 'sandbox/mode':
      case 'approval/policy': {
        if (!belongsTo(live, agent, hostSession) || live.codex === undefined || live.permissionPending) return
        const codex = live.codex
        live.permissionPending = true
        // A preset writes multiple knob events synchronously. Read the final
        // values outside append observers, where projection writes are legal.
        queueMicrotask(() => {
          live.permissionPending = false
          if (!this.isCurrent(live)) return
          void codex.refreshPermissions().catch(error => this.deps.warn(`Codex 权限同步失败：${String(error)}`))
        })
        return
      }
      case 'turn/start':
        this.turnMessages.set(sessionId, { agent, hostSession, ids: new Set() })
        return
      case 'user/message': {
        const id = (event.data as { id?: unknown } | undefined)?.id
        if (typeof id === 'string' && belongsTo(turn, agent, hostSession)) turn.ids.add(id)
        return
      }
      case 'turn/end':
        if (belongsTo(turn, agent, hostSession)) this.turnMessages.delete(sessionId)
        // Ending a host turn is not user cancellation. Legacy test doubles may
        // not implement the notification; never fall back to abandonTurn().
        if (belongsTo(live, agent, hostSession)) live.codex?.hostTurnEnded?.()
        return
      default:
    }
  }

  /** Ids of the user messages in a session's open turn; empty outside a turn. */
  currentTurnMessageIds(sessionId: string, expected?: CodexSession): ReadonlySet<string> {
    if (this.closed || (expected !== undefined && this.peek(sessionId) !== expected)) return NO_MESSAGES
    const agent = this.deps.getAgent(sessionId)
    const turn = this.turnMessages.get(sessionId)
    return agent && belongsTo(turn, agent, agent.session) ? turn.ids : NO_MESSAGES
  }

  peek(target: string | Agent | HostSession): CodexSession | undefined {
    return this.currentRegistration(target)?.codex
  }

  /**
   * Find or create the Codex session for a DSH session.
   * @returns a session; a dead one is returned until its failure has been read.
   */
  resolveSession(target: string | Agent): CodexSession {
    if (this.closed) throw providerLlmError('Codex 会话登记已关闭。', 'CODEX_STOPPED')
    const sessionId = typeof target === 'string' ? target : target.id
    const agent = this.deps.getAgent(sessionId)
    if (agent === undefined || (typeof target !== 'string' && target !== agent)) {
      throw providerLlmError(`找不到仍有效的会话 ${sessionId}。`, 'CODEX_START_FAILED')
    }
    const hostSession = agent.session
    if (agent.id !== sessionId || hostSession.id !== sessionId) {
      throw providerLlmError(`会话 ${sessionId} 的归属不一致。`, 'CODEX_START_FAILED')
    }
    const current = this.sessions.get(sessionId)
    const previous = belongsTo(current, agent, hostSession) ? current : undefined
    if (previous !== undefined) {
      if (previous.codex === undefined) throw providerLlmError('Codex 会话正在登记。', 'CODEX_START_FAILED')
      if (!previous.codex.replaceable) return previous.codex
    }
    const sentMessageIds = previous?.codex === undefined ? NO_MESSAGES : new Set(previous.codex.sentMessageIds)
    const inheritedReplay = previous?.codex?.checkpoint
    if (current !== undefined) this.stopSession(sessionId, current)
    const { cwd } = hostSession.header
    if (cwd === undefined) throw providerLlmError('Codex 需要工作目录，但这个会话没有。', 'CODEX_START_FAILED')
    // Revoking the previous generation's approvals can synchronously run callbacks.
    if (this.closed || this.sessions.has(sessionId) || this.deps.getAgent(sessionId) !== agent || agent.session !== hostSession) {
      throw providerLlmError('DSH 会话已被替换，拒绝登记旧连接。', 'CODEX_START_FAILED')
    }
    const registration: Registration = { agent, hostSession, approvals: new AbortController() }
    this.sessions.set(sessionId, registration)
    try {
      registration.codex = this.deps.createSession(agent, sessionId, cwd, {
        hostSession,
        isCurrent: () => this.isCurrent(registration),
        sentMessageIds,
        inheritedReplay,
        after: this.stopping.get(sessionId) ?? Promise.resolve(),
      })
      if (!this.isCurrent(registration)) throw providerLlmError('DSH 会话已被替换，拒绝登记旧连接。', 'CODEX_START_FAILED')
      return registration.codex
    } catch (error) {
      this.stopSession(sessionId, registration)
      throw error
    }
  }

  /** Body of the mirror tool: wait for Codex's result of the call `exec` mirrors. */
  async waitForTool(exec: ToolRunContext): Promise<ToolOutcome> {
    const { agent, callId, signal } = exec
    const live = agent === undefined ? undefined : this.currentRegistration(agent.id)
    if (live === undefined || live.agent !== agent || live.codex === undefined) {
      throw new Error(`${MIRROR_TOOL_NAME} 只记录 Codex 发出的调用，不能直接使用。`)
    }
    const outcome = await live.codex.waitForTool(callId, async (request, askSignal) => {
      const approvalSignal = AbortSignal.any([askSignal, live.approvals.signal])
      if (approvalSignal.aborted || !this.isCurrent(live)) return 'cancelled'
      const decision = await this.deps.ask(live.agent, request, approvalSignal)
      return !approvalSignal.aborted && this.isCurrent(live) ? decision : 'cancelled'
    }, signal)
    if (!this.isCurrent(live)) throw new Error('Codex 连接已更换，工具结果未知，先核查原生记录，切勿重放。')
    return outcome
  }

  /** The host may already have unregistered this exact Agent when it notifies us. */
  disposeSession(agent: Agent): void {
    const sessionId = agent.id, hostSession = agent.session
    if (belongsTo(this.turnMessages.get(sessionId), agent, hostSession)) this.turnMessages.delete(sessionId)
    const live = this.sessions.get(sessionId)
    if (belongsTo(live, agent, hostSession)) this.stopSession(sessionId, live)
  }

  /** Stop every Codex; `reason` is shown to any turn this cuts off. */
  disposeAll(reason?: string): Promise<void> {
    this.closed = true
    this.turnMessages.clear()
    for (const [sessionId, live] of this.sessions) this.stopSession(sessionId, live, reason)
    return Promise.all(this.stopping.values()).then(() => undefined)
  }

  private currentRegistration(target: string | Agent | HostSession): Registration | undefined {
    const live = this.sessions.get(typeof target === 'string' ? target : target.id)
    if (!live || (typeof target !== 'string' && target !== live.agent && target !== live.hostSession)) return undefined
    return this.isCurrent(live) ? live : undefined
  }

  private isCurrent(live: Registration): boolean {
    const sessionId = live.hostSession.id
    return !this.closed && this.sessions.get(sessionId) === live
      && this.deps.getAgent(sessionId) === live.agent && live.agent.session === live.hostSession
  }

  /** Stop the process only; the DSH session and its open turn carry on. */
  private stopSession(sessionId: string, live: Registration, reason?: string): void {
    if (this.sessions.get(sessionId) !== live) return
    this.sessions.delete(sessionId)
    const stoppedSelf = Promise.resolve().then(() => live.codex?.dispose(reason)).catch((error: unknown) => {
      this.deps.warn(`failed to stop Codex: ${String(error)}`)
    })
    // Chained so quick replacements still wait for the oldest process.
    const stopped: Promise<void> = Promise.all([this.stopping.get(sessionId), stoppedSelf]).then(() => {
      if (this.stopping.get(sessionId) === stopped) this.stopping.delete(sessionId)
    })
    this.stopping.set(sessionId, stopped)
    live.approvals.abort()
  }
}
