import { describe, expect, it, vi } from 'vitest'
import { NativeAgents, ownsAgent, visibleAgentMessage } from '../src/native-agents.ts'
import { NativeLifecycle, UnconfirmedChildren } from '../src/native-lifecycle.ts'
import { initialNativeState, type NativeState } from '../src/native-state.ts'

const child = (id = 'child', parentThreadId: string | null = 'root', type = 'active') => ({ id, parentThreadId, status: { type } })
const turn = (id = 'a', status = 'inProgress', items: unknown[] = []) => ({ id, status, items, itemsView: 'full' })
const activity = (target: string) => ({ id: 'same', type: 'subAgentActivity', agentThreadId: target, kind: 'started' })
const secret = 'PRIVATE_HISTORY_FIXTURE'

function fixture() {
  const state: NativeState = { ...initialNativeState(), threadId: 'root', turnId: 'root-turn' }
  const agents = new NativeAgents(() => state, patch => { state.agents = patch })
  const emit = (method: string, params: Record<string, unknown>) => agents.notification({ method, params })
  const add = (id = 'child', parent = 'root') => emit('thread/started', { thread: child(id, parent) })
  const start = (id: string) => emit('turn/started', { threadId: 'child', turn: turn(id) })
  const finish = (id: string) => emit('turn/completed', { threadId: 'child', turn: turn(id, 'completed') })
  const lifetime = new AbortController()
  const request = vi.fn(async (method: string, _params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'thread/list') return { data: [child()] }
    if (method === 'thread/read') return { thread: child() }
    if (method === 'thread/turns/list') return { data: [turn()] }
    throw new Error('Unexpected request')
  })
  const lifecycle = new NativeLifecycle({ state: () => state, agents, request, signal: lifetime.signal })
  return { state, agents, emit, add, start, finish, lifetime, request, lifecycle }
}

