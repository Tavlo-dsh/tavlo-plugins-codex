import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import type { CodexSession, PermissionAsk } from '../src/codex-session.ts'
import type { ToolOutcome } from '../src/events.ts'
import { SessionRegistry, type SessionStart } from '../src/session-registry.ts'

const id = 'same-id'
const hostSession = (): Agent['session'] => ({ id, header: { cwd: '/fixture', createdAt: 1 } }) as Agent['session']
const hostAgent = (session = hostSession()): Agent => ({ id, session }) as Agent
const outcome: ToolOutcome = { text: 'fixture result', isError: false }

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  let agent: Agent | undefined = hostAgent()
  const ask = vi.fn(async () => 'allowed-once' as const)
  const make = (start: SessionStart) => ({
    start,
    checkpoint: { codexSessionId: 'old-native', dshSessionId: id },
    sentMessageIds: new Set(['old-input']),
    replaceable: false,
    waitForTool: vi.fn(async (_callId: string, _ask: (request: PermissionAsk, signal: AbortSignal) => Promise<unknown>) => outcome),
    refreshPermissions: vi.fn(async () => {}),
    hostTurnEnded: vi.fn<() => void>(),
    abandonTurn: vi.fn<() => void>(),
    dispose: vi.fn(async () => {}),
  })
  const instances: ReturnType<typeof make>[] = []
  const registry = new SessionRegistry({
    getAgent: () => agent,
    ask,
    warn: vi.fn(),
    createSession: (_agent, _id, _cwd, start) => {
      const instance = make(start)
      instances.push(instance)
      return instance as unknown as CodexSession
    },
  })
  return {
    registry, ask, instances,
    initial: agent,
    use(next: Agent | undefined) { agent = next },
    mirror(owner: Agent) {
      return registry.waitForTool({ agent: owner, callId: 'same-call', signal: new AbortController().signal } as ToolRunContext)
    },
  }
}

