import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { RpcError, type ServerHandlers } from '../src/app-server.ts'
import { CodexSession, type StepRequest } from '../src/codex-session.ts'
import { initialNativeState } from '../src/native-state.ts'

const root = 'parent-thread'
const rootTurn = 'current-parent-turn'
const child = 'child-thread'
const current = 'current-child-turn'
const previous = 'previous-child-turn'
const input = 'Check the test report.'
const request = (signal?: AbortSignal): StepRequest => ({ messages: [], currentTurnMessageIds: new Set(), model: 'default', signal })
const thread = (parentThreadId: string | null = root, type = 'active', id = child) => ({ id, parentThreadId, status: { type } })
const turn = (id = current, status = 'inProgress', items: Record<string, unknown>[] = []) => ({ id, status, itemsView: 'full', items })
const childMessage = (text: string, flags: Record<string, unknown> = {}) => ({ type: 'agentMessage', text, ...flags })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

type Handler = (params: Record<string, unknown>) => unknown
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

async function setup({ known = true, observeTurn = true } = {}) {
  let handlers!: ServerHandlers, cleaning = false
  const routes = new Map<string, Handler>()
  const send = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (!cleaning && routes.has(method)) return routes.get(method)!(params)
    switch (method) {
      case 'initialize': return {}
      case 'account/read': return { account: { type: 'chatgpt' } }
      case 'windowsSandbox/readiness': return { status: 'ready' }
      case 'thread/start': return { thread: { id: root }, model: 'fixture-model' }
      case 'turn/start': return { turn: { id: rootTurn } }
      case 'thread/goal/get': return { goal: null }
      case 'model/list': return { data: [] }
      case 'thread/list': return { data: [] }
      case 'thread/read': return { thread: thread(root, cleaning ? 'idle' : 'active') }
      case 'thread/turns/list': return { data: [turn(current, cleaning ? 'completed' : 'inProgress')] }
      case 'turn/steer': return { turnId: params.expectedTurnId }
      case 'turn/interrupt': return {}
      default: throw new Error(`Unexpected fixture RPC: ${method}`)
    }
  })
  const session = new CodexSession({
    dshSessionId: 'fixture-dsh-session', cwd: '/workspace', provider: 'codex', sentMessageIds: new Set(),
    after: Promise.resolve(), cancelGraceMs: 100, nativeState: initialNativeState(),
    publishNativeState: vi.fn(), policy: () => ({}), readImage: async () => new Uint8Array(),
    onModels: vi.fn(), onContextWindow: vi.fn(), askQuestion: async () => undefined, warn: vi.fn(),
    startServer: target => {
      handlers = target
      return { request: send, notify: vi.fn(), respond: vi.fn(), reject: vi.fn(), close: async () => {} }
    },
  })
  // Keep the simulated parent turn active. An idle parent deliberately stops its children.
  const message = createUserMessage({ content: [{ type: 'text', text: 'Parent fixture' }], source: { kind: 'user' } })
  let streamFailure: unknown
  const parent = (async () => {
    for await (const _ of session.stream({ ...request(), messages: [{ ...message, role: 'user' }], currentTurnMessageIds: new Set([message.id]) })) { /* drain */ }
  })().catch(error => { streamFailure = error })
  cleanups.push(async () => { cleaning = true; await session.dispose(); await parent })
  await vi.waitFor(() => {
    expect(streamFailure).toBeUndefined()
    expect(session.checkpoint?.codexTurnId).toBe(rootTurn)
  })
  const emit = (method: string, params: Record<string, unknown>) => handlers.notification({ method, params })
  if (known) emit('thread/started', { thread: thread() })
  if (known && observeTurn) emit('turn/started', { threadId: child, turn: turn() })
  const childWrites = () => send.mock.calls.filter(([method]) =>
    method.startsWith('turn/') || ['thread/resume', 'thread/fork', 'thread/start'].includes(method))
  send.mockClear()
  return { session, send, routes, emit, childWrites }
}

