import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { RpcError, type AppServer, type ServerHandlers } from '../src/app-server.ts'
import { CodexSession, type StepRequest } from '../src/codex-session.ts'
import { codexCommand } from '../src/commands.ts'
import { initialNativeState } from '../src/native-state.ts'

const THREAD = 'delivery-thread'
const MODEL = 'delivery-model'
const VERIFY = /核[查对实]|结果.*不明|未知|不确定|可能.*提交|uncertain|unknown|verify/iu
const QUEUE = /排队|队首|待发送|待重试|保留.*输入|queued|pending input/iu
const CANCELLED = /取消|已中[断止]|abort|cancel/iu
type Prompt = ReturnType<typeof createUserMessage>
const prompt = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const nativeText = (text: string) => ({ type: 'text', text, text_elements: [] })
const turn = (id: string, status = 'inProgress', items: unknown[] = [], error: unknown = null) => ({ id, status, itemsView: 'full', items, error })

// This peer only records calls and returns synthetic, schema-shaped replies. No host or Codex process starts.
class Peer implements AppServer {
  private count = 0
  private readonly plans = new Map<string, (() => Promise<unknown>)[]>()
  private readonly releases: (() => void)[] = []
  private readonly calls: { method: string; params: Record<string, unknown> }[] = []
  readonly unexpected: string[] = []
  constructor(private readonly handlers: ServerHandlers) {}

  private plan(method: string, next: () => Promise<unknown>) {
    const plans = this.plans.get(method) ?? []
    plans.push(next)
    this.plans.set(method, plans)
  }
  defer(method: 'turn/start' | 'turn/steer') {
    const gate = Promise.withResolvers<unknown>()
    this.plan(method, () => gate.promise)
    this.releases.push(() => gate.reject(new Error('test peer disposed')))
    return (reply: unknown) => gate.resolve(reply)
  }
  rejectNextSteer(error: RpcError) { this.plan('turn/steer', async () => { throw error }) }

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params })
    const index = method === 'turn/start' ? ++this.count : 0
    const planned = this.plans.get(method)?.shift()
    if (planned) return planned()
    switch (method) {
      case 'initialize': return { userAgent: 'delivery fixture' }
      case 'account/read': return { account: { type: 'chatgpt' } }
      case 'windowsSandbox/readiness': return { status: 'ready' }
      case 'thread/start': return { thread: { id: THREAD }, model: MODEL, reasoningEffort: 'medium' }
      case 'thread/goal/get': return { goal: null }
      case 'thread/read': return { thread: { id: THREAD, turns: [] } }
      case 'thread/list':
      case 'thread/turns/list': return { data: [], nextCursor: null }
      case 'model/list': return { data: [{ model: MODEL, inputModalities: ['text'] }], nextCursor: null }
      case 'turn/start': return { turn: turn(`t${index}`) }
      case 'turn/steer': return { turnId: params.expectedTurnId }
      case 'turn/interrupt': return {} // This ACK is not a terminal notification.
      default: this.unexpected.push(method); throw new RpcError(-32601, `Unhandled fixture RPC: ${method}`)
    }
  }
  notify(): void {}
  respond(): void { this.unexpected.push('unexpected approval response') }
  reject(): void { this.unexpected.push('unexpected approval rejection') }
  async close(): Promise<void> { for (const release of this.releases.splice(0)) release() }
  params(method: string) { return this.calls.filter(call => call.method === method).map(call => call.params) }
  get starts() { return this.params('turn/start').map(p => p.input) }
  get steers() { return this.params('turn/steer') }
  get interrupts() { return this.params('turn/interrupt') }
  started(id: string) { this.handlers.notification({ method: 'turn/started', params: { threadId: THREAD, turn: turn(id) } }) }
  card(id: string) {
    this.handlers.notification({ method: 'item/started', params: { threadId: THREAD, turnId: id, item: {
      type: 'commandExecution', id: 'fixture-command', command: 'fixture only', cwd: 'C:/delivery-fixture',
      status: 'inProgress', aggregatedOutput: null, exitCode: null, processId: null, durationMs: null,
      pluginId: null, scriptPath: null, source: 'agent', commandActions: [],
    } } })
  }
  finish(id: string, status: 'completed' | 'failed' | 'interrupted', answer?: string) {
    const items = answer === undefined ? [] : [{ type: 'agentMessage', id: `${id}-answer`, text: answer, phase: null, memoryCitation: null, delivery: null }]
    this.handlers.notification({ method: 'turn/completed', params: { threadId: THREAD,
      turn: turn(id, status, items, status === 'failed' ? { message: 'fixture old turn failed' } : null) } })
  }
}

