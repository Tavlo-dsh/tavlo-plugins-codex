import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ServerHandlers } from '../src/app-server.ts'
import { CodexSession } from '../src/codex-session.ts'
import { initialNativeState } from '../src/native-state.ts'
import type { NativeItem } from '../src/protocol.ts'

const ROOT = 'root-thread', PARENT_TURN = 'root-turn', CHILD = 'child-thread'
const OLD = 'child-turn-1', NEXT = 'child-turn-2', ITEM = 'reused-command'
const WAIT_MS = 25_000
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const command = (fields: Record<string, unknown> = {}): NativeItem => ({
  id: ITEM, type: 'commandExecution', command: 'fixture-only', cwd: '/fixture', status: 'inProgress',
  aggregatedOutput: null, exitCode: null, ...fields,
})
const done = (output: string, code = 0) => command({ status: 'completed', exitCode: code, aggregatedOutput: output })

const cleanups: (() => Promise<void>)[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0)) await cleanup() }
  finally { vi.useRealTimers() }
})

async function fixture() {
  let sink!: ServerHandlers
  let childState = 'active'
  let history: Record<string, unknown>[] = [{ id: OLD, status: 'inProgress' }]
  const emit = (method: string, params: Record<string, unknown>) => sink.notification({ method, params })
  const nativeRequest = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'initialize': return {}
      case 'account/read': return { account: { type: 'chatgpt' } }
      case 'windowsSandbox/readiness': return { status: 'ready' }
      case 'thread/start': return { thread: { id: ROOT }, model: 'fixture-model' }
      case 'turn/start': return { turn: { id: PARENT_TURN, status: 'inProgress' } }
      case 'thread/goal/get': return { goal: null }
      case 'model/list': return { data: [] }
      case 'thread/list': return { data: [], nextCursor: null }
      case 'thread/read': return { thread: { id: params.threadId, parentThreadId: ROOT, status: { type: childState } } }
      case 'thread/turns/list': return { data: history, nextCursor: null }
      case 'thread/items/read':
      case 'thread/items/list': return { data: [], nextCursor: null }
      case 'turn/interrupt': return {}
      default: throw new Error(`Unexpected fixture RPC: ${method}`)
    }
  })
  const imageStore = vi.fn(() => undefined)
  const readImage = vi.fn(async () => new Uint8Array())
  const publishNativeState = vi.fn()
  const session = new CodexSession({
    dshSessionId: 'fixture-dsh', cwd: '/fixture', provider: 'codex', nativeState: initialNativeState(),
    sentMessageIds: new Set(), after: Promise.resolve(), cancelGraceMs: 100,
    policy: () => ({}), imageStore, readImage, publishNativeState, onModels: vi.fn(), onContextWindow: vi.fn(),
    askQuestion: async () => undefined, warn: vi.fn(),
    startServer: handlers => {
      sink = handlers
      return { request: nativeRequest, notify: vi.fn(), respond: vi.fn(), reject: vi.fn(), close: async () => {} }
    },
  })
  const message = createUserMessage({ content: [{ type: 'text', text: 'Keep parent active.' }], source: { kind: 'user' } })
  const parent: StreamChunk[] = []
  let failure: unknown
  const stream = (async () => {
    for await (const chunk of session.stream({ model: 'default', messages: [{ ...message, role: 'user' }], currentTurnMessageIds: new Set([message.id]) })) parent.push(chunk)
  })().catch(error => { failure = error })
  cleanups.push(async () => {
    childState = 'idle'
    history = history.map(t => ({ ...t, status: 'completed' }))
    await session.dispose()
    await stream
  })
  await tick()
  expect(failure).toBeUndefined()
  expect(session.checkpoint?.codexTurnId).toBe(PARENT_TURN)
  emit('thread/started', { thread: { id: CHILD, parentThreadId: ROOT, status: { type: 'active' } } })
  emit('turn/started', { threadId: CHILD, turn: { id: OLD, status: 'inProgress' } })
  expect(session.state.agents[CHILD]?.activeTurnId).toBe(OLD)
  function item(phase: 'started' | 'completed', turnId: string, value: NativeItem, extra: Record<string, unknown> = {}) {
    emit(`item/${phase}`, { threadId: CHILD, turnId, itemId: value.id, item: value, ...extra })
  }
  function finishChild(turnId = OLD, items?: NativeItem[], extra: Record<string, unknown> = {}) {
    childState = 'idle'
    const terminal = { id: turnId, status: 'completed' }
    // Read-only reconciliation lacks tool results: the test controls when definitive evidence arrives.
    history = [terminal, ...history.filter(t => t.id !== turnId)]
    emit('turn/completed', { threadId: CHILD, turn: { ...terminal, itemsView: items ? 'full' : 'notLoaded', items: items ?? [] }, ...extra })
  }
  function startChild(turnId: string) {
    childState = 'active'
    history = [{ id: turnId, status: 'inProgress' }, ...history]
    emit('turn/started', { threadId: CHILD, turn: { id: turnId, status: 'inProgress' } })
  }
  const entries = (turnId: string, id = ITEM) => Object.entries(session.state.tools)
    .filter(([, row]) => row.threadId === CHILD && row.turnId === turnId && row.itemId === id)
  const row = (turnId = OLD) => entries(turnId)[0]?.[1]
  function startCommand(turnId = OLD) {
    item('started', turnId, command())
    const list = entries(turnId)
    expect(list).toHaveLength(1)
    expect(list[0]![1]).toMatchObject({ status: 'inProgress', output: '' })
    return list[0]![0]
  }
  function expectNoParentLeak(allowParentFinish = false) {
    expect(failure).toBeUndefined()
    expect(parent.filter(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'text-delta')).toEqual([])
    if (!allowParentFinish) expect(parent.some(chunk => chunk.type === 'finish')).toBe(false)
    expect(imageStore).not.toHaveBeenCalled()
    expect(readImage).not.toHaveBeenCalled()
    expect(nativeRequest.mock.calls.map(([method]) => method)).not.toContain('thread/images/read')
    expect(Object.values(session.state.tools).every(progress => progress.threadId !== ROOT)).toBe(true)
  }
  return { session, nativeRequest, publishNativeState, item, startCommand, startChild, finishChild, entries, row, emit, expectNoParentLeak }
}

