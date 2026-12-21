import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { RpcError, type AppServer, type ServerHandlers } from '../src/app-server.ts'
import { CodexSession, type CodexSessionDeps, type StepRequest } from '../src/codex-session.ts'
import { codexCommand } from '../src/commands.ts'
import { initialNativeState } from '../src/native-state.ts'
import type { NativeItem, RpcId } from '../src/protocol.ts'

const THREAD = 'fixture-thread'
const MODEL = 'fixture-model'
const CWD = 'C:/fixture'
const LATE_MS = 20_000
const DEADLINE_MS = 25_000
const CANCEL_GRACE_MS = 100
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const ATTACHMENT = { attachmentId: AttachmentId('persisted-image'), mediaType: 'image/png' as const, bytes: PNG.length, width: 1, height: 1 }
type ItemsView = 'notLoaded' | 'summary' | 'full'

function runItem(id = 'cmd', fields: Record<string, unknown> = {}): NativeItem {
  return { type: 'commandExecution', id, command: `fixture ${id}`, cwd: CWD, status: 'inProgress',
    aggregatedOutput: null, exitCode: null, processId: null, durationMs: null, pluginId: null,
    scriptPath: null, source: 'agent', commandActions: [], ...fields }
}
function doneItem(stdout: string, id = 'cmd'): NativeItem {
  return runItem(id, { status: 'completed', exitCode: 0, aggregatedOutput: stdout, durationMs: 10 })
}
function message(text: string, id = 'answer'): NativeItem {
  return { type: 'agentMessage', id, text, phase: null, memoryCitation: null, delivery: null }
}
function imageItem(): NativeItem {
  return { type: 'imageGeneration', id: 'image', status: 'completed', failure: null, generationId: null,
    revisedPrompt: null, result: PNG.toString('base64') }
}

// Only the app-server boundary is faked. Neither command nor image bytes ever reach a process or disk.
class FakeServer implements AppServer {
  readonly calls: { method: string; params: Record<string, unknown> }[] = []
  readonly unexpected: string[] = []
  readonly answers: { id: RpcId; result?: unknown; rejected?: string }[] = []
  readonly childHistory = new Map<string, { id: string; status: 'completed' }[]>()
  private readonly incoming = new Set<RpcId>()
  private readonly deferredStarts = new Map<number, PromiseWithResolvers<string>>()
  private settingsAck?: PromiseWithResolvers<void>
  turnCount = 0
  closed = false

  constructor(private readonly handlers: ServerHandlers) {}

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params })
    switch (method) {
      case 'initialize': return { userAgent: 'fixture' }
      case 'account/read': return { account: { type: 'chatgpt' } }
      case 'windowsSandbox/readiness': return { status: 'ready' }
      case 'thread/start': return { thread: { id: THREAD }, model: MODEL, reasoningEffort: 'medium' }
      case 'thread/goal/get': return { goal: null }
      case 'model/list': return { data: [{ model: MODEL, inputModalities: ['text', 'image'] }], nextCursor: null }
      case 'turn/start': {
        const index = ++this.turnCount
        const id = await (this.deferredStarts.get(index)?.promise ?? `turn${index}`)
        this.deferredStarts.delete(index)
        return { turn: { id, status: 'inProgress', items: [], itemsView: 'notLoaded' } }
      }
      case 'turn/steer': return { turnId: params.expectedTurnId }
      case 'turn/interrupt': return {} // Acknowledge only: a terminal notification must still be injected by the test.
      case 'thread/settings/update': await this.settingsAck?.promise; return {}
      case 'thread/read': {
        const id = String(params.threadId)
        return { thread: this.childHistory.has(id)
          ? { id, parentThreadId: THREAD, status: { type: 'idle' } }
          : { id: THREAD, turns: [] } }
      }
      case 'thread/turns/list': return { data: this.childHistory.get(String(params.threadId)) ?? [], nextCursor: null }
      case 'thread/list':
      case 'thread/items/list': return { data: [], nextCursor: null }
      case 'thread/items/read': return { data: [] } // No additional evidence exists for these scenarios.
      default: this.unexpected.push(method); throw new RpcError(-32601, `Unexpected fixture RPC: ${method}`)
    }
  }

  notify(method: string, params: Record<string, unknown> = {}): void { this.calls.push({ method, params }) }
  respond(id: RpcId, result: unknown): void {
    if (!this.incoming.delete(id)) this.unexpected.push('response to nonexistent request')
    this.answers.push({ id, result })
  }
  reject(id: RpcId, message: string): void {
    if (!this.incoming.delete(id)) this.unexpected.push('rejection of nonexistent request')
    this.answers.push({ id, rejected: message })
  }
  deferStart(index: number): (id?: string) => void {
    const gate = Promise.withResolvers<string>()
    this.deferredStarts.set(index, gate)
    return (id = `turn${index}`) => gate.resolve(id)
  }
  deferSettings(): () => void {
    const gate = Promise.withResolvers<void>()
    this.settingsAck = gate
    return () => gate.resolve()
  }
  async close(): Promise<void> {
    this.closed = true
    // A failed assertion before the explicit ACK must not leave the fixture's startup waiter behind.
    for (const [index, gate] of this.deferredStarts) gate.resolve(`turn${index}`)
    this.settingsAck?.resolve()
  }
  emit(method: string, params: Record<string, unknown>): void {
    if (this.closed) throw new Error(`fixture attempted ${method} on a closed connection`)
    this.handlers.notification({ method, params: { threadId: THREAD, ...params } })
  }
  item(turnId: string, phase: 'started' | 'completed', item: NativeItem): void {
    this.emit(`item/${phase}`, { turnId, item })
  }
  turnStarted(turnId: string): void {
    this.emit('turn/started', { turn: { id: turnId, status: 'inProgress', itemsView: 'notLoaded', items: [], error: null } })
  }
  finish(turnId: string, itemsView: ItemsView = 'notLoaded', items: NativeItem[] = [], status: 'completed' | 'interrupted' = 'completed'): void {
    this.emit('turn/completed', { turn: { id: turnId, status, itemsView, items, error: null } })
  }
  approval(id: RpcId, turnId: string, itemId: string): void {
    this.incoming.add(id)
    this.handlers.request({ id, method: 'item/commandExecution/requestApproval',
      params: { threadId: THREAD, turnId, itemId, command: `fixture ${itemId}`, cwd: CWD } })
  }
  disconnect(error: Error): void { this.handlers.failure(error) }
  params(method: string): Record<string, unknown>[] {
    return this.calls.filter(call => call.method === method).map(call => call.params)
  }
}

type Settlement<T> = { state: 'fulfilled'; value: T } | { state: 'rejected'; error: unknown }
function observe<T>(promise: Promise<T>) {
  let result: Settlement<T> | undefined
  void promise.then(value => { result = { state: 'fulfilled', value } }, error => { result = { state: 'rejected', error } })
  return { get result() { return result } }
}
type Observed<T> = ReturnType<typeof observe<T>>
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

async function fulfilled<T>(observed: Observed<T>, why: string): Promise<T> {
  await tick()
  const result = observed.result
  if (result?.state !== 'fulfilled') {
    throw new Error(`${why}: ${result ? errorText(result.error) : 'still pending at the observed instant'}`)
  }
  return result.value
}
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
const toolCalls = (chunks: StreamChunk[]) => chunks.filter(chunk => chunk.type === 'tool-call-delta')
const answerText = (chunks: StreamChunk[]) => chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
function expectStop(chunks: StreamChunk[], turnId: string) {
  expect(toolCalls(chunks), 'a settled turn must not emit another mirror').toEqual([])
  expect(chunks.filter(chunk => chunk.type === 'finish')).toEqual([
    expect.objectContaining({ reason: { kind: 'stop' }, replayState: { response: expect.objectContaining({ codexSessionId: THREAD, codexTurnId: turnId }) } }),
  ])
}
function request(signal: AbortSignal, prompt?: string): StepRequest {
  const user = prompt === undefined ? undefined : createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })
  return { signal, model: 'default', messages: user ? [{ ...user, role: 'user' }] : [], currentTurnMessageIds: new Set(user ? [user.id] : []) }
}