type Settlement<T> = { value: T; error?: never } | { value?: never; error: unknown }
function observe<T>(promise: Promise<T>) {
  let result: Settlement<T> | undefined
  void promise.then(value => { result = { value } }, error => { result = { error } })
  return { get result() { return result } }
}
type Observed<T> = ReturnType<typeof observe<T>>
const tick = () => vi.advanceTimersByTimeAsync(0)
const freshSignal = () => new AbortController().signal
const outcomeText = (value: unknown) => value instanceof Error ? value.message : String(value ?? '')
function settled<T>(observed: Observed<T>, why: string): Settlement<T> {
  expect(observed.result, why).toBeDefined()
  return observed.result!
}
function value<T>(observed: Observed<T>, why: string): T {
  const result = settled(observed, why)
  if ('error' in result) throw new Error(`${why}: ${outcomeText(result.error)}`)
  return result.value
}
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function fixture(setupPeer?: (peer: Peer) => void) {
  let peer: Peer | undefined
  const journal: Prompt[] = []
  const append = vi.fn((_kind: string, message: Prompt) => { journal.push(message) })
  const followup = vi.fn()
  // Deliberately omit operations: this is the compatibility path without a persistent store.
  const session = new CodexSession({
    dshSessionId: 'delivery-owner', cwd: 'C:/delivery-fixture', provider: 'codex', nativeState: initialNativeState(),
    after: Promise.resolve(), sentMessageIds: new Set(), cancelGraceMs: 100,
    startServer: handlers => {
      peer = new Peer(handlers)
      setupPeer?.(peer)
      return peer
    }, policy: () => ({}),
    readImage: async () => { throw new Error('unexpected image read') },
    onModels: vi.fn(), onContextWindow: vi.fn(), publishNativeState: vi.fn(), warn: vi.fn(),
    askQuestion: async () => { throw new Error('unexpected user question') },
  })
  const definition = codexCommand({ state: () => session.state, resolve: () => session, rename: () => '' })
  const agent = { status: 'running', model: { current: () => ({ provider: 'codex', model: 'default' }) }, session: { append }, followup }
  const command = (rawInput: string, signal = freshSignal()) => observe(Promise.resolve(definition.handler({
    rawInput, agent, signal, attachments: [],
  } as unknown as Parameters<typeof definition.handler>[0])))
  function step(input?: Prompt, signal = freshSignal()) {
    const request: StepRequest = { model: 'default', signal, messages: input ? [{ ...input, role: 'user' }] : [], currentTurnMessageIds: new Set(input ? [input.id] : []) }
    return observe(collect(session.stream(request)))
  }
  const getPeer = () => {
    if (!peer) throw new Error('fixture has not opened its fake transport')
    return peer
  }
  cleanups.push(async () => {
    await session.dispose()
    await tick()
    expect.soft(peer?.unexpected ?? [], 'only expected native requests should reach the fixture').toEqual([])
  })
  return { session, append, journal, followup, command, step, get peer() { return getPeer() } }
}

type Fixture = ReturnType<typeof fixture>
const cleanups: (() => Promise<void>)[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0)) await cleanup() }
  finally { vi.useRealTimers() }
})

function expectAnswer(chunks: StreamChunk[], turnId: string, answer: string) {
  expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe(answer)
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' }, replayState: { response: { codexSessionId: THREAD, codexTurnId: turnId } } })
}

async function withQueuedInput() {
  const f = fixture()
  // A real turn may yield a tool card and resume in a new host step. Seed that state by taking a
  // card from the first reader before opening the reader carrying the ordinary queued input.
  const active = f.step(prompt('active prompt'))
  await tick()
  expect(f.peer.starts).toEqual([[nativeText('active prompt')]])
  f.peer.card('t1')
  await tick()
  const chunks = value(active, 'tool card ends the reader, not the native turn')
  expect(chunks.some(chunk => chunk.type === 'tool-call-delta')).toBe(true)
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  return f
}