describe('native agent event ownership', () => {
  it('allows an observed terminal-only child but not a provisional terminal or conflicting parent', () => {
    const f = fixture()
    const event = (threadId: string, turnId: string, kind: string, id: string, method = 'item/completed') => {
      f.emit(method, { threadId, turnId, item: { ...activity('finished'), kind, id } })
    }
    event('root', 'root-turn', 'completed', 'early', 'item/started')
    expect(f.state.agents.finished).toBeUndefined()
    event('root', 'root-turn', 'completed', 'done')
    expect(f.state.agents.finished).toMatchObject({ status: 'completed', parentThreadId: 'root', activeTurnId: '' })
    f.add(); f.start('a')
    event('child', 'a', 'interrupted', 'spoof')
    expect(f.state.agents.finished).toMatchObject({ status: 'completed', parentThreadId: 'root' })
  })

  it('validates the full chain including own keys and actual thread ids', () => {
    const f = fixture(); f.add(); f.add('nested', 'child')
    expect(ownsAgent(f.state, 'nested')).toBe(true)
    expect(ownsAgent(f.state, 'root')).toBe(false)
    expect(ownsAgent(f.state, 'constructor')).toBe(false)
    f.state.agents.child!.threadId = 'wrong'
    expect(ownsAgent(f.state, 'nested')).toBe(false)
    f.state.agents.child!.threadId = 'child'
    f.state.agents.child!.parentThreadId = 'nested'
    expect(ownsAgent(f.state, 'nested')).toBe(false)
  })

  it('retains normal and explicitly visible history; unknown moderation is not permission', () => {
    const message = { type: 'agentMessage', text: 'ok' }
    expect(visibleAgentMessage(message)).toBe('ok')
    expect(visibleAgentMessage({ ...message, moderation: { moderated: true, display: { mode: 'show', version: 1 } } })).toBe('ok')
    expect(visibleAgentMessage({ ...message, moderation: { moderated: true, display: null } })).toBe('')
    expect(visibleAgentMessage({ ...message, moderation: { display: { mode: 'show', version: 2 } } })).toBe('')
    expect(visibleAgentMessage({ ...message, synthetic: true })).toBe('')
  })

  it('A04: ignores old root/child activity, accepts the matching turn and scopes repeated ids by turn', () => {
    const f = fixture()
    f.emit('item/completed', { threadId: 'root', turnId: 'old', item: activity('stale') })
    f.emit('item/completed', { threadId: 'root', turnId: 'root-turn', item: activity('child') })
    f.start('a')
    const spawn = (id: string, target: string) => f.emit('item/completed', { threadId: 'child', turnId: id, item: {
      type: 'collabAgentToolCall', id: 'same', senderThreadId: 'child', receiverThreadIds: [target], tool: 'spawnAgent',
    } })
    spawn('old', 'stale-nested'); spawn('a', 'nested')
    f.finish('a'); f.start('b'); spawn('b', 'second')
    expect(Object.keys(f.state.agents).sort()).toEqual(['child', 'nested', 'second'])
    expect(f.state.agents.second?.parentThreadId).toBe('child')
  })

  it('does not reparent a child, trust a spoofed sender or discover descendants from wait statuses', () => {
    const f = fixture(); f.add(); f.add('other'); f.add('child', 'other')
    f.agents.item({ id: 'x', type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: 'other', receiverThreadIds: ['foreign'] }, 'root', true)
    f.agents.item({ id: 'w', type: 'collabAgentToolCall', tool: 'wait', senderThreadId: 'root', agentsStates: { ghost: { status: 'running' } } }, 'root', true)
    f.add('foreign-two', 'constructor')
    expect(f.state.agents.child?.parentThreadId).toBe('root')
    expect(Object.keys(f.state.agents).sort()).toEqual(['child', 'other'])
  })

  it('does not replay a closed turn or reset a pending interrupt on a duplicate start', () => {
    const f = fixture(); f.add(); f.start('a'); f.finish('a'); f.start('b')
    f.agents.interruptRequested('child'); f.start('b'); f.start('a'); f.finish('a')
    expect(f.state.agents.child).toMatchObject({ activeTurnId: 'b', interruptRequested: true, status: 'running' })
    f.finish('b'); f.start('a')
    expect(f.state.agents.child).toMatchObject({ activeTurnId: '', status: 'completed' })
    f.start('c')
    expect(f.state.agents.child).toMatchObject({ activeTurnId: 'c', interruptRequested: false })
  })

  it('rejects conflicting or null metadata before applying a snapshot', () => {
    const f = fixture(); f.add(); f.start('a')
    const before = f.state.agents.child
    for (const parent of [null, '', 'foreign']) f.agents.snapshot(child('child', parent), [turn('other')])
    expect(f.state.agents.child).toBe(before)
  })

  it('cannot legitimize an old turn by repeating the same conflicting read after loss of contact', () => {
    const f = fixture(); f.add(); f.start('live')
    for (let i = 0; i < 2; i++) {
      f.agents.snapshot(child(), [turn('older')])
      expect(f.state.agents.child?.activeTurnId).not.toBe('older')
    }
    f.agents.snapshot(child(), [turn('live')])
    expect(f.state.agents.child?.activeTurnId).toBe('live')
    f.agents.snapshot(child(), [turn('new'), turn('live', 'completed')])
    expect(f.state.agents.child?.activeTurnId).toBe('new')
    f.finish('new'); f.start('live')
    expect(f.state.agents.child?.activeTurnId).toBe('')
  })

  it('never promotes old history to live agent events or persists restricted text', () => {
    const f = fixture()
    f.emit('thread/started', { thread: { ...child(), preview: secret } })
    const message = { type: 'agentMessage', text: secret }
    f.agents.snapshot(child(), [turn('a', 'inProgress', [
      { ...message, id: 'ok', text: 'allowed' }, { ...message, id: 'private', isSecret: true },
      { ...message, id: 'async', delivery: 'async' }, { ...message, id: 'question', questions: [{ isSecret: true }] },
      { ...message, id: 'hidden', moderation: { display: { mode: 'hide', version: 1 } } },
      { ...message, id: 'blocked', moderation: { display: { mode: 'block', version: 1 } } },
    ]), turn('old', 'completed', [activity('unexpected'), { ...message, id: 'old' }])])
    expect(f.state.agents.child?.message).toBe('allowed')
    expect(f.state.agents.unexpected).toBeUndefined()
    expect(JSON.stringify(f.state.agents)).not.toContain(secret)
  })

  it('does not store a restricted spawn prompt or restricted target message', () => {
    const f = fixture()
    f.agents.item({ type: 'collabAgentToolCall', id: 'call', tool: 'spawnAgent', senderThreadId: 'root', receiverThreadIds: ['child'],
      prompt: secret, questions: [{ isSecret: true }], agentsStates: { child: { status: 'completed', message: secret } } }, 'root', true)
    f.agents.item({ type: 'collabAgentToolCall', id: 'wait', tool: 'wait', senderThreadId: 'root', receiverThreadIds: ['child'],
      agentsStates: { child: { status: 'completed', message: secret, moderation: { display: { mode: 'hide', version: 1 } } } } }, 'root', true)
    expect(f.state.agents.child?.status).toBe('completed')
    expect(JSON.stringify(f.state.agents)).not.toContain(secret)
  })
})