const sessions: CodexSession[] = []
const controllers: AbortController[] = []
const peers: FakeServer[] = []
let ownerCount = 0
beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00.000Z') }) })
afterEach(async () => {
  try {
    // Dispose before checking: do not clear timers or abort the reader from the test to mask a leak.
    for (const session of sessions.splice(0)) await session.dispose()
    await tick()
    for (const controller of controllers) expect.soft(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    for (const peer of peers) {
      expect.soft(peer.unexpected, 'fake app-server received an unhandled RPC').toEqual([])
      expect.soft(peer.closed, 'transport is closed by session disposal').toBe(true)
    }
    expect.soft(vi.getTimerCount(), 'fake-clock timers remaining after session disposal').toBe(0)
  } finally {
    controllers.length = 0
    peers.length = 0
    vi.useRealTimers()
  }
})

function controller() {
  const value = new AbortController()
  controllers.push(value)
  return value
}
function fixture(imageStore?: CodexSessionDeps['imageStore'], access: Partial<Pick<CodexSessionDeps, 'policy' | 'isCurrent'>> = {}) {
  let peer: FakeServer | undefined
  const startServer = vi.fn((handlers: ServerHandlers) => {
    peer = new FakeServer(handlers)
    peers.push(peer)
    return peer
  })
  const session = new CodexSession({
    dshSessionId: `fixture-owner-${++ownerCount}`, cwd: CWD, provider: 'codex', nativeState: initialNativeState(),
    after: Promise.resolve(), sentMessageIds: new Set(), cancelGraceMs: CANCEL_GRACE_MS, startServer, imageStore,
    policy: () => ({}), ...access, readImage: async () => { throw new Error('fixture has no input image') },
    onModels: vi.fn(), onContextWindow: vi.fn(), publishNativeState: vi.fn(), warn: vi.fn(),
    askQuestion: async () => { throw new Error('fixture has no questions') },
  })
  sessions.push(session)
  function step(prompt?: string, reader = controller()) {
    return observe(collect(session.stream(request(reader.signal, prompt))))
  }
  return {
    session, startServer, step,
    get server() {
      if (peer === undefined) throw new Error('fixture did not start the app-server')
      return peer
    },
  }
}
type Fixture = ReturnType<typeof fixture>

async function open(f: Fixture, prompt: string, turnId = 'turn1') {
  const step = f.step(prompt)
  await tick()
  expect(f.session.checkpoint?.codexTurnId, 'turn/start acknowledgement must be observed before injecting items').toBe(turnId)
  expect(f.server.params('turn/start').at(-1)).toMatchObject({ threadId: THREAD, input: [{ type: 'text', text: prompt, text_elements: [] }] })
  expect(step.result, 'turn is still active before its notifications').toBeUndefined()
  return step
}

async function mirror(f: Fixture, step: Observed<StreamChunk[]>, turnId: string) {
  const chunks = await fulfilled(step, `expected a tool-call step for ${turnId}`)
  const calls = toolCalls(chunks)
  expect(calls, 'exactly one emitted mirror tool call').toHaveLength(1)
  const call = calls[0]!
  expect(call.name).toBe('codex_tool')
  expect(call.id).toEqual(expect.any(String))
  expect(call.id).not.toBe('')
  expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'tool-calls' }, replayState: { response: { codexTurnId: turnId } } })
  const reader = controller()
  const ask = vi.fn(async () => { throw new Error('unexpected mirror approval') })
  const outcome = observe(f.session.waitForTool(call.id, ask, reader.signal))
  return { callId: call.id, reader, ask, outcome }
}
type Mirror = Awaited<ReturnType<typeof mirror>>

async function beginCommand(f: Fixture, id = 'cmd', prompt = 'start command') {
  const step = await open(f, prompt)
  f.server.item('turn1', 'started', runItem(id))
  const tool = await mirror(f, step, 'turn1')
  expect(tool.outcome.result, 'a start notification is not a result').toBeUndefined()
  return tool
}

function expectReleased(tool: Mirror) {
  expect(tool.ask).not.toHaveBeenCalled()
  expect(getEventListeners(tool.reader.signal, 'abort'), 'settled mirror retained an abort listener').toHaveLength(0)
}
function expectRpc(f: Fixture, starts: number, steers = 0) {
  expect(f.startServer).toHaveBeenCalledTimes(1)
  expect(f.server.params('thread/start')).toHaveLength(1)
  expect(f.server.params('turn/start')).toHaveLength(starts)
  expect(f.server.params('turn/steer')).toHaveLength(steers)
  expect(f.server.params('turn/interrupt'), 'natural completion and old waiters must not interrupt a turn').toEqual([])
  expect(f.server.closed, 'settlement must not stop the app-server').toBe(false)
}
function expectUnknown(result: Mirror['outcome']['result']) {
  expect(result, 'both missing results must settle at the shared deadline').toBeDefined()
  if (!result) return
  if (result.state === 'fulfilled') expect(result.value.isError, 'unknown must not be a successful tool result').toBe(true)
  const detail = result.state === 'fulfilled' ? result.value.text : errorText(result.error)
  expect(detail).toMatch(/结果未知|结果不明|无法(?:确认|核实)|unknown|unconfirmed|unverified|not known|could not confirm/iu)
  expect(detail).toMatch(/核查|核对|查证|核实|检查|验证|verify|check|inspect/iu)
}
async function finishStep(f: Fixture, turnId: string) {
  const chunks = await fulfilled(f.step(), `host stop for ${turnId}`)
  expectStop(chunks, turnId)
}

async function pendingSecond(f: Fixture, reader?: AbortController) {
  const acknowledge = f.server.deferStart(2)
  const step = f.step('second submission', reader)
  await tick()
  expect(f.server.params('turn/start')).toHaveLength(2)
  expect(f.server.params('turn/start').at(-1)).toMatchObject({ threadId: THREAD, input: [{ type: 'text', text: 'second submission', text_elements: [] }] })
  expect(step.result, 'fixture must hold the second turn/start response').toBeUndefined()
  return { acknowledge, step }
}

async function command(f: Fixture, rawInput: string) {
  const definition = codexCommand({ state: () => f.session.state, resolve: () => f.session, rename: () => '' })
  // These local read-only command branches need no host Agent or journal implementation.
  return definition.handler({ rawInput, agent: {}, signal: controller().signal, attachments: [] } as unknown as Parameters<typeof definition.handler>[0])
}

function progressFor(f: Fixture, turnId: string, itemId: string) {
  return Object.values(f.session.state.tools).filter(tool => tool.turnId === turnId && tool.itemId === itemId)
}