async function queueBehindActive(f: Fixture, second: Prompt, status: 'completed' | 'failed') {
  const waiting = f.step(second)
  await tick()
  expect(f.peer.starts).toEqual([[nativeText('active prompt')]])
  expect(f.peer.steers).toEqual([])
  expect(waiting.result).toBeUndefined()
  f.peer.finish('t1', status)
  await tick()
  return waiting
}

async function failedWithHead() {
  const f = await withQueuedInput()
  const second = prompt('queued head')
  const waiting = await queueBehindActive(f, second, 'failed')
  expect(value(waiting, 'native failure must end the waiting reader').at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
  expect(f.peer.starts).toEqual([[nativeText('active prompt')]])
  expect(f.session.sentMessageIds.has(second.id)).toBe(false)
  return { f, second }
}

async function live() {
  const f = fixture(), running = f.step(prompt('active prompt'))
  await tick()
  expect(f.peer.starts).toEqual([[nativeText('active prompt')]])
  expect(running.result).toBeUndefined()
  return { f, running }
}

describe('ordinary input delivery (S09)', () => {
  it('submits ordinary queued input exactly once on a successful prior turn and delivers its reply', async () => {
    const f = await withQueuedInput()
    const second = prompt('queued after success')
    const pending = await queueBehindActive(f, second, 'completed')
    expect(f.peer.starts).toEqual([[nativeText('active prompt')], [nativeText('queued after success')]])
    f.peer.finish('t2', 'completed', 'queued reply')
    await tick()
    expectAnswer(value(pending, 'normal queued input reaches the subsequent native turn'), 't2', 'queued reply')
    expect(f.peer.steers).toEqual([])
  })

  it('retains the failed-turn queue head and starts it once when the same message is explicitly retried', async () => {
    const { f, second } = await failedWithHead()
    const retry = f.step(second)
    await tick()
    expect(f.peer.starts).toEqual([[nativeText('active prompt')], [nativeText('queued head')]])
    expect(f.session.sentMessageIds.has(second.id)).toBe(true)
    f.peer.finish('t2', 'completed', 'queued head received')
    await tick()
    expectAnswer(value(retry, 'manual retry must receive the new native reply'), 't2', 'queued head received')
    expect(f.peer.steers).toEqual([])
    expect(f.peer.interrupts).toEqual([])
  })

  it('blocks a different message without consuming the failed head, then allows that head to be manually retried', async () => {
    const { f, second } = await failedWithHead()
    const other = prompt('unrelated prompt')
    const blocked = f.step(other)
    await tick()
    const result = blocked.result
    const tail = result?.value?.at(-1)
    const notice = `${outcomeText(result?.error)} ${tail?.type === 'finish' && tail.reason.kind === 'error' ? tail.reason.failure?.message ?? '' : ''}`
    expect.soft(f.peer.starts).toEqual([[nativeText('active prompt')]])
    expect.soft(f.session.sentMessageIds.has(other.id)).toBe(false)
    expect.soft(notice).toMatch(QUEUE)

    const retry = f.step(second)
    await tick()
    expect(f.peer.starts).toEqual([[nativeText('active prompt')], [nativeText('queued head')]])
    f.peer.finish('t2', 'completed', 'only the original head ran')
    await tick()
    expectAnswer(value(retry, 'blocked unrelated message must not replace the head'), 't2', 'only the original head ran')
    expect(f.peer.starts).toEqual([[nativeText('active prompt')], [nativeText('queued head')]])
    expect(f.session.sentMessageIds.has(other.id)).toBe(false)
  })

  it('clears a retained unsent head on explicit cancel, without interrupting the already failed turn', async () => {
    const { f, second } = await failedWithHead()
    f.session.abandonTurn()
    const next = f.step(prompt('unrelated prompt'))
    await tick()
    expect(f.peer.starts).toEqual([[nativeText('active prompt')], [nativeText('unrelated prompt')]])
    expect(f.session.sentMessageIds.has(second.id)).toBe(false)
    expect(f.peer.interrupts).toEqual([])
    f.peer.finish('t2', 'completed', 'next answer')
    await tick()
    expectAnswer(value(next, 'subsequent fresh prompt works after explicit cancel'), 't2', 'next answer')
    expect(f.peer.starts).toEqual([[nativeText('active prompt')], [nativeText('unrelated prompt')]])
  })
})

describe('slash steering delivery (S07, S10)', () => {
  it('journals two distinct accepted slash inputs under their corresponding native IDs, without starting another turn', async () => {
    const { f, running } = await live()
    for (const text of ['first adjustment', 'second adjustment']) {
      const command = f.command(`steer ${text}`)
      await tick()
      expect(value(command, 'ordinary steering must still work').kind).toBe('success')
      expect(f.peer.steers.at(-1)).toMatchObject({ threadId: THREAD, expectedTurnId: 't1', input: [nativeText(text)] })
    }
    const dispatchIds = f.peer.steers.map(call => call.clientUserMessageId)
    expect(new Set(dispatchIds).size).toBe(2)
    expect(f.journal.map(entry => entry.id)).toEqual(dispatchIds)
    expect(f.followup).not.toHaveBeenCalled()
    f.peer.finish('t1', 'completed', 'same turn answer')
    await tick()
    expectAnswer(value(running, 'distinct steering keeps the same active native turn'), 't1', 'same turn answer')
    expect(f.peer.starts).toHaveLength(1)
  })

  it('deduplicates a repeated slash invocation while the original native acknowledgement is held', async () => {
    const { f, running } = await live()
    const release = f.peer.defer('turn/steer')
    const original = f.command('steer a single adjustment')
    await tick()
    expect(f.peer.steers).toEqual([expect.objectContaining({ expectedTurnId: 't1', threadId: THREAD,
      clientUserMessageId: expect.any(String), input: [nativeText('a single adjustment')] })])
    const id = f.peer.steers[0]!.clientUserMessageId
    expect(original.result).toBeUndefined()
    const duplicate = f.command('steer a single adjustment')
    await tick()
    expect.soft(f.peer.steers).toHaveLength(1)
    expect.soft(f.journal).toHaveLength(0)
    expect.soft(duplicate.result?.value?.kind).not.toBe('success')
    release({ turnId: 't1' })
    await tick()
    expect(value(original, 'first invocation acknowledges a valid adjustment').kind).toBe('success')
    expect(f.journal.map(row => row.id)).toEqual([id])
    const distinct = f.command('steer a different adjustment')
    await tick()
    expect(value(distinct, 'a different adjustment can be submitted normally').kind).toBe('success')
    expect(f.peer.steers.map(p => p.input)).toEqual([[nativeText('a single adjustment')], [nativeText('a different adjustment')]])
    expect(f.peer.steers[1]?.clientUserMessageId).not.toBe(id)
    expect(f.followup).not.toHaveBeenCalled()
    f.peer.finish('t1', 'completed', 'current turn stays active')
    await tick()
    expectAnswer(value(running, 'steering did not schedule a second turn'), 't1', 'current turn stays active')
    expect(f.peer.starts).toHaveLength(1)
  })

  it('does not resubmit accepted native input after the host journal fails and the user presses the same slash action again', async () => {
    const { f } = await live()
    f.append.mockImplementation(() => { throw new Error('fixture host journal is unavailable') })
    const first = f.command('steer journal case')
    await tick()
    expect(value(first, 'journal failure is reported to the user').kind).not.toBe('success')
    expect(f.append).toHaveBeenCalled()
    expect(f.peer.steers).toHaveLength(1)
    const id = f.peer.steers[0]!.clientUserMessageId
    expect(f.append.mock.calls[0]?.[1].id).toBe(id)
    expect(f.session.sentMessageIds.has(String(id))).toBe(true)
    const second = f.command('steer journal case')
    await tick()
    const retry = value(second, 'repeated action must report the unresolved journal')
    expect(retry.kind).not.toBe('success')
    expect.soft(`${value(first, 'first result').text ?? ''} ${retry.text ?? ''}`).toMatch(VERIFY)
    expect(f.peer.steers.map(p => p.clientUserMessageId)).toEqual([id])
    expect(f.peer.starts).toHaveLength(1)
    expect(f.followup).not.toHaveBeenCalled()
  })

  it('does not turn a cancelled slash request into ordinary success when acknowledgement arrives late', async () => {
    const { f } = await live()
    const cancel = new AbortController()
    const release = f.peer.defer('turn/steer')
    const pending = f.command('steer cancel pending', cancel.signal)
    await tick()
    expect(f.peer.steers).toHaveLength(1)
    const id = f.peer.steers[0]!.clientUserMessageId
    expect(pending.result).toBeUndefined()
    cancel.abort()
    f.peer.finish('t1', 'completed')
    release({ turnId: 't1' })
    await tick()
    const result = settled(pending, 'cancelled command must settle after late evidence')
    expect.soft(result.value?.kind).not.toBe('success')
    expect.soft(`${result.value?.text ?? ''} ${outcomeText(result.error)}`).toMatch(CANCELLED)
    const state = f.session.state.steering
    expect.soft(state).toMatchObject({ id, turnId: 't1' })
    expect.soft(state?.status).not.toMatch(/accepted|rejected/) // Cancellation remains visible; there was a native dispatch.
    expect.soft(f.session.sentMessageIds.has(String(id))).toBe(true)
    expect(`${state?.status ?? ''} ${state?.error ?? ''} ${result.value?.text ?? ''} ${outcomeText(result.error)}`).toMatch(VERIFY)
    expect(f.peer.steers).toHaveLength(1)
    expect(f.followup).not.toHaveBeenCalled()
  })

  it.each([[-32602, true], [-32603, false]] as const)('native error %i: only a definitive rejection allows a manual resend', async (code, retryable) => {
    const { f } = await live()
    f.peer.rejectNextSteer(new RpcError(code, retryable ? 'invalid params: expected turn expired' : 'internal error after receiving request'))
    const first = f.command('steer retry classification')
    await tick()
    const result = value(first, 'native error must be visible')
    expect(result.kind).not.toBe('success')
    expect(f.peer.steers).toHaveLength(1)
    expect(f.journal).toHaveLength(0)
    const id = f.peer.steers[0]!.clientUserMessageId
    expect.soft(f.session.state.steering?.status).toBe(retryable ? 'rejected' : 'unknown')
    expect.soft(f.session.sentMessageIds.has(String(id))).toBe(!retryable)
    if (!retryable) expect.soft(`${result.text ?? ''} ${f.session.state.steering?.error ?? ''}`).toMatch(VERIFY)
    const retry = f.command('steer retry classification')
    await tick()
    const retryResult = value(retry, 'explicit repeat must settle')
    if (retryable) {
      expect(retryResult.kind).toBe('success')
      expect(f.peer.steers.map(p => p.clientUserMessageId)).toEqual([id, id])
      expect(f.journal.map(entry => entry.id)).toEqual([id])
    } else {
      expect.soft(retryResult.kind).not.toBe('success')
      expect(f.peer.steers.map(p => p.clientUserMessageId)).toEqual([id])
      expect(f.journal).toHaveLength(0)
    }
    expect(f.peer.starts).toHaveLength(1)
  })
})

describe('startup cancellation (T06)', () => {
  it.each(['started-before-reply', 'reply-before-started'] as const)('%s: only the confirmed cancelled native turn is interrupted, once', async order => {
    let release: ((reply: unknown) => void) | undefined
    const f = fixture(peer => { release = peer.defer('turn/start') })
    const cancel = new AbortController()
    const running = f.step(prompt('cancel before reply'), cancel.signal)
    await tick()
    expect(f.peer.starts).toEqual([[nativeText('cancel before reply')]])
    expect(running.result).toBeUndefined()
    cancel.abort()
    if (order === 'started-before-reply') f.peer.started('t1')
    await tick()
    expect(f.peer.interrupts).toEqual([])
    if (!release) throw new Error('fixture failed to withhold the startup acknowledgement')
    release({ turn: turn('t1') })
    await tick()
    f.peer.started('t1')
    f.peer.started('t1')
    await tick()
    expect(f.peer.interrupts).toEqual([expect.objectContaining({ threadId: THREAD, turnId: 't1' })])
    f.peer.finish('t1', 'interrupted')
    await tick()
    expect(value(running, 'cancelled start must release its reader').at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    const next = f.step(prompt('fresh prompt'))
    await tick()
    expect(f.peer.starts).toEqual([[nativeText('cancel before reply')], [nativeText('fresh prompt')]])
    f.peer.started('t1')
    f.peer.finish('t2', 'completed', 'fresh reply')
    await tick()
    expectAnswer(value(next, 'next turn survives replayed old start'), 't2', 'fresh reply')
    expect(f.peer.interrupts).toEqual([expect.objectContaining({ threadId: THREAD, turnId: 't1' })])
  })
})