describe('isolated child tool results', () => {
  it('does not call a completed command successful without exit-code evidence', async () => {
    const f = await fixture()
    f.startCommand()
    f.item('completed', OLD, command({ status: 'completed', aggregatedOutput: 'PROVISIONAL' }))
    await tick()
    expect.soft(f.row()?.status).not.toBe('completed')
    f.item('completed', OLD, done('CONFIRMED_EXIT_ZERO'))
    expect(f.row()).toMatchObject({ status: 'completed', output: 'CONFIRMED_EXIT_ZERO' })
    f.expectNoParentLeak()
  })

  it('corrects only the original registered row at +20s when a later child turn reused the item id', async () => {
    const f = await fixture()
    const oldKey = f.startCommand()
    f.finishChild()
    expect.soft(f.row()?.status).toBe('waiting')
    const initialTime = Date.now()
    f.startChild(NEXT)
    const newKey = f.startCommand(NEXT)
    expect(newKey).not.toBe(oldKey)
    f.item('completed', NEXT, done('NEW_TURN_RESULT'))
    await tick(20_000)
    expect(Date.now() - initialTime).toBe(20_000)
    f.item('completed', OLD, done('LATE_OLD_RESULT'))
    f.item('completed', OLD, done('LATE_OLD_RESULT'))
    f.item('completed', OLD, { ...done('UNREGISTERED_OLD_RESULT'), id: 'unknown-item' })
    await tick(WAIT_MS - 20_000)
    expect(f.entries(OLD)).toEqual([[oldKey, expect.objectContaining({ status: 'completed', output: 'LATE_OLD_RESULT' })]])
    expect(f.entries(NEXT)).toEqual([[newKey, expect.objectContaining({ status: 'completed', output: 'NEW_TURN_RESULT' })]])
    expect(f.entries(OLD, 'unknown-item')).toEqual([])
    expect(f.row()?.messages.filter(message => /更正|补齐/.test(message))).toHaveLength(1)
    f.expectNoParentLeak()
  })

  it('keeps a missing child result pending before +25s, then publishes unknown without ending the parent', async () => {
    const f = await fixture()
    const key = f.startCommand()
    f.finishChild()
    await tick(WAIT_MS - 1)
    expect.soft(f.row()?.status).toBe('waiting')
    await tick(1)
    expect(f.entries(OLD)).toEqual([[key, expect.objectContaining({ status: 'unknown' })]])
    expect(f.row()?.messages.join('\n')).toMatch(/结果未知|结果不明|无法确认/)
    expect(f.row()?.messages.join('\n')).toMatch(/核查|核对/)
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/interrupt')).toEqual([])
    f.expectNoParentLeak()
  })

  it('keeps child image bytes out of the parent stream and never opens the attachment store', async () => {
    const f = await fixture()
    const image: NativeItem = { type: 'imageGeneration', id: 'child-image', status: 'completed', failure: null,
      result: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
    f.item('started', OLD, { ...image, status: 'inProgress', result: null })
    f.item('completed', OLD, image)
    f.finishChild(OLD, [image])
    await tick()
    expect(f.entries(OLD, image.id)).toHaveLength(1)
    expect(JSON.stringify(f.session.state)).not.toContain(image.result)
    f.expectNoParentLeak()
  })

  it.each(['item', 'turn'] as const)('does not publish output from a child result with %s envelope isSecret=true', async envelope => {
    const f = await fixture()
    f.startCommand()
    const marker = 'SYNTHETIC_RESTRICTED_CHILD_OUTPUT'
    if (envelope === 'item') f.item('completed', OLD, done(marker), { isSecret: true })
    else f.finishChild(OLD, [done(marker)], { isSecret: true })
    await tick()
    expect.soft(f.row()).toMatchObject({ status: 'completed', output: '' })
    // A duplicate that omitted the restriction cannot make the same content public later.
    f.item('completed', OLD, done(marker))
    await tick()
    expect(JSON.stringify(f.session.state)).not.toContain(marker)
    expect(JSON.stringify(f.publishNativeState.mock.calls)).not.toContain(marker)
    f.expectNoParentLeak()
  })

  it('retains a registered child failure across parent cancellation and its completion callback', async () => {
    const f = await fixture()
    f.startCommand()
    f.session.abandonTurn()
    f.item('completed', OLD, done('CHILD_EXIT_19', 19))
    f.finishChild()
    f.emit('turn/completed', { threadId: ROOT, turn: { id: PARENT_TURN, status: 'interrupted', itemsView: 'notLoaded' } })
    await tick(WAIT_MS)
    expect(f.row()).toMatchObject({ status: 'failed', output: 'CHILD_EXIT_19' })
    expect(f.nativeRequest.mock.calls.filter(([method]) => method === 'turn/interrupt')).toEqual([
      ['turn/interrupt', { threadId: ROOT, turnId: PARENT_TURN }],
    ])
    f.expectNoParentLeak(true)
  })
})