describe('native Codex tool result settlement', () => {
  it.each([false, true])('%s: early completion settles before turn end; duplicate evidence creates no second mirror', async repeat => {
    const f = fixture(), tool = await beginCommand(f)
    const result = doneItem('early stdout')
    f.server.item('turn1', 'completed', result)
    expect(await fulfilled(tool.outcome, 'early completion before turn/completed')).toMatchObject({ text: 'early stdout', isError: false })
    expectReleased(tool)
    if (repeat) f.server.item('turn1', 'completed', result)
    f.server.finish('turn1', repeat ? 'full' : 'notLoaded', repeat ? [result] : [])
    if (repeat) {
      f.server.finish('turn1', 'full', [result])
      f.server.item('turn1', 'completed', result)
    }
    await finishStep(f, 'turn1')
    if (repeat) await finishStep(f, 'turn1') // Idle polling must not expose a further mirror either.
    expectRpc(f, 1)
  })

  it('S02: a completion 20 seconds after turn end settles from its own evidence without replay', async () => {
    const f = fixture(), tool = await beginCommand(f)
    await f.session.steer('steer-20s', 'continue the same operation')
    expect(f.server.params('turn/steer')).toEqual([expect.objectContaining({ expectedTurnId: 'turn1', clientUserMessageId: 'steer-20s' })])
    f.server.finish('turn1')
    await finishStep(f, 'turn1') // Native finish is independent of the old tool waiter.
    await tick(LATE_MS)
    expect.soft(tool.outcome.result, 'turn end is not a missing-result verdict at +20 s').toBeUndefined()
    f.server.item('turn1', 'completed', doneItem('真实迟到结果'))
    expect(await fulfilled(tool.outcome, 'late native stdout')).toMatchObject({ text: '真实迟到结果', isError: false })
    expectReleased(tool)
    await finishStep(f, 'turn1')
    expectRpc(f, 1, 1)
  })

  it('MISSING: two staggered operations share the original +25 s deadline and do not replay', async () => {
    const f = fixture(), first = await beginCommand(f, 'first')
    await tick(8_000)
    const step = f.step()
    f.server.item('turn1', 'started', runItem('second'))
    const second = await mirror(f, step, 'turn1')
    await tick(30_000)
    for (const tool of [first, second]) expect(tool.outcome.result, 'deadline must not start while the native turn is active').toBeUndefined()

    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    const independent = fixture(), otherStep = await open(independent, 'independent session')
    independent.server.finish('turn1', 'full', [message('independent result')])
    // A separate session using the same fake thread id must reach its own finish promptly.
    expectStop(await fulfilled(otherStep, 'independent session while first waits'), 'turn1')
    expectRpc(independent, 1)

    await tick(12_000)
    f.server.finish('turn1') // Retransmission cannot restart the deadline.
    await tick(DEADLINE_MS - 12_000 - 1)
    for (const tool of [first, second]) expect.soft(tool.outcome.result, 'no verdict at the original +24,999 ms').toBeUndefined()
    await tick(1)
    for (const tool of [first, second]) {
      expectUnknown(tool.outcome.result)
      expectReleased(tool)
    }
    expect(Object.values(f.session.state.tools).some(tool => tool.turnId === 'turn1' && tool.status === 'completed')).toBe(false)
    expectRpc(f, 1)
    expect(vi.getTimerCount(), 'no settlement timer or poll after the shared deadline').toBe(0)
  })

  it('W02: full terminal snapshot alone settles an already emitted mirror', async () => {
    const f = fixture(), tool = await beginCommand(f)
    f.server.finish('turn1', 'full', [doneItem('snapshot stdout')])
    expect(await fulfilled(tool.outcome, 'full terminal command result without item/completed')).toMatchObject({ text: 'snapshot stdout', isError: false })
    expectReleased(tool)
    await finishStep(f, 'turn1')
    expectRpc(f, 1)
  })

  it('full terminal snapshot creates exactly one mirror even without item/started', async () => {
    const f = fixture(), step = await open(f, 'terminal-only command')
    const result = doneItem('snapshot creates a mirror')
    f.server.finish('turn1', 'full', [result])
    const tool = await mirror(f, step, 'turn1')
    expect(await fulfilled(tool.outcome, 'terminal-only mirror result')).toMatchObject({ text: 'snapshot creates a mirror', isError: false })
    f.server.item('turn1', 'completed', result)
    await finishStep(f, 'turn1')
    expectReleased(tool)
    expectRpc(f, 1)
  })

  it.each([
    ['summary', doneItem('summary is not authoritative')],
    ['full', runItem('cmd', { aggregatedOutput: 'still running' })],
  ] as const)('%s snapshot with incomplete evidence cannot settle a command', async (view, item) => {
    const f = fixture(), tool = await beginCommand(f)
    f.server.finish('turn1', view, [item])
    await finishStep(f, 'turn1')
    await tick(4_000)
    expect.soft(tool.outcome.result, 'snapshot does not establish a terminal command result').toBeUndefined()
    f.server.item('turn1', 'completed', doneItem('actual completion'))
    expect(await fulfilled(tool.outcome, 'verified native result')).toMatchObject({ text: 'actual completion', isError: false })
    expectReleased(tool)
    expectRpc(f, 1)
  })

  it.each(['', '完整'])('W06: full terminal answer appears once (previous delta: %j)', async prefix => {
    const f = fixture(), step = await open(f, 'final text from snapshot')
    if (prefix) f.server.emit('item/agentMessage/delta', { turnId: 'turn1', itemId: 'answer', delta: prefix })
    const final = message('完整终稿')
    f.server.finish('turn1', 'full', [final])
    f.server.finish('turn1', 'full', [final])
    const chunks = await fulfilled(step, 'answer and finish for terminal snapshot')
    expect(answerText(chunks)).toBe('完整终稿')
    expectStop(chunks, 'turn1')
    const trailing = await fulfilled(f.step(), 'idle after duplicate terminal snapshot')
    expect(answerText(trailing)).toBe('')
    expectStop(trailing, 'turn1')
    expectRpc(f, 1)
  })

  async function pendingImage() {
    const storage = Promise.withResolvers<typeof ATTACHMENT>()
    const save = vi.fn(() => storage.promise)
    const f = fixture(() => ({ maxBytes: 1024, save }))
    const step = await open(f, 'first turn has image')
    const item = imageItem()
    f.server.item('turn1', 'completed', item)
    const tool = await mirror(f, step, 'turn1')
    expect(save).toHaveBeenCalledExactlyOnceWith({ data: PNG, mediaType: 'image/png', name: expect.any(String) })
    expect(tool.outcome.result).toBeUndefined()
    f.server.item('turn1', 'completed', item)
    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    return { f, tool, save, release: () => storage.resolve(ATTACHMENT) }
  }

  it('T09: image storage completes against the original mirror while the next turn is active', async () => {
    const { f, tool, save, release } = await pendingImage()
    const next = await open(f, 'next turn is unrelated', 'turn2')
    expect(tool.outcome.result).toBeUndefined()
    f.server.item('turn1', 'completed', imageItem())
    release()
    expect(await fulfilled(tool.outcome, 'original image result while turn2 is still active')).toMatchObject({ isError: false, images: [ATTACHMENT] })
    expect(save).toHaveBeenCalledOnce()
    expectReleased(tool)
    expect(next.result, 'old image must not become a tool call in turn2').toBeUndefined()
    f.server.finish('turn2')
    expectStop(await fulfilled(next, 'next turn stop'), 'turn2')
    expectRpc(f, 2)
  })

  it('cancelling an old image waiter releases it without interrupting or replacing the new turn', async () => {
    const { f, tool: old, release } = await pendingImage()
    const next = await open(f, 'new turn must remain active', 'turn2')
    f.server.item('turn2', 'started', runItem('new-command'))
    const current = await mirror(f, next, 'turn2')
    expect(old.outcome.result, 'old waiter is still live before its cancellation').toBeUndefined()
    old.reader.abort(new Error('cancel only the old mirror waiter'))
    await tick()
    expectRpc(f, 2)
    const cancellation = old.outcome.result
    expect(cancellation?.state === 'rejected' || (cancellation?.state === 'fulfilled' && cancellation.value.isError), 'cancelled reader released promptly').toBe(true)
    expectReleased(old)
    expect(current.outcome.result, 'old cancellation must not cancel the new tool').toBeUndefined()
    release()
    f.server.item('turn2', 'completed', doneItem('new command stdout', 'new-command'))
    f.server.finish('turn2')
    expect(await fulfilled(current.outcome, 'new mirror outcome after old reader cancellation')).toMatchObject({ text: 'new command stdout', isError: false })
    expectReleased(current)
    await finishStep(f, 'turn2')
    expectRpc(f, 2)
  })

  it('same native item id in two turns produces two distinct mirrors with isolated late results', async () => {
    const f = fixture(), old = await beginCommand(f, 'same:id')
    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    const next = await open(f, 'reused native item id', 'turn2')
    f.server.item('turn2', 'started', runItem('same:id'))
    const current = await mirror(f, next, 'turn2')
    expect.soft(current.callId, 'host mirror id must distinguish turn ownership').not.toBe(old.callId)
    f.server.item('turn1', 'completed', doneItem('old stdout', 'same:id'))
    await tick()
    expect.soft(current.outcome.result, 'turn1 completion must not settle turn2 lookup').toBeUndefined()
    f.server.item('turn2', 'completed', doneItem('current stdout', 'same:id'))
    f.server.finish('turn2')
    expect(await fulfilled(current.outcome, 'second result for reused id')).toMatchObject({ text: 'current stdout', isError: false })
    expect(await fulfilled(old.outcome, 'old waiter retained for reused id')).toMatchObject({ text: 'old stdout', isError: false })
    expectReleased(old)
    expectReleased(current)
    await finishStep(f, 'turn2')
    expectRpc(f, 2)
  })
})