describe('Codex session owner identity', () => {
  it('does not return a non-replaceable instance from another Agent and Session with identical headers', async () => {
    const f = fixture()
    const old = f.registry.resolveSession(id)
    f.use(hostAgent())
    expect(f.registry.peek(id)).toBeUndefined()
    expect(f.registry.resolveSession(id)).not.toBe(old)
    await f.instances[1]!.start.after
    expect(f.instances[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(f.instances[1]!.start.sentMessageIds.size).toBe(0)
    expect(f.instances[1]!.start.inheritedReplay).toBeUndefined()
  })

  it('does not transfer an old checkpoint even if the old same-ID process can already be replaced', async () => {
    const f = fixture()
    f.registry.resolveSession(id)
    const old = f.instances[0]!, stopping = pending<void>()
    old.replaceable = true
    old.dispose.mockReturnValue(stopping.promise)
    const nextAgent = hostAgent(f.initial!.session)
    f.use(nextAgent)
    f.registry.resolveSession(id)
    const next = f.instances[1]!
    expect(next.start.sentMessageIds.size).toBe(0)
    expect(next.start.inheritedReplay).toBeUndefined()
    let stopped = false
    void next.start.after.then(() => { stopped = true })
    await Promise.resolve()
    expect(stopped).toBe(false)
    stopping.resolve(undefined)
    await next.start.after
    expect(stopped).toBe(true)
  })

  it('does not treat an unchanged Agent reference as sufficient after its Session reference changes', () => {
    const f = fixture()
    const old = f.registry.resolveSession(id), owner = f.initial!
    Object.assign(owner, { session: hostSession() })
    expect(f.registry.peek(id)).toBeUndefined()
    expect(f.registry.resolveSession(id)).not.toBe(old)
    expect(f.instances[1]!.start.sentMessageIds.size).toBe(0)
    expect(f.instances[1]!.start.inheritedReplay).toBeUndefined()
  })

  it('reuses an active instance, and otherwise preserves only its own owner’s in-memory data', () => {
    const f = fixture()
    const old = f.registry.resolveSession(id), origin = f.instances[0]!
    f.registry.observeEvent(f.initial!.session, { type: 'turn/start' })
    f.registry.observeEvent(f.initial!.session, { type: 'user/message', data: { id: 'current-input' } })
    expect(f.registry.resolveSession(id)).toBe(old)
    origin.replaceable = true
    const replacement = f.registry.resolveSession(id)
    expect(replacement).not.toBe(old)
    const next = f.instances[1]!
    expect(next.start.hostSession).toBe(f.initial!.session)
    expect(next.start.sentMessageIds).toEqual(new Set(['old-input']))
    expect(next.start.inheritedReplay).toEqual(origin.checkpoint)
    expect(origin.start.isCurrent()).toBe(false)
    expect(next.start.isCurrent()).toBe(true)
    expect(f.registry.currentTurnMessageIds(id, old).size).toBe(0)
    expect([...f.registry.currentTurnMessageIds(id, replacement)]).toEqual(['current-input'])
    f.use(undefined)
    expect(next.start.isCurrent()).toBe(false)
  })

  it('cannot use a stale Agent as a command target or destroy a different same-ID owner', async () => {
    const f = fixture()
    f.registry.resolveSession(id)
    const nextAgent = hostAgent()
    f.use(nextAgent)
    const live = f.registry.resolveSession(id)
    expect(() => f.registry.resolveSession(f.initial!)).toThrow()
    f.registry.disposeSession(f.initial!)
    expect(f.registry.peek(nextAgent)).toBe(live)
    expect(f.instances[1]!.dispose).not.toHaveBeenCalled()
    f.use(undefined) // Host removes the exact Agent before notifying its disposal.
    f.registry.disposeSession(nextAgent)
    await Promise.resolve()
    expect(f.instances[1]!.dispose).toHaveBeenCalledTimes(1)
  })

  it('keeps current turn IDs isolated from stale start, message and end events', () => {
    const f = fixture()
    const origin = f.initial!.session, nextAgent = hostAgent(), next = nextAgent.session
    f.registry.observeEvent(origin, { type: 'turn/start' })
    f.registry.observeEvent(origin, { type: 'user/message', data: { id: 'old-input' } })
    expect([...f.registry.currentTurnMessageIds(id)]).toEqual(['old-input'])
    f.use(nextAgent)
    expect(f.registry.currentTurnMessageIds(id).size).toBe(0)
    f.registry.observeEvent(next, { type: 'turn/start' })
    f.registry.observeEvent(next, { type: 'user/message', data: { id: 'new-input' } })
    expect(f.instances).toHaveLength(0)
    const live = f.registry.resolveSession(id)
    f.registry.observeEvent(origin, { type: 'turn/start' })
    f.registry.observeEvent(origin, { type: 'user/message', data: { id: 'stale-input' } })
    f.registry.observeEvent(origin, { type: 'turn/end' })
    expect([...f.registry.currentTurnMessageIds(id, live)]).toEqual(['new-input'])
    expect(f.instances[0]!.hostTurnEnded).not.toHaveBeenCalled()
    expect(f.instances[0]!.abandonTurn).not.toHaveBeenCalled()
    f.registry.observeEvent(next, { type: 'turn/end' })
    expect(f.registry.currentTurnMessageIds(id).size).toBe(0)
    expect(f.instances[0]!.hostTurnEnded).toHaveBeenCalledTimes(1)
    expect(f.instances[0]!.abandonTurn).not.toHaveBeenCalled()
  })

  it('does not turn host completion into cancellation for legacy sessions without hostTurnEnded', () => {
    const f = fixture()
    f.registry.resolveSession(id)
    Reflect.deleteProperty(f.instances[0]!, 'hostTurnEnded')
    f.registry.observeEvent(f.initial!.session, { type: 'turn/end' })
    expect(f.instances[0]!.abandonTurn).not.toHaveBeenCalled()
  })

  it('refuses admission and skips scheduled permission refreshes after plugin disposal', async () => {
    const f = fixture()
    f.registry.resolveSession(id)
    const owner = f.initial!.session
    f.registry.observeEvent(owner, { type: 'turn/start' })
    f.registry.observeEvent(owner, { type: 'user/message', data: { id: 'current-input' } })
    f.registry.observeEvent(owner, { type: 'sandbox/mode' })
    await f.registry.disposeAll()
    expect(f.registry.currentTurnMessageIds(id).size).toBe(0)
    expect(f.instances[0]!.refreshPermissions).not.toHaveBeenCalled()
    expect(f.instances[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(() => f.registry.resolveSession(id)).toThrow()
  })

  it('isolates permission microtasks across owners and coalesces only one generation’s writes', async () => {
    const f = fixture()
    f.registry.resolveSession(id)
    const origin = f.initial!.session, nextAgent = hostAgent(), next = nextAgent.session
    f.registry.observeEvent(origin, { type: 'permission/preset' })
    f.use(nextAgent)
    f.registry.resolveSession(id)
    f.registry.observeEvent(origin, { type: 'sandbox/mode' })
    f.registry.observeEvent(next, { type: 'permission/preset' })
    f.registry.observeEvent(next, { type: 'approval/policy' })
    await Promise.resolve()
    expect(f.instances[0]!.refreshPermissions).not.toHaveBeenCalled()
    expect(f.instances[1]!.refreshPermissions).toHaveBeenCalledTimes(1)
  })

  it('cancels a scheduled old permission refresh even before its replacement is resolved', async () => {
    const f = fixture()
    f.registry.resolveSession(id)
    f.registry.observeEvent(f.initial!.session, { type: 'sandbox/mode' })
    f.use(hostAgent())
    await Promise.resolve()
    expect(f.instances[0]!.refreshPermissions).not.toHaveBeenCalled()
    expect(f.instances).toHaveLength(1)
  })

  it('does not let old mirror calls with a reused call ID wait on another owner', async () => {
    const f = fixture()
    f.registry.resolveSession(id)
    f.instances[0]!.replaceable = true
    const nextAgent = hostAgent()
    f.use(nextAgent)
    f.registry.resolveSession(id)
    await expect(f.mirror(f.initial!)).rejects.toThrow('不能直接使用')
    expect(f.instances[1]!.waitForTool).not.toHaveBeenCalled()
    await expect(f.mirror(nextAgent)).resolves.toBe(outcome)
    expect(f.instances[1]!.waitForTool).toHaveBeenCalledTimes(1)
  })

  it('discards an approval and a mirror result delivered after a same-owner process replacement', async () => {
    const f = fixture()
    f.registry.resolveSession(id)
    const decision = pending<'allowed-once'>()
    f.ask.mockReturnValue(decision.promise)
    const old = f.instances[0]!, answer = vi.fn()
    old.waitForTool.mockImplementation(async (_id, ask) => {
      answer(await ask({ reason: 'test' }, new AbortController().signal))
      return outcome
    })
    const waiting = f.mirror(f.initial!)
    const result = expect(waiting).rejects.toThrow()
    expect(f.ask).toHaveBeenCalledTimes(1)
    old.replaceable = true
    f.registry.resolveSession(id)
    decision.resolve('allowed-once')
    await result
    expect(answer).toHaveBeenCalledWith('cancelled')
    expect(f.instances[1]!.waitForTool).not.toHaveBeenCalled()
  })
})