describe('native agent reconciliation', () => {
  it('keeps terminal evidence received during the very first thread/read', async () => {
    const f = fixture()
    f.request.mockResolvedValueOnce({ data: [child()] }).mockImplementationOnce(async () => {
      f.add(); f.finish('a'); return { thread: child() }
    })
    await f.lifecycle.refresh()
    expect(f.state.agents.child?.status).toBe('completed')
  })

  it('stops a confirmed running sibling before reporting an unloaded child', async () => {
    const f = fixture(), sent: unknown[] = []
    f.request.mockImplementation(async (method, params) => {
      if (method === 'thread/list') return { data: [child('unknown'), child()] }
      if (method === 'thread/read') return { thread: params.threadId === 'unknown' ? child('unknown', 'root', 'notLoaded') : child('child', 'root', sent.length ? 'idle' : 'active') }
      if (method === 'thread/turns/list') return { data: [turn('a', params.threadId === 'child' && sent.length ? 'interrupted' : 'inProgress')] }
      if (method === 'turn/interrupt') { sent.push(params.threadId); return {} }
      throw new Error(method)
    })
    await expect(f.lifecycle.stop(AbortSignal.timeout(1000))).rejects.toMatchObject({ threadIds: ['unknown'] })
    expect(sent).toEqual(['child'])
  })

  it('does not issue a second interrupt after cancellation during the first one', async () => {
    const f = fixture(), controller = new AbortController(), sent: unknown[] = []
    f.request.mockImplementation(async (method, params) => {
      if (method === 'thread/list') return { data: [child(), child('second')] }
      if (method === 'thread/read') return { thread: child(String(params.threadId)) }
      if (method === 'thread/turns/list') return { data: [turn()] }
      if (method === 'turn/interrupt') { sent.push(params.threadId); controller.abort(); return {} }
      throw new Error(method)
    })
    await expect(f.lifecycle.stop(controller.signal)).rejects.toThrow()
    expect(sent).toEqual(['child'])
  })

  it('does not grant control based on ambiguous or stale in-progress history', async () => {
    for (const turns of [[turn('new', 'completed'), turn('old')], [turn('new'), turn('old')], [turn('')], [turn(), turn('a', 'completed')]]) {
      const f = fixture()
      f.request.mockResolvedValueOnce({ data: [child()] }).mockResolvedValueOnce({ thread: child() }).mockResolvedValueOnce({ data: turns })
      await expect(f.lifecycle.stop(AbortSignal.timeout(500))).rejects.toBeInstanceOf(UnconfirmedChildren)
      expect(f.request.mock.calls.some(([method]) => method === 'turn/interrupt')).toBe(false)
    }
  })

  it('distinguishes an unloaded thread without history from a verified historical end', async () => {
    const f = fixture(); f.add()
    const unloaded = child('child', 'root', 'notLoaded')
    f.agents.snapshot(unloaded, [])
    expect(f.state.agents.child?.status).toBe('notLoaded')
    f.request.mockResolvedValueOnce({ data: [unloaded] }).mockResolvedValueOnce({ thread: unloaded }).mockResolvedValueOnce({ data: [turn('a', 'completed')] })
    await f.lifecycle.stop(AbortSignal.timeout(1000))
    expect(f.state.agents.child?.status).toBe('completed')
  })

  it('A06: rejects unconfirmed stops with child ids without resuming or interrupting unloaded history', async () => {
    const f = fixture()
    f.request.mockResolvedValueOnce({ data: [child()] }).mockResolvedValueOnce({ thread: child('child', 'root', 'notLoaded') })
    await expect(f.lifecycle.stop(AbortSignal.timeout(500))).rejects.toMatchObject({ name: 'UnconfirmedChildren', threadIds: ['child'] })
    expect(f.state.agents.child).toMatchObject({ status: 'connectionLost', activeTurnId: '' })
    expect(f.request.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/read', 'thread/turns/list'])
  })

  it('requires matching identities before issuing any control request', async () => {
    const f = fixture(); f.add()
    f.request.mockResolvedValueOnce({ data: [child()] }).mockResolvedValueOnce({ thread: child('child', null) })
    await expect(f.lifecycle.stop(AbortSignal.timeout(500))).rejects.toThrow('identity')
    expect(f.request.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/read'])
  })

  it('rechecks the root after asynchronous discovery and before reading descendants', async () => {
    const f = fixture()
    f.request.mockImplementationOnce(async () => { f.state.threadId = 'changed'; return { data: [child()] } })
    await expect(f.lifecycle.refresh()).rejects.toThrow('identity')
    expect(f.request).toHaveBeenCalledTimes(1)
    expect(f.state.agents).toEqual({})
  })

  it('shares interrupt claims across concurrent stops and starts fresh only for a new turn', async () => {
    const f = fixture(), interrupts: unknown[] = []
    let active = 'a', stopped = false
    f.request.mockImplementation(async (method, params) => {
      if (method === 'thread/list') return { data: [child()] }
      if (method === 'thread/read') return { thread: child('child', 'root', stopped ? 'idle' : 'active') }
      if (method === 'thread/turns/list') return { data: [turn(active, stopped ? 'interrupted' : 'inProgress')] }
      if (method === 'turn/interrupt') { interrupts.push(params.turnId); return {} }
      throw new Error(method)
    })
    const signal = AbortSignal.timeout(1500)
    const pending = Promise.all([f.lifecycle.stop(signal), f.lifecycle.stop(signal)])
    await vi.waitFor(() => expect(interrupts.length).toBeGreaterThan(0))
    stopped = true
    await pending
    expect(interrupts).toEqual(['a'])
    active = 'b'; stopped = false
    const second = f.lifecycle.stop(signal)
    await vi.waitFor(() => expect(interrupts).toContain('b'))
    stopped = true
    await second
    expect(interrupts).toEqual(['a', 'b'])
  })

  it('does not mark a new turn with a delayed interrupt acknowledgement', async () => {
    const f = fixture(), controller = new AbortController()
    const original = f.request.getMockImplementation()!
    f.request.mockImplementation(async (method, params) => {
      if (method !== 'turn/interrupt') return original(method, params)
      f.finish('a'); f.start('b'); controller.abort(); return {}
    })
    await expect(f.lifecycle.stop(controller.signal)).rejects.toThrow()
    expect(f.state.agents.child).toMatchObject({ activeTurnId: 'b', interruptRequested: false })
  })
})