describe('native Codex turn identity before its acknowledgement', () => {
  it('S04: routes a registered old completion and buffers current tool events without admitting an unknown old tool', async () => {
    const f = fixture(), old = await beginCommand(f, 'registered-old')
    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    const next = await pendingSecond(f)
    f.server.item('turn1', 'completed', doneItem('registered old result', 'registered-old'))
    f.server.item('turn1', 'completed', doneItem('unregistered stale result', 'stale-command'))
    f.server.turnStarted('turn2')
    f.server.item('turn2', 'started', runItem('current-command'))
    f.server.item('turn2', 'completed', doneItem('current result buffered before ACK', 'current-command'))
    await tick()
    expect.soft(old.outcome.result, 'known old result settles even while turn2 ACK is withheld').toMatchObject({ state: 'fulfilled', value: { text: 'registered old result', isError: false } })
    expect.soft(progressFor(f, 'turn2', 'current-command'), 'candidate events must not update progress before ACK').toEqual([])
    expect.soft(progressFor(f, 'turn1', 'stale-command'), 'unregistered old completion must not enter the progress projection').toEqual([])
    expect(next.step.result).toBeUndefined()
    next.acknowledge()
    const current = await mirror(f, next.step, 'turn2')
    expect(await fulfilled(current.outcome, 'only the accepted turn2 mirror is emitted')).toMatchObject({ text: 'current result buffered before ACK', isError: false })
    expectReleased(current)
    expectReleased(old)
    f.server.finish('turn2')
    await finishStep(f, 'turn2')
    expectRpc(f, 2)
  })

  it('S05: a duplicated old turn terminal before the ACK does not finish or stop the next turn', async () => {
    const f = fixture(), first = await open(f, 'first user turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'turn1 finishes before the second submission'), 'turn1')
    const next = await pendingSecond(f)
    f.server.finish('turn1', 'full', [message('obsolete final answer')])
    next.acknowledge()
    await tick()
    expect.soft(next.step.result, 'the duplicate terminal is not a finish for turn2').toBeUndefined()
    f.server.turnStarted('turn2')
    f.server.item('turn2', 'completed', message('current answer'))
    f.server.finish('turn2')
    expect.soft(f.server.params('turn/interrupt'), 'old terminal did not trigger a stop of turn2').toEqual([])
    const chunks = await fulfilled(next.step, 'turn2 accepts its own final answer')
    expect.soft(answerText(chunks)).toBe('current answer')
    expectStop(chunks, 'turn2')
    expectRpc(f, 2)
  })

  it('A04: stale parent activity is ignored while verified current child activity waits for ACK', async () => {
    const f = fixture(), first = await open(f, 'first parent turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'turn1 closes'), 'turn1')
    const next = await pendingSecond(f)
    const activity = (id: string, kind: 'started' | 'completed'): NativeItem => ({
      type: 'subAgentActivity', id: `activity-${id}-${kind}`, kind, agentThreadId: id,
      agentPath: id, model: null, reasoningEffort: null,
    })
    f.server.childHistory.set('old-child', [{ id: 'old-child-turn', status: 'completed' }])
    f.server.childHistory.set('new-child', [{ id: 'new-child-turn', status: 'completed' }])
    f.server.item('turn1', 'completed', activity('old-child', 'started'))
    expect.soft(f.session.state.agents['old-child'], 'stale parent start must not register a child').toBeUndefined()
    f.server.item('turn1', 'completed', activity('old-child', 'completed'))
    f.server.turnStarted('turn2')
    f.server.item('turn2', 'completed', activity('new-child', 'completed'))
    expect.soft(f.session.state.agents['new-child'], 'child activity must wait for turn2 ACK').toBeUndefined()
    next.acknowledge()
    await tick()
    expect.soft(f.session.state.agents['old-child']).toBeUndefined()
    expect(f.session.state.agents['new-child']).toMatchObject({ status: 'completed', parentThreadId: THREAD })
    f.server.finish('turn2')
    expectStop(await fulfilled(next.step, 'child records are not mirror cards'), 'turn2')
    expectRpc(f, 2)
  })

  it('B11: stale progress before ACK is ignored and the reused native id records current progress', async () => {
    const f = fixture(), old = await beginCommand(f, 'shared')
    f.server.item('turn1', 'completed', doneItem('first stdout', 'shared'))
    expect(await fulfilled(old.outcome, 'old result')).toMatchObject({ text: 'first stdout', isError: false })
    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    const next = await pendingSecond(f)
    f.server.emit('item/commandExecution/outputDelta', { turnId: 'turn1', itemId: 'unknown-old-progress', delta: 'stale progress' })
    f.server.turnStarted('turn2')
    f.server.item('turn2', 'started', runItem('shared'))
    f.server.emit('item/commandExecution/outputDelta', { turnId: 'turn2', itemId: 'shared', delta: 'current streaming stdout' })
    expect.soft(progressFor(f, 'turn1', 'unknown-old-progress')).toEqual([])
    expect.soft(progressFor(f, 'turn2', 'shared'), 'progress must wait for the authoritative turn ID').toEqual([])
    next.acknowledge()
    const current = await mirror(f, next.step, 'turn2')
    expect.soft(current.callId).not.toBe(old.callId)
    expect.soft(progressFor(f, 'turn2', 'shared')).toEqual([expect.objectContaining({ status: 'inProgress', output: 'current streaming stdout' })])
    f.server.item('turn2', 'completed', doneItem('second stdout', 'shared'))
    expect(await fulfilled(current.outcome, 'new result')).toMatchObject({ text: 'second stdout', isError: false })
    expect(progressFor(f, 'turn2', 'shared')).toEqual([expect.objectContaining({ status: 'completed', output: 'second stdout' })])
    expect(await command(f, 'progress shared')).toMatchObject({ kind: 'success', text: expect.stringContaining('second stdout') })
    expectReleased(current)
    expectReleased(old)
    f.server.finish('turn2')
    await finishStep(f, 'turn2')
    expectRpc(f, 2)
  })

  it('rejects an approval for the old turn while the new turn has no ACK without showing the old request', async () => {
    const f = fixture(), first = await open(f, 'first user turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'previous turn closed'), 'turn1')
    const next = await pendingSecond(f)
    f.server.approval('stale-approval', 'turn1', 'old-approval-item')
    f.server.turnStarted('turn2')
    next.acknowledge()
    await tick()
    let answers = f.server.answers.filter(answer => answer.id === 'stale-approval')
    expect.soft(answers, 'old approval should be answered once without a host permission decision').toHaveLength(1)
    expect.soft(next.step.result, 'old approval must not become a new card').toBeUndefined()
    f.server.item('turn2', 'completed', message('still running normally'))
    f.server.finish('turn2')
    answers = f.server.answers.filter(answer => answer.id === 'stale-approval')
    expect.soft(answers).toHaveLength(1)
    const rejected = answers[0]
    expect.soft(rejected?.rejected !== undefined || ['cancel', 'decline'].some(decision => (rejected?.result as { decision?: string } | undefined)?.decision === decision)).toBe(true)
    const chunks = await fulfilled(next.step, 'new turn unaffected by old approval')
    expect.soft(answerText(chunks)).toBe('still running normally')
    expectStop(chunks, 'turn2')
    expectRpc(f, 2)
  })

  it('diagnoses conflicting turn/started and ACK identities without projecting the candidate or stopping either turn', async () => {
    const f = fixture(), first = await open(f, 'first user turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'previous turn closed'), 'turn1')
    const next = await pendingSecond(f)
    f.server.turnStarted('conflicting-candidate')
    f.server.item('conflicting-candidate', 'completed', message('candidate must not leak'))
    next.acknowledge('turn2')
    await tick()
    if (!f.server.closed) {
      f.server.item('turn2', 'completed', message('verified second answer'))
      f.server.finish('turn2')
    }
    await tick()
    const diagnostic = await command(f, 'diagnostics')
    expect.soft(diagnostic).toMatchObject({ kind: 'success', text: expect.stringMatching(/冲突|不一致|不匹配|mismatch|conflict/iu) })
    expect.soft(f.session.checkpoint?.codexTurnId, 'unconfirmed candidate is not a replay identity').not.toBe('conflicting-candidate')
    expect.soft(next.step.result, 'recovery or explicit unresolved diagnosis is bounded').toBeDefined()
    if (next.step.result?.state === 'fulfilled') {
      const chunks = next.step.result.value
      expect.soft(answerText(chunks)).not.toContain('candidate must not leak')
      expect.soft(toolCalls(chunks)).toEqual([])
      const finish = chunks.find(chunk => chunk.type === 'finish')
      if (finish?.reason.kind === 'stop') {
        expect.soft(answerText(chunks)).toBe('verified second answer')
        expectStop(chunks, 'turn2')
      } else expect(finish?.reason.kind).toBe('error')
    }
    expect(f.server.params('turn/interrupt')).toEqual([])
    expect(f.server.params('turn/start')).toHaveLength(2)
  })

  it('T06: cancel before ACK stops only the confirmed turn, exactly once across notice and response', async () => {
    const f = fixture(), first = await open(f, 'first user turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'previous turn closed'), 'turn1')
    const reader = controller(), next = await pendingSecond(f, reader)
    reader.abort(new Error('cancel startup'))
    await tick()
    expect.soft(f.server.params('turn/interrupt')).toEqual([])
    f.server.turnStarted('turn2')
    await tick()
    expect.soft(f.server.params('turn/interrupt'), 'the candidate notification is not verified ownership').toEqual([])
    next.acknowledge()
    await tick()
    const expected = [{ threadId: THREAD, turnId: 'turn2' }]
    expect.soft(f.server.params('turn/interrupt')).toEqual(expected)
    f.server.finish('turn2', 'notLoaded', [], 'interrupted')
    const chunks = await fulfilled(next.step, 'cancelled host stream releases')
    expect(toolCalls(chunks)).toEqual([])
    expect(chunks.filter(chunk => chunk.type === 'finish')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ kind: 'aborted' }) })])
    expect(f.server.params('turn/interrupt')).toEqual(expected)
    expect(f.server.params('turn/start')).toHaveLength(2)
    expect(getEventListeners(reader.signal, 'abort')).toHaveLength(0)
  })
})