describe('CodexSession child-agent controls', () => {
  it.each(['detail', 'input'] as const)('refuses %s for an unknown child before reading its metadata', async action => {
    const f = await setup({ known: false })
    const task = action === 'detail' ? f.session.agentDetail(child, request()) : f.session.agentInput(child, input, request())
    await expect(task).rejects.toThrow()
    expect(f.send).not.toHaveBeenCalled()
  })

  it.each([
    ['mismatched thread', thread(root, 'active', 'not-the-child')],
    ['foreign parent', thread('foreign-parent')],
    ['null parent', thread(null)],
    ['empty parent', thread('')],
    ['missing parent', { id: child, status: { type: 'active' } }],
  ])('refuses details and writes for %s before reading history', async (_label, metadata) => {
    const f = await setup()
    f.routes.set('thread/read', () => ({ thread: metadata }))
    const [detail] = await Promise.allSettled([f.session.agentDetail(child, request())])
    const [write] = await Promise.allSettled([f.session.agentInput(child, input, request())])
    expect(f.send.mock.calls.map(([method]) => method)).toEqual(['thread/read', 'thread/read'])
    for (const result of [detail, write]) {
      expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/身份|归属|父会话/) } })
    }
  })

  it('ignores a stale parent-turn event before granting detail or input access', async () => {
    const f = await setup({ known: false })
    f.emit('item/completed', { threadId: root, turnId: 'previous-parent-turn', item: {
      type: 'subAgentActivity', id: 'stale-activity', kind: 'started', agentThreadId: child,
    } })
    await expect(f.session.agentDetail(child, request())).rejects.toThrow()
    await expect(f.session.agentInput(child, input, request())).rejects.toThrow()
    expect(f.send).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'a prior in-progress row beneath the latest completed row', runtime: 'active', turns: [turn(current, 'completed'), turn(previous)] },
    { label: 'multiple in-progress rows', runtime: 'active', turns: [turn(), turn(previous)] },
    { label: 'an older row conflicting with the observed active turn', runtime: 'active', turns: [turn(previous)] },
    { label: 'unloaded history reporting in progress', runtime: 'notLoaded', turns: [turn()] },
  ])('does not steer or interrupt using $label', async ({ runtime, turns }) => {
    const f = await setup()
    f.routes.set('thread/read', () => ({ thread: thread(root, runtime) }))
    f.routes.set('thread/turns/list', () => ({ data: turns }))
    const steer = await Promise.allSettled([f.session.agentInput(child, input, request())])
    const interrupt = await Promise.allSettled([f.session.agentInput(child, undefined, request())])
    expect(f.childWrites()).toEqual([])
    expect([...steer, ...interrupt].map(result => result.status)).toEqual(['rejected', 'rejected'])
  })

  it('does not control a child that finishes while its metadata is being read', async () => {
    const f = await setup()
    const read = deferred<void>(), metadata = deferred<unknown>()
    f.routes.set('thread/read', () => { read.resolve(); return metadata.promise })
    const pending = Promise.allSettled([f.session.agentInput(child, input, request())])
    await read.promise
    f.emit('turn/completed', { threadId: child, turn: turn(current, 'completed') })
    metadata.resolve({ thread: thread() }) // Both read replies still describe the old in-progress snapshot.
    const [result] = await pending
    expect(f.childWrites()).toEqual([])
    expect(result?.status).toBe('rejected')
    expect(f.session.state.agents[child]).toMatchObject({ status: 'completed', activeTurnId: '' })
  })

  it('returns visible detail without leaking hidden recovery items', async () => {
    const f = await setup()
    f.routes.set('thread/turns/list', () => ({ data: [turn(current, 'inProgress', [
      childMessage('VISIBLE_PLAIN'),
      childMessage('VISIBLE_EXPLICIT', { moderation: { display: { mode: 'show', version: 1 } } }),
      childMessage('PRIVATE_SECRET', { isSecret: true }),
      childMessage('PRIVATE_SYNTHETIC', { synthetic: true }),
      childMessage('PRIVATE_ASYNC', { delivery: 'async' }),
      childMessage('PRIVATE_QUESTION', { questions: [{ isSecret: true }] }),
      childMessage('PRIVATE_HIDDEN', { moderation: { display: { mode: 'hide', version: 1 } } }),
      childMessage('PRIVATE_BLOCKED', { moderation: { display: { mode: 'block', version: 1 } } }),
    ])] }))
    const detail = await f.session.agentDetail(child, request())
    expect(detail).toContain('VISIBLE_PLAIN')
    expect(detail).toContain('VISIBLE_EXPLICIT')
    expect(detail).not.toContain('PRIVATE_')
    expect(JSON.stringify(f.session.state.agents)).not.toContain('PRIVATE_')
    expect(f.childWrites()).toEqual([])
  })

  it('steers once with the latest verified child turn and the original text', async () => {
    const f = await setup({ observeTurn: false })
    await expect(f.session.agentInput(child, input, request())).resolves.toBeUndefined()
    expect(f.childWrites()).toEqual([['turn/steer', {
      threadId: child, expectedTurnId: current, input: [{ type: 'text', text: input, text_elements: [] }],
    }]])
  })

  it('rejects an acknowledgement for a different child turn without a second write', async () => {
    const f = await setup()
    f.routes.set('turn/steer', () => ({ turnId: 'other-turn' }))
    await expect(f.session.agentInput(child, input, request())).rejects.toThrow(/(?=.*回合)(?=.*不确定|.*未确认)/)
    expect(f.childWrites().map(([method]) => method)).toEqual(['turn/steer'])
  })

  it('explains the official direct-input refusal without resuming, starting, or steering the parent', async () => {
    const f = await setup()
    f.routes.set('turn/steer', () => { throw new RpcError(-32600, 'direct app-server input is not allowed for multi-agent v2 sub-agents') })
    await expect(f.session.agentInput(child, input, request())).rejects.toThrow(/不支持|无法直接|不允许/)
    expect(f.childWrites()).toEqual([['turn/steer', expect.objectContaining({ threadId: child, expectedTurnId: current })]])
  })

  it('dispatches only one interrupt for a repeated request targeting the same still-unconfirmed turn', async () => {
    const f = await setup()
    await f.session.agentInput(child, undefined, request())
    // The server acknowledges the request but still has no terminal event.
    expect(f.session.state.agents[child]).toMatchObject({ interruptRequested: true, activeTurnId: current })
    await Promise.allSettled([f.session.agentInput(child, undefined, request())])
    expect(f.childWrites()).toEqual([['turn/interrupt', { threadId: child, turnId: current }]])
  })

  it.each(['detail', 'input'] as const)('cancels %s during the history read without leaking a result or writing to the child', async action => {
    const f = await setup()
    const started = deferred<void>(), history = deferred<unknown>(), abort = new AbortController()
    f.routes.set('thread/turns/list', () => { started.resolve(); return history.promise })
    const reason = new Error('cancelled child operation')
    const pending = Promise.allSettled([action === 'detail'
      ? f.session.agentDetail(child, request(abort.signal))
      : f.session.agentInput(child, input, request(abort.signal))])
    await started.promise
    abort.abort(reason)
    history.resolve({ data: [turn(current, 'inProgress', [childMessage('AFTER_CANCEL')])] })
    const [result] = await pending
    expect(f.childWrites()).toEqual([])
    expect(result).toEqual({ status: 'rejected', reason })
    expect(JSON.stringify(f.session.state.agents)).not.toContain('AFTER_CANCEL')
  })
})