describe('native Codex result corrections', () => {
  it('updates /codex progress with a verified old result after deadline without emitting another mirror', async () => {
    const f = fixture(), old = await beginCommand(f, 'expired-item')
    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    await tick(DEADLINE_MS)
    expect.soft(old.outcome.result).toBeDefined()
    if (old.outcome.result?.state === 'fulfilled') expect(old.outcome.result.value.isError).toBe(true)
    const before = await command(f, 'progress expired-item')
    expect(before).toMatchObject({ kind: 'success', text: expect.not.stringContaining('verified old stdout') })
    const next = await open(f, 'unrelated second user turn', 'turn2')
    f.server.item('wrong-turn', 'completed', doneItem('unverified stdout', 'expired-item'))
    const late = doneItem('verified old stdout', 'expired-item')
    f.server.item('turn1', 'completed', late)
    f.server.item('turn1', 'completed', late)
    await tick()
    const corrected = await command(f, 'progress expired-item')
    expect.soft(corrected).toMatchObject({ kind: 'success', text: expect.stringContaining('verified old stdout') })
    // Whole-line comparison avoids the verified marker being a substring of the wrong output.
    if (corrected.kind === 'success') expect(corrected.text?.split('\n') ?? []).not.toContain('unverified stdout')
    expect.soft(progressFor(f, 'turn1', 'expired-item')).toEqual([expect.objectContaining({ status: 'completed', output: 'verified old stdout' })])
    expect(progressFor(f, 'turn2', 'expired-item')).toEqual([])
    expectReleased(old)
    f.server.finish('turn2')
    expectStop(await fulfilled(next, 'late correction does not introduce a turn2 mirror'), 'turn2')
    expectRpc(f, 2)
  })

  it('reports conflicting terminal evidence as unknown without rewriting the already returned early result', async () => {
    const f = fixture(), first = await beginCommand(f, 'conflicting-item')
    f.server.item('turn1', 'completed', doneItem('first verified stdout', 'conflicting-item'))
    expect(await fulfilled(first.outcome, 'early evidence released before terminal snapshot')).toMatchObject({ text: 'first verified stdout', isError: false })
    const conflict = runItem('conflicting-item', { status: 'failed', exitCode: 7, aggregatedOutput: 'conflicting stdout' })
    f.server.finish('turn1', 'full', [conflict])
    await finishStep(f, 'turn1')
    const reader = controller()
    const lookup = observe(f.session.waitForTool(first.callId, first.ask, reader.signal))
    await tick()
    expectUnknown(lookup.result)
    expect(first.outcome.result).toMatchObject({ state: 'fulfilled', value: { text: 'first verified stdout', isError: false } })
    expectReleased(first)
    expect(getEventListeners(reader.signal, 'abort')).toHaveLength(0)
    expectRpc(f, 1)
  })
})

describe('native Codex cancellation versus tool execution evidence', () => {
  it.each(['before-turn-terminal', 'only-full-snapshot', 'after-turn-terminal', 'no-tool-terminal'] as const)(
    '%s: an interrupt acknowledgement cannot settle the already displayed command', async timing => {
      const f = fixture(), tool = await beginCommand(f, 'cancelled-tool')
      const expectedInterrupt = [{ threadId: THREAD, turnId: 'turn1' }]
      tool.reader.abort(new Error('reader requested native cancellation'))
      await tick()
      expect(f.server.params('turn/interrupt')).toEqual(expectedInterrupt)
      const released = tool.outcome.result
      expect(released?.state === 'rejected' || (released?.state === 'fulfilled' && released.value.isError), 'cancelled host reader releases without claiming execution success').toBe(true)
      expectReleased(tool)
      const unprovenTerminal = () => progressFor(f, 'turn1', 'cancelled-tool').some(value => ['completed', 'failed', 'interrupted', 'declined'].includes(value.status))
      expect.soft(unprovenTerminal(), 'RPC acknowledgement does not prove the native command stopped or succeeded').toBe(false)

      const result = doneItem('verified command stdout despite later turn interruption', 'cancelled-tool')
      if (timing === 'before-turn-terminal') {
        f.server.item('turn1', 'completed', result)
        expect.soft(progressFor(f, 'turn1', 'cancelled-tool'), 'registered completion is authoritative while cancellation is in flight').toEqual([
          expect.objectContaining({ status: 'completed', output: result.aggregatedOutput }),
        ])
      }
      if (timing === 'only-full-snapshot') f.server.finish('turn1', 'full', [result], 'interrupted')
      else f.server.finish('turn1', 'notLoaded', [], 'interrupted')

      if (timing === 'after-turn-terminal') {
        await tick(LATE_MS)
        expect.soft(unprovenTerminal(), 'an interrupted native turn is not proof of tool termination').toBe(false)
        f.server.item('turn1', 'completed', result)
      } else if (timing === 'no-tool-terminal') {
        await tick(DEADLINE_MS)
      }
      await tick()
      if (timing === 'no-tool-terminal') {
        const status = await command(f, 'progress cancelled-tool')
        expect.soft(unprovenTerminal(), 'missing evidence must not claim command termination').toBe(false)
        expect.soft(status).toMatchObject({ kind: 'success', text: expect.stringMatching(/结果未知|结果不明|无法确认|unknown|unconfirmed|unverified/iu) })
        expect(status).toMatchObject({ kind: 'success', text: expect.stringMatching(/核查|核对|查证|检查|verify|check|inspect/iu) })
      } else {
        expect.soft(progressFor(f, 'turn1', 'cancelled-tool')).toEqual([
          expect.objectContaining({ status: 'completed', output: result.aggregatedOutput }),
        ])
        expect(await command(f, 'progress cancelled-tool')).toMatchObject({ kind: 'success', text: expect.stringContaining(result.aggregatedOutput as string) })
      }
      expect(tool.outcome.result, 'follow-up evidence does not rewrite the frozen cancelled tool reader').toBe(released)
      const next = await open(f, 'next prompt after cancellation', 'turn2')
      f.server.finish('turn2')
      expectStop(await fulfilled(next, 'old cancellation did not replay or mirror the command'), 'turn2')
      expect(f.server.params('turn/interrupt')).toEqual(expectedInterrupt)
      expect(f.server.params('turn/start')).toHaveLength(2)
      expect(f.server.params('turn/steer')).toEqual([])
      expect(f.server.closed).toBe(false)
    },
  )
})

describe('native Codex unverified startup bounds', () => {
  const STARTUP_BYTE_LIMIT = 2 * 1024 * 1024
  const countEvent = (index: number) => ({ turnId: 'turn2', itemId: 'buffered-answer', delta: `#${index};` })
  const byteEvent = () => ({ turnId: 'turn2', itemId: 'buffered-answer', delta: '中'.repeat(16_384) })
  const deltaMethod = 'item/agentMessage/delta'
  const serializedSize = (events: { turnId: string; itemId: string; delta: string }[]) => events.reduce((total, params) => total + Buffer.byteLength(JSON.stringify({ method: deltaMethod, params: { ...params, threadId: THREAD } })), 0)

  it.each([
    { boundary: 'notification count', events: Array.from({ length: 255 }, (_, i) => countEvent(i)) },
    { boundary: 'UTF-8 payload bytes', events: Array.from({ length: 42 }, byteEvent) },
  ])('buffers just under the $boundary limit and replays the accepted turn in order', async ({ events }) => {
    const f = fixture(), first = await open(f, 'first user turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'first turn'), 'turn1')
    const next = await pendingSecond(f)
    expect(events.length).toBeLessThan(256)
    expect(serializedSize(events)).toBeLessThan(STARTUP_BYTE_LIMIT)
    f.server.turnStarted('turn2')
    for (const params of events) f.server.emit(deltaMethod, params)
    await tick()
    expect(next.step.result).toBeUndefined()
    next.acknowledge()
    await tick()
    f.server.finish('turn2')
    const chunks = await fulfilled(next.step, 'accepted buffered turn')
    expectStop(chunks, 'turn2')
    const expected = events.map(({ delta }) => delta).join('')
    const actual = answerText(chunks)
    expect(actual.length, 'all buffered text is delivered').toBe(expected.length)
    expect(actual === expected, 'buffered deltas are delivered exactly once and in order').toBe(true)
    expectRpc(f, 2)
  })

  async function expectSafeRefusal(f: Fixture, next: Awaited<ReturnType<typeof pendingSecond>>, requestId: string, diagnosis: RegExp) {
    await tick()
    const answer = f.server.answers.filter(candidate => candidate.id === requestId)
    expect.soft(answer, 'unverified permission request is answered at most once, without asking the user').toHaveLength(1)
    const reply = answer[0]
    const decision = (reply?.result as { decision?: string } | undefined)?.decision
    expect.soft(reply?.rejected !== undefined || decision === 'cancel' || decision === 'decline', 'unverified approval has a negative response').toBe(true)
    expect.soft(f.server.params('turn/interrupt'), 'there is no verified turn that can be stopped on this path').toEqual([])
    expect.soft(f.server.params('turn/start'), 'ambiguity must not resubmit the same native operation').toHaveLength(2)
    expect.soft(f.server.params('turn/steer')).toEqual([])
    const diagnostic = await command(f, 'diagnostics')
    const result = next.step.result
    const reported = result?.state === 'rejected'
      ? errorText(result.error)
      : result?.value.flatMap(chunk => chunk.type === 'finish' && chunk.reason.kind === 'error' ? [JSON.stringify(chunk.reason)] : []).join('\n') ?? ''
    const diagnosticText = diagnostic.kind === 'success' ? diagnostic.text : ''
    expect.soft(`${diagnosticText}\n${reported}`, 'a refusal must explain the ambiguous startup').toMatch(diagnosis)
    expect.soft(result, 'unsafe startup releases the host stream').toBeDefined()
    if (result?.state === 'fulfilled') {
      expect.soft(toolCalls(result.value)).toEqual([])
      expect.soft(answerText(result.value).length, 'unverified buffered answer is not published').toBe(0)
      expect(result.value.filter(chunk => chunk.type === 'finish')).toEqual([
        expect.objectContaining({ reason: expect.objectContaining({ kind: 'error' }) }),
      ])
    }
  }

  it.each([
    { boundary: 'notification count', events: Array.from({ length: 257 }, (_, i) => countEvent(i)) },
    { boundary: 'UTF-8 payload bytes', events: Array.from({ length: 43 }, byteEvent) },
  ])('fails closed when the pre-ACK queue exceeds the $boundary limit', async ({ boundary, events }) => {
    const f = fixture(), first = await open(f, 'first user turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'first turn'), 'turn1')
    const next = await pendingSecond(f)
    if (boundary === 'notification count') {
      expect(events).toHaveLength(257)
      expect(serializedSize(events)).toBeLessThan(STARTUP_BYTE_LIMIT)
    } else {
      expect(events.length).toBeLessThan(256)
      expect(serializedSize(events)).toBeGreaterThan(STARTUP_BYTE_LIMIT)
      expect(events.reduce((length, event) => length + event.delta.length, 0)).toBeLessThan(STARTUP_BYTE_LIMIT)
    }
    // Receive the request before crossing the boundary so fail-closed transports can answer it.
    f.server.turnStarted('turn2')
    f.server.approval('overloaded-approval', 'turn2', 'unverified-tool')
    for (const params of events) {
      if (f.server.closed) break
      f.server.emit(deltaMethod, params)
    }
    next.acknowledge()
    await tick()
    if (!f.server.closed) f.server.finish('turn2')
    await expectSafeRefusal(f, next, 'overloaded-approval', /容量|超限|超出|超过|上限|overflow|limit|capacity|budget/iu)
  })

  it.each(['', 'turn1'])('does not trust a candidate when the ACK id is missing or already closed (%j)', async invalid => {
    const f = fixture(), first = await open(f, 'first user turn')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'first turn'), 'turn1')
    const next = await pendingSecond(f)
    f.server.turnStarted('turn2')
    f.server.item('turn2', 'completed', message('unconfirmed answer'))
    f.server.approval('unknown-approval', 'turn2', 'unverified-tool')
    next.acknowledge(invalid)
    await tick()
    if (!f.server.closed) f.server.finish('turn2')
    await expectSafeRefusal(f, next, 'unknown-approval', /未知|缺失|回执|不一致|冲突|missing|unknown|mismatch|conflict|did not return a turn id/iu)
    expect(f.session.checkpoint?.codexTurnId, 'unconfirmed candidate cannot become a replay boundary').not.toBe('turn2')
  })
})

describe('native Codex result retention boundaries', () => {
  it('a repeated full terminal only corrects previously registered tools, without an old answer or another card', async () => {
    const f = fixture(), old = await beginCommand(f, 'registered')
    const firstAnswer = f.step()
    f.server.item('turn1', 'completed', message('original visible answer'))
    f.server.finish('turn1')
    const firstChunks = await fulfilled(firstAnswer, 'initial terminal without tools')
    expect(answerText(firstChunks)).toBe('original visible answer')
    expectStop(firstChunks, 'turn1')
    expect(old.outcome.result).toBeUndefined()

    const next = await open(f, 'unrelated second turn', 'turn2')
    f.server.finish('turn1', 'full', [runItem('registered', { aggregatedOutput: 'partial old stdout' })])
    await tick()
    expect.soft(old.outcome.result, 'an inProgress row is not terminal even in the repeated full snapshot').toBeUndefined()
    expect.soft(progressFor(f, 'turn1', 'registered')).toEqual([expect.objectContaining({ status: 'waiting' })])
    const items = [doneItem('registered evidence from repeated terminal', 'registered'),
      doneItem('unregistered old command result', 'unregistered'), message('old answer must not appear again')]
    f.server.finish('turn1', 'full', items)
    f.server.finish('turn1', 'full', items)
    await tick()
    expect.soft(old.outcome.result, 'repeated full snapshot contains the only valid tool evidence').toMatchObject({
      state: 'fulfilled', value: { text: 'registered evidence from repeated terminal', isError: false },
    })
    expect.soft(progressFor(f, 'turn1', 'registered')).toEqual([expect.objectContaining({ status: 'completed', output: 'registered evidence from repeated terminal' })])
    expect(progressFor(f, 'turn1', 'unregistered')).toEqual([])
    expect(next.result).toBeUndefined()
    f.server.item('turn2', 'completed', message('second visible answer'))
    f.server.finish('turn2')
    const nextChunks = await fulfilled(next, 'new turn has no stale tool or old text')
    expect(answerText(nextChunks)).toBe('second visible answer')
    expectStop(nextChunks, 'turn2')
    expectReleased(old)
    expectRpc(f, 2)
  })

  it('on transport loss an already waiting tool becomes explicitly unknown and releases its reader and deadline', async () => {
    const f = fixture(), tool = await beginCommand(f, 'waiting-for-disconnect')
    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    expect(tool.outcome.result).toBeUndefined()
    expect(progressFor(f, 'turn1', 'waiting-for-disconnect')).toEqual([expect.objectContaining({ status: 'waiting' })])
    expect(await command(f, 'progress waiting-for-disconnect')).toMatchObject({ kind: 'success', text: expect.stringMatching(/等待结果|waiting/iu) })

    f.server.disconnect(new Error('fixture transport lost before tool result'))
    await tick()
    expect(f.server.closed).toBe(true)
    expect(tool.outcome.result?.state === 'rejected' || (tool.outcome.result?.state === 'fulfilled' && tool.outcome.result.value.isError), 'lost transport releases reader and cannot claim success').toBe(true)
    expectReleased(tool)
    expect(progressFor(f, 'turn1', 'waiting-for-disconnect')).toEqual([expect.objectContaining({ status: 'unknown' })])
    expect(await command(f, 'progress waiting-for-disconnect')).toMatchObject({ kind: 'success', text: expect.stringMatching(/结果未知|结果不明|无法确认|unknown|unconfirmed/iu) })
    expect(f.server.params('turn/start')).toHaveLength(1)
    expect(f.server.params('turn/interrupt')).toEqual([])
    expect(vi.getTimerCount(), 'disconnect stops the settlement deadline without waiting 25 seconds').toBe(0)
  })

  it('refuses the 129th unresolved tool and approval without throwing or losing the first terminal result', async () => {
    const f = fixture(), first = await beginCommand(f, 'pending-1')
    for (let index = 2; index <= 128; index++) f.server.item('turn1', 'started', runItem(`pending-${index}`))
    expect(Object.values(f.session.state.tools).filter(tool => tool.turnId === 'turn1' && tool.status === 'inProgress')).toHaveLength(128)
    expect(first.outcome.result).toBeUndefined()
    expect.soft(() => f.server.item('turn1', 'started', runItem('pending-129')), 'notification callback returns normally at capacity').not.toThrow()
    expect.soft(() => f.server.approval('over-capacity', 'turn1', 'pending-129'), 'unregistered approval callback returns normally at capacity').not.toThrow()
    await tick()
    const diagnostic = await command(f, 'diagnostics')
    expect.soft(diagnostic).toMatchObject({ kind: 'success', text: expect.stringMatching(/容量|上限|已满|capacity|limit/iu) })
    const answers = f.server.answers.filter(answer => answer.id === 'over-capacity')
    expect.soft(answers, 'server receives one negative response before any user prompt').toHaveLength(1)
    const reply = answers[0], decision = (reply?.result as { decision?: string } | undefined)?.decision
    expect.soft(reply?.rejected !== undefined || decision === 'cancel' || decision === 'decline').toBe(true)
    expect(progressFor(f, 'turn1', 'pending-129')).toEqual([])

    f.server.item('turn1', 'completed', doneItem('protected first native result', 'pending-1'))
    expect(await fulfilled(first.outcome, 'the first admitted command still settles from its own evidence')).toMatchObject({ text: 'protected first native result', isError: false })
    expect(progressFor(f, 'turn1', 'pending-1')).toEqual([expect.objectContaining({ status: 'completed', output: 'protected first native result' })])
    expectReleased(first)
    f.server.finish('turn1', 'notLoaded', [], 'interrupted')
    expect(f.startServer).toHaveBeenCalledTimes(1)
    expect(f.server.params('thread/start')).toHaveLength(1)
    expect(f.server.params('turn/start')).toHaveLength(1)
    expect(f.server.params('turn/steer')).toEqual([])
    expect(f.server.params('turn/interrupt'), 'protective interrupt is sent once and only to the verified active turn').toEqual([{ threadId: THREAD, turnId: 'turn1' }])
    expect(f.server.closed).toBe(false)
  })

  it('a full snapshot can hit capacity without interrupting its already terminal turn', async () => {
    const f = fixture(), first = await beginCommand(f, 'snapshot-pending-1')
    for (let index = 2; index <= 128; index++) f.server.item('turn1', 'started', runItem(`snapshot-pending-${index}`))
    expect(Object.values(f.session.state.tools).filter(tool => tool.turnId === 'turn1' && tool.status === 'inProgress')).toHaveLength(128)
    // Do not free a pending slot inside this snapshot: its only tool was not registered before the limit.
    const unregistered = doneItem('result with no slot at terminal merge', 'snapshot-unregistered')
    expect.soft(() => f.server.finish('turn1', 'full', [unregistered]), 'terminal callback handles the capacity rejection').not.toThrow()
    await tick()
    expect.soft(await command(f, 'diagnostics')).toMatchObject({ kind: 'success', text: expect.stringMatching(/容量|上限|已满|capacity|limit/iu) })
    expect.soft(f.server.params('turn/interrupt'), 'terminal snapshot is already proof the native turn ended').toEqual([])
    expect(progressFor(f, 'turn1', 'snapshot-unregistered')).toEqual([])
    expect.soft(progressFor(f, 'turn1', 'snapshot-pending-1')).toEqual([expect.objectContaining({ status: 'waiting' })])
    f.server.item('turn1', 'completed', doneItem('known result after full at capacity', 'snapshot-pending-1'))
    expect(await fulfilled(first.outcome, 'registered late evidence still settles')).toMatchObject({ text: 'known result after full at capacity', isError: false })
    expectReleased(first)
    expectRpc(f, 1)
  })

  it('reclaims completed receipts across 256 cancelled readers so a 257th turn runs without any additional interrupt', async () => {
    const f = fixture()
    const expected: { threadId: string; turnId: string }[] = []
    for (let index = 1; index <= 256; index++) {
      const turnId = `turn${index}`, itemId = `cancel-${index}`, stdout = `verified completion ${index}`
      const step = await open(f, `cancel prompt ${index}`, turnId)
      f.server.item(turnId, 'started', runItem(itemId))
      const tool = await mirror(f, step, turnId)
      tool.reader.abort(new Error('release this cancelled host reader'))
      await tick()
      const released = tool.outcome.result
      expect(released?.state === 'rejected' || (released?.state === 'fulfilled' && released.value.isError), `reader released for ${turnId}`).toBe(true)
      expectReleased(tool)
      expected.push({ threadId: THREAD, turnId })
      const requests = f.server.params('turn/interrupt')
      expect(requests).toHaveLength(index)
      expect(requests.at(-1)).toEqual(expected.at(-1))
      f.server.finish(turnId, 'full', [doneItem(stdout, itemId)], 'interrupted')
      await tick()
      // Read the public progress view, not waitForTool: a second reader would artificially consume the receipt.
      expect(progressFor(f, turnId, itemId)).toEqual([expect.objectContaining({ status: 'completed', output: stdout })])
      expect(tool.outcome.result).toBe(released)
    }

    const step = await open(f, 'normal request after 256 cancellations', 'turn257')
    f.server.item('turn257', 'started', runItem('fresh-command'))
    const fresh = await mirror(f, step, 'turn257')
    f.server.item('turn257', 'completed', doneItem('normal result in turn 257', 'fresh-command'))
    expect(await fulfilled(fresh.outcome, 'new command was admitted and settled')).toMatchObject({ text: 'normal result in turn 257', isError: false })
    expectReleased(fresh)
    f.server.finish('turn257')
    await finishStep(f, 'turn257')
    expect(f.startServer).toHaveBeenCalledTimes(1)
    expect(f.server.params('thread/start')).toHaveLength(1)
    expect(f.server.params('turn/start')).toHaveLength(257)
    expect(f.server.params('turn/steer')).toEqual([])
    expect(f.server.params('turn/interrupt')).toEqual(expected)
    expect(f.server.closed).toBe(false)
  }, 10_000)

  it('a standalone output delta stays progress-only, becomes unknown on deadline, then accepts faithful late evidence', async () => {
    const f = fixture(), step = await open(f, 'progress-only operation')
    f.server.emit('item/commandExecution/outputDelta', { turnId: 'turn1', itemId: 'standalone-delta', delta: 'partial stdout' })
    await tick()
    expect(step.result, 'a progress delta is not a mirror or the end of a step').toBeUndefined()
    expect(progressFor(f, 'turn1', 'standalone-delta')).toEqual([expect.objectContaining({ status: 'inProgress', output: 'partial stdout' })])
    f.server.finish('turn1')
    expectStop(await fulfilled(step, 'turn1 with progress only'), 'turn1')
    expect.soft(progressFor(f, 'turn1', 'standalone-delta')).toEqual([expect.objectContaining({ status: 'waiting' })])
    await tick(DEADLINE_MS - 1)
    expect.soft(progressFor(f, 'turn1', 'standalone-delta')).toEqual([expect.objectContaining({ status: 'waiting' })])
    await tick(1)
    expect.soft(progressFor(f, 'turn1', 'standalone-delta')).toEqual([expect.objectContaining({ status: 'unknown' })])
    expect.soft(await command(f, 'progress standalone-delta')).toMatchObject({ kind: 'success', text: expect.stringMatching(/结果未知|结果不明|无法确认|unknown/iu) })

    const unrelated = await open(f, 'unrelated second turn', 'turn2')
    const late = doneItem('verified stdout after the progress-only deadline', 'standalone-delta')
    f.server.item('turn1', 'completed', late)
    await tick()
    expect.soft(progressFor(f, 'turn1', 'standalone-delta')).toEqual([expect.objectContaining({ status: 'completed', output: late.aggregatedOutput })])
    expect.soft(await command(f, 'progress standalone-delta')).toMatchObject({ kind: 'success', text: expect.stringContaining(late.aggregatedOutput as string) })
    expect(progressFor(f, 'turn2', 'standalone-delta')).toEqual([])
    expect(unrelated.result).toBeUndefined()
    f.server.finish('turn2')
    expectStop(await fulfilled(unrelated, 'progress correction creates no mirror in turn2'), 'turn2')
    expectRpc(f, 2)
  })
})

describe('native Codex permission update ownership', () => {
  it.each(['abort-stream', 'abandon-turn', 'replaced-session'] as const)('%s while settings ACK is pending cannot restart the interrupted turn', async invalidate => {
    let isCurrent = true
    let policy: Record<string, unknown> = { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' } }
    const f = fixture(undefined, { policy: () => policy, isCurrent: () => isCurrent })
    const reader = controller(), output = f.step('start under original permissions', reader)
    await tick()
    expect(f.session.checkpoint?.codexTurnId).toBe('turn1')
    expect(f.server.params('turn/start')).toEqual([expect.objectContaining(policy)])
    expect(output.result).toBeUndefined()

    const acknowledge = f.server.deferSettings()
    policy = { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
    const update = observe(f.session.refreshPermissions())
    await tick()
    const interrupt = [{ threadId: THREAD, turnId: 'turn1' }]
    expect(f.server.params('turn/interrupt')).toEqual(interrupt)
    expect(f.server.params('thread/settings/update'), 'interrupt ACK is not native termination').toEqual([])

    f.server.finish('turn1', 'notLoaded', [], 'interrupted')
    await tick()
    expect(f.server.params('thread/settings/update')).toEqual([{ threadId: THREAD, ...policy }])
    expect(update.result, 'fixture has withheld the settings response').toBeUndefined()
    expect(output.result, 'original stream is waiting at the permission transition').toBeUndefined()
    if (invalidate === 'abort-stream') reader.abort(new Error('user cancelled while settings ACK was pending'))
    else if (invalidate === 'abandon-turn') f.session.abandonTurn()
    else isCurrent = false
    await tick()
    expect(f.server.params('turn/start')).toHaveLength(1)
    acknowledge()
    await tick()

    expect.soft(f.server.params('turn/start'), 'late settings response must not submit a continuation').toHaveLength(1)
    expect.soft(f.server.params('turn/interrupt'), 'the original interrupt is the only stop request').toEqual(interrupt)
    expect.soft(update.result, 'permission refresh is settled rather than left pending').toBeDefined()
    const result = output.result
    expect.soft(result, 'the original host stream releases after invalidation').toBeDefined()
    if (result?.state === 'fulfilled') {
      expect(toolCalls(result.value)).toEqual([])
      expect(result.value.filter(chunk => chunk.type === 'finish')).toEqual([
        expect.objectContaining({ reason: expect.objectContaining({ kind: expect.stringMatching(/^(aborted|error)$/u) }) }),
      ])
    }
    expect.soft(getEventListeners(reader.signal, 'abort')).toHaveLength(0)
  })

  it('ignores two unknown turn/started notices while idle without an active goal or a new submission', async () => {
    const f = fixture(), first = await open(f, 'last verified prompt')
    f.server.finish('turn1')
    expectStop(await fulfilled(first, 'only verified turn has ended'), 'turn1')
    expect(f.session.state.goal).toBeNull()
    expect(f.session.state.hostGoal).toBeNull()
    f.server.turnStarted('unverified-native-turn')
    await tick()
    f.server.turnStarted('unverified-native-turn')
    await tick()
    expect.soft(f.server.params('turn/interrupt'), 'unverified idle notifications do not authorize a native stop').toEqual([])
    expect(f.session.checkpoint?.codexTurnId).toBe('turn1')
    expect(f.server.params('turn/start')).toHaveLength(1)
    const later = await open(f, 'new explicit user prompt still works', 'turn2')
    f.server.finish('turn2')
    expectStop(await fulfilled(later, 'explicit turn retains ownership'), 'turn2')
    expectRpc(f, 2)
  })
})

describe('native Codex bounded overload and late connector results', () => {
  it('a protective interrupt ACK without a terminal releases blocked waiters but still accepts verified late evidence', async () => {
    const affected = fixture(), first = await beginCommand(affected, 'overload-waiter')
    for (let index = 2; index <= 128; index++) affected.server.item('turn1', 'started', runItem(`overload-${index}`))
    expect(Object.values(affected.session.state.tools).filter(tool => tool.turnId === 'turn1' && tool.status === 'inProgress')).toHaveLength(128)
    const unrelated = fixture(), unrelatedStep = await open(unrelated, 'independent active conversation')

    expect(() => affected.server.item('turn1', 'started', runItem('overload-129'))).not.toThrow()
    await tick()
    const interrupt = [{ threadId: THREAD, turnId: 'turn1' }]
    expect(affected.server.params('turn/interrupt')).toEqual(interrupt)
    expect(first.outcome.result, 'the fake interrupt ACK is not a tool result').toBeUndefined()
    await tick(CANCEL_GRACE_MS - 1)
    expect.soft(first.outcome.result, 'no native terminal arrived during the grace interval').toBeUndefined()
    await tick(1)
    const expired = first.outcome.result
    expect.soft(expired, 'the original mirror reader releases at the end of the grace interval').toBeDefined()
    if (expired) expectUnknown(expired)
    expect.soft(progressFor(affected, 'turn1', 'overload-waiter')).toEqual([expect.objectContaining({ status: 'unknown' })])
    expect.soft(await command(affected, `progress ${first.callId}`)).toMatchObject({ kind: 'success', text: expect.stringMatching(/结果未知|结果不明|无法确认|unknown/iu) })
    expect.soft(getEventListeners(first.reader.signal, 'abort')).toHaveLength(0)
    expect.soft(affected.server.closed, 'verified late evidence must still be accepted on the affected transport').toBe(false)
    expect(unrelatedStep.result).toBeUndefined()
    unrelated.server.item('turn1', 'completed', message('independent conversation continues'))
    unrelated.server.finish('turn1')
    const unrelatedChunks = await fulfilled(unrelatedStep, 'unrelated owner retains its own native transport')
    expect(answerText(unrelatedChunks)).toBe('independent conversation continues')
    expectStop(unrelatedChunks, 'turn1')
    expectRpc(unrelated, 1)

    if (!affected.server.closed) {
      affected.server.item('wrong-turn', 'completed', doneItem('wrong-turn output', 'overload-waiter'))
      expect.soft(progressFor(affected, 'turn1', 'overload-waiter')).toEqual([expect.objectContaining({ status: 'unknown' })])
      const actual = doneItem('verified result after protective grace', 'overload-waiter')
      affected.server.item('turn1', 'completed', actual)
      await tick()
      expect.soft(progressFor(affected, 'turn1', 'overload-waiter')).toEqual([expect.objectContaining({ status: 'completed', output: actual.aggregatedOutput })])
      expect.soft(await command(affected, `progress ${first.callId}`)).toMatchObject({ kind: 'success', text: expect.stringContaining(actual.aggregatedOutput as string) })
      expect.soft(first.outcome.result, 'late evidence only corrects progress, not the released mirror result').toBe(expired)
    }
    expect(affected.server.params('turn/start')).toHaveLength(1)
    expect(affected.server.params('turn/steer')).toEqual([])
    expect(affected.server.params('turn/interrupt')).toEqual(interrupt)
  })

  it('publishes late verified MCP text through progress by original call ID without a second mirror', async () => {
    const f = fixture(), step = await open(f, 'read fixture connector content')
    const item: NativeItem = { type: 'mcpToolCall', id: 'late-mcp', status: 'inProgress', server: 'fixture', environmentId: null,
      tool: 'read-notes', arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
      result: null, error: null, durationMs: null }
    f.server.item('turn1', 'started', item)
    const tool = await mirror(f, step, 'turn1')
    f.server.finish('turn1')
    await finishStep(f, 'turn1')
    await tick(DEADLINE_MS)
    const expired = tool.outcome.result
    expectUnknown(expired)
    expectReleased(tool)

    const next = await open(f, 'unrelated connector request', 'turn2')
    const body = 'late verified read-only MCP body'
    const completion = { ...item, status: 'completed', durationMs: DEADLINE_MS + 1,
      result: { content: [{ type: 'text', text: body }], structuredContent: null, _meta: null } }
    f.server.item('turn1', 'completed', completion)
    f.server.item('turn1', 'completed', completion)
    await tick()
    const corrected = await command(f, `progress ${tool.callId}`)
    expect.soft(corrected).toMatchObject({ kind: 'success', text: expect.stringContaining(body) })
    if (corrected.kind === 'success' && corrected.text?.includes(body)) expect(corrected.text.split(body)).toHaveLength(2)
    expect(progressFor(f, 'turn1', item.id)).toEqual([expect.objectContaining({ type: 'mcpToolCall', status: 'completed' })])
    expect(progressFor(f, 'turn2', item.id)).toEqual([])
    expect(tool.outcome.result).toBe(expired)
    expect(next.result).toBeUndefined()
    f.server.finish('turn2')
    expectStop(await fulfilled(next, 'MCP progress correction does not issue another card'), 'turn2')
    expectRpc(f, 2)
  })
})
