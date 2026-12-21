import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GoalId } from '@deepseek-ai/dsh-goal'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AppServer, ServerHandlers } from '../src/app-server.ts'
import { CodexSession, type StepRequest } from '../src/codex-session.ts'
import { codexCommand } from '../src/commands.ts'
import { PROVIDER } from '../src/constants.ts'
import type { HostGoal, HostGoalPort } from '../src/host-goal.ts'
import { initialNativeState, type NativeGoal } from '../src/native-state.ts'

const THREAD = 'v2-goal-fixture-thread'
const AUTO = 'native-auto-turn'
const OTHER = 'unrelated-native-turn'
const OBJECTIVE = 'Synthetic verification objective'
const GRACE_MS = 300
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const UNCONFIRMED = /(?:未|无法|不能|尚未)(?:能)?(?:确认|证实|核实)|(?:未|没有)(?:观察|收到|检测)到|(?:启动|执行|回合)[^。；\n]{0,15}(?:未知|不确定)|not confirmed|could not confirm/i
const nativeGoal = (changes: Partial<NativeGoal> = {}): NativeGoal => ({
  threadId: THREAD, objective: OBJECTIVE, status: 'paused', createdAt: 100, updatedAt: 101,
  tokenBudget: 20, tokensUsed: 3, timeUsedSeconds: 1, ...changes,
})
const hostGoal = (): HostGoal => ({
  id: 'dsh-goal', revision: 1, objective: OBJECTIVE, createdAt: 9,
  phase: 'active', activation: 'armed', roundsStarted: 1,
})
const cleanup: (() => Promise<void>)[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  try { for (const dispose of cleanup.splice(0)) await dispose() }
  finally { vi.useRealTimers() }
})

function fixture(goal: NativeGoal | null = nativeGoal(), host?: HostGoal) {
  let handlers!: ServerHandlers
  let native = goal
  let managed = host
  let policy: Record<string, unknown> = {}
  let hostTurn = 0
  const turns = new Map<string, { id: string; status: string; itemsView: 'notLoaded'; items: [] }>()
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const on = {
    active: (_ack: NativeGoal): void | Promise<void> => {},
    interrupt: (id: string): void => end(id, 'interrupted'),
    settings: (): void | Promise<void> => {},
  }
  const emit = (method: string, params: Record<string, unknown>) => handlers.notification({ method, params: { threadId: THREAD, ...params } })
  function start(id: string) {
    const turn = { id, status: 'inProgress', itemsView: 'notLoaded', items: [] } as const
    if (!turns.has(id)) turns.set(id, { ...turn, items: [] })
    emit('turn/started', { turn })
  }
  function end(id: string, status = 'completed') {
    const turn = { id, status, itemsView: 'notLoaded', items: [] } as const
    turns.set(id, { ...turn, items: [] })
    emit('turn/completed', { turn })
  }
  function notifyGoal(turnId: string | null, value: NativeGoal = native!) {
    emit('thread/goal/updated', { turnId, goal: { ...value } })
  }
  function change(patch: Partial<NativeGoal>, turnId?: string) {
    native = { ...native!, updatedAt: native!.updatedAt + 1, ...patch }
    if (turnId !== undefined) notifyGoal(turnId)
  }
  const close = vi.fn(async () => {})
  const server: AppServer = {
    async request(method, params) {
      calls.push({ method, params })
      switch (method) {
        case 'initialize': return {}
        case 'account/read': return { account: { type: 'chatgpt' } }
        case 'windowsSandbox/readiness': return { status: 'ready' }
        case 'thread/start': return { thread: { id: THREAD }, model: 'fixture-model' }
        case 'thread/settings/update': await on.settings(); return {}
        case 'model/list':
        case 'thread/list':
        case 'thread/items/list': return { data: [], nextCursor: null }
        case 'thread/read': return { thread: { id: THREAD, status: { type: [...turns.values()].some(t => t.status === 'inProgress') ? 'active' : 'idle' } } }
        case 'thread/turns/list': return { data: [...turns.values()].reverse(), nextCursor: null }
        case 'thread/goal/get': return { goal: native && { ...native } }
        case 'thread/goal/clear': native = null; emit('thread/goal/cleared', {}); return { cleared: true }
        case 'thread/goal/set': {
          const { threadId, origin, ...mutation } = params
          expect(threadId).toBe(THREAD)
          expect(['user', 'automatic']).toContain(origin)
          const prior = native ?? nativeGoal({ tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0 })
          const ack: NativeGoal = { ...prior, ...mutation, updatedAt: prior.updatedAt + 1 }
          native = ack
          // The RPC receipt does not contain an associated turn ID. A separate
          // v2 notification may report null, an exact ID, or never arrive.
          notifyGoal(null, ack)
          if (ack.status === 'active') await on.active({ ...ack })
          return { goal: { ...ack } }
        }
        case 'turn/start': {
          const id = `host-turn-${++hostTurn}`
          start(id)
          return { turn: { id, status: 'inProgress' } }
        }
        case 'turn/steer': return { turnId: params.expectedTurnId }
        case 'turn/interrupt': on.interrupt(String(params.turnId)); return {}
        default: throw new Error(`Unexpected fixture RPC: ${method}`)
      }
    },
    notify: vi.fn(), respond: vi.fn(), reject: vi.fn(), close,
  }
  const settle = vi.fn<HostGoalPort['settle']>((ref, phase) => {
    if (managed && managed.id === ref.id && managed.revision === ref.revision) {
      managed = { ...managed, phase, revision: managed.revision + 1, activation: 'disarmed' }
    }
  })
  const session = new CodexSession({
    dshSessionId: 'goal-fixture-dsh', cwd: '/goal-fixture-no-files', provider: PROVIDER,
    nativeState: initialNativeState(), sentMessageIds: new Set(), after: Promise.resolve(), cancelGraceMs: GRACE_MS,
    policy: () => policy, readImage: vi.fn(async () => new Uint8Array()), publishNativeState: vi.fn(),
    onModels: vi.fn(), onContextWindow: vi.fn(), askQuestion: vi.fn(async () => undefined), warn: vi.fn(),
    startServer: sink => { handlers = sink; return server }, hostGoal: { current: () => managed, settle },
  })
  cleanup.push(() => session.dispose())
  const followup = vi.fn(), cancel = vi.fn(), append = vi.fn()
  const agent = { status: 'idle', model: { current: () => ({ provider: PROVIDER, model: 'default' }) }, followup, cancel, session: { append } }
  const slash = codexCommand({ resolve: () => session, state: () => session.state, rename: vi.fn() })
  const run = async (rawInput: string, signal = new AbortController().signal) => slash.handler({
    agent, rawInput, signal, attachments: [],
  } as unknown as Parameters<typeof slash.handler>[0])
  const of = (method: string) => calls.filter(call => call.method === method).map(call => call.params)
  const writes = (status: NativeGoal['status']) => of('thread/goal/set').filter(params => params.status === status)
  async function stream(source: 'goal' | 'user' = 'user') {
    const message = createUserMessage({ content: [{ type: 'text', text: 'Synthetic admitted turn' }], source: source === 'goal'
      ? { kind: 'goal', goalId: GoalId(managed!.id), revision: managed!.revision, round: managed!.roundsStarted }
      : { kind: 'user' } })
    const options: StepRequest = { model: 'default', messages: [{ ...message, role: 'user' }], currentTurnMessageIds: new Set([message.id]) }
    try {
      const chunks: StreamChunk[] = []
      for await (const chunk of session.stream(options)) chunks.push(chunk)
      return { chunks }
    } catch (error) { return { error: String(error) } }
  }
  return { session, agent, followup, cancel, append, close, run, start, end, stream, on, notifyGoal, change, of, writes, settle,
    native: () => native, host: () => managed, setHost: (value: HostGoal | undefined) => { managed = value },
    setPolicy: (value: Record<string, unknown>) => { policy = value } }
}

function holdActivation(f: ReturnType<typeof fixture>) {
  let receipt: NativeGoal | undefined
  let release!: () => void
  f.on.active = ack => new Promise<void>(resolve => { receipt = ack; release = resolve })
  return {
    receipt() {
      expect(receipt).toMatchObject({ status: 'active' })
      return receipt!
    },
    release: () => release(),
  }
}

describe('standalone native goal resume', () => {
  it.each(['start first', 'goal update first'] as const)('does not dispatch twice, and stops only at its own boundary (%s)', async order => {
    const f = fixture()
    f.on.active = ack => {
      if (order === 'start first') { f.start(AUTO); f.notifyGoal(AUTO, ack) }
      else { f.notifyGoal(AUTO, ack); f.start(AUTO) }
    }
    const outcome = f.run('goal resume')
    await tick()
    expect(f.writes('active')).toHaveLength(1)
    expect.soft(f.followup).not.toHaveBeenCalled()
    expect.soft(f.of('turn/start')).toEqual([])
    expect.soft(f.writes('paused')).toEqual([])
    f.end(OTHER) // An unrelated terminal event is not this continuation's boundary.
    await tick()
    expect.soft(f.writes('paused')).toEqual([])
    expect.soft(f.of('turn/interrupt')).toEqual([])
    f.end(AUTO)
    f.end(AUTO)
    await tick(GRACE_MS)
    expect(await outcome).toMatchObject({ kind: 'success' })
    expect(f.writes('paused')).toEqual([{ threadId: THREAD, origin: 'automatic', status: 'paused' }])
    expect(f.native()?.status).toBe('paused')
    expect(f.of('turn/interrupt')).toEqual([])
  })

  it.each(['neither event', 'start only', 'update only', 'mismatched IDs', 'closed turn'] as const)('does not claim execution on incomplete evidence (%s)', async evidence => {
    const f = fixture()
    if (evidence === 'closed turn') {
      const earlier = f.stream()
      await tick()
      expect(f.of('turn/start')).toHaveLength(1)
      f.end('host-turn-1')
      expect(await earlier).toHaveProperty('chunks')
    }
    const starts = f.of('turn/start').length
    f.on.active = ack => {
      if (evidence === 'start only' || evidence === 'mismatched IDs') f.start(AUTO)
      if (evidence === 'update only' || evidence === 'mismatched IDs') f.notifyGoal(OTHER, ack)
      if (evidence === 'closed turn') { f.start('host-turn-1'); f.notifyGoal('host-turn-1', ack) }
    }
    const observed = vi.fn()
    const result = f.run('goal resume').then(value => { observed(); return value })
    await tick(GRACE_MS - 1)
    expect.soft(observed).not.toHaveBeenCalled()
    expect.soft(f.writes('paused')).toEqual([])
    await tick(1)
    expect(observed).toHaveBeenCalledOnce()
    expect.soft(f.followup).not.toHaveBeenCalled()
    expect(f.of('turn/start')).toHaveLength(starts)
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.writes('active')).toHaveLength(1)
    expect.soft((await result).text).toMatch(UNCONFIRMED)
    expect(f.writes('paused')).toEqual([{ threadId: THREAD, origin: 'automatic', status: 'paused' }])
    expect(f.native()?.status).toBe('paused')
  })

  it('does not reclaim a late matching round after the no-start wait has expired', async () => {
    const f = fixture()
    let active!: NativeGoal
    f.on.active = ack => { active = ack }
    const result = f.run('goal resume')
    await tick(GRACE_MS)
    expect.soft((await result).text).toMatch(UNCONFIRMED)
    const written = f.of('thread/goal/set').length
    f.start(AUTO)
    f.notifyGoal(AUTO, active)
    f.end(AUTO)
    await tick(GRACE_MS)
    expect(f.of('thread/goal/set')).toHaveLength(written)
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.of('turn/start')).toEqual([])
    expect(f.followup).not.toHaveBeenCalled()
  })

  it('does not pause an independently replaced goal even if it has exactly the same objective text', async () => {
    const f = fixture()
    f.on.active = () => { f.change({ createdAt: 200, status: 'active' }, OTHER) }
    const result = f.run('goal resume')
    await tick(GRACE_MS)
    expect(await result).toMatchObject({ text: /归属|替换|冲突|未确认/ })
    expect(f.native()).toMatchObject({ objective: OBJECTIVE, createdAt: 200, status: 'active' })
    expect(f.writes('paused')).toEqual([])
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.of('turn/start')).toEqual([])
    expect(f.followup).not.toHaveBeenCalled()
  })

  it('accepts a matching round that completes before the activation RPC returns without undoing completion', async () => {
    const f = fixture()
    f.on.active = ack => {
      f.start(AUTO)
      f.notifyGoal(AUTO, ack)
      f.change({ status: 'complete', tokensUsed: 7 }, AUTO)
      f.end(AUTO)
    }
    const result = f.run('goal resume')
    await tick(GRACE_MS)
    expect(await result).toMatchObject({ kind: 'success', text: /完成|complete/i })
    expect(f.session.state.goal?.status).toBe('complete')
    expect(f.writes('active')).toHaveLength(1)
    expect(f.writes('paused')).toEqual([])
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.of('turn/start')).toEqual([])
    expect(f.followup).not.toHaveBeenCalled()
  })

  it('does not claim or interrupt a later turn when aborting an unconfirmed resume', async () => {
    const f = fixture(), controller = new AbortController()
    let release!: () => void
    f.on.active = () => new Promise<void>(resolve => { release = resolve })
    const result = f.run('goal resume', controller.signal)
    await tick()
    expect(f.writes('active')).toHaveLength(1)
    controller.abort()
    f.start(OTHER)
    f.notifyGoal(AUTO)
    release()
    await tick(GRACE_MS)
    expect(await result).toMatchObject({ text: /取消|中止|aborted|abort|未确认/i })
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.of('turn/start')).toEqual([])
    expect(f.followup).not.toHaveBeenCalled()
  })

  it('interrupts exactly the proved native round on an explicit standalone pause', async () => {
    const f = fixture()
    f.on.active = ack => { f.start(AUTO); f.notifyGoal(AUTO, ack) }
    const resume = f.run('goal resume')
    await tick()
    expect.soft(f.followup).not.toHaveBeenCalled()
    const pause = f.run('goal pause')
    await tick(GRACE_MS)
    expect(await resume).toMatchObject({ kind: 'success' })
    expect(await pause).toMatchObject({ kind: 'success' })
    expect.soft(f.cancel).not.toHaveBeenCalled()
    expect(f.of('turn/interrupt')).toEqual([{ threadId: THREAD, turnId: AUTO }])
    expect(f.writes('paused')).toHaveLength(1)
    expect(f.of('turn/start')).toEqual([])
  })
})

describe('native turn before a DSH goal activation reply', () => {
  it.each(['start first', 'goal update first', 'unmatched turn IDs'] as const)('does not dispatch another turn or interrupt the observed turn (%s)', async order => {
    const f = fixture(null, hostGoal())
    const activation = holdActivation(f)
    const stream = f.stream('goal')
    await tick()
    const receipt = activation.receipt()
    expect(f.writes('active')).toHaveLength(1)
    expect(f.of('turn/start')).toEqual([])
    const started = order === 'unmatched turn IDs' ? OTHER : AUTO
    if (order === 'goal update first') f.notifyGoal(AUTO, receipt)
    f.start(started)
    if (order !== 'goal update first') f.notifyGoal(AUTO, receipt)
    await tick()
    expect(f.of('turn/start')).toEqual([])
    expect(f.of('turn/interrupt')).toEqual([])

    activation.release()
    await tick(GRACE_MS)
    expect.soft(f.of('turn/start')).toEqual([])
    expect.soft(f.of('turn/interrupt')).toEqual([])
    expect.soft(f.writes('active')).toHaveLength(1)
    expect.soft(f.writes('paused').filter(p => p.origin === 'automatic')).toHaveLength(1)
    expect.soft(f.native()?.status).toBe('paused')
    expect.soft(f.settle).toHaveBeenCalledExactlyOnceWith({ id: 'dsh-goal', revision: 1 }, 'blocked', {
      code: expect.stringMatching(/\S/), message: expect.stringMatching(/\S/),
    })

    f.end(started)
    if (f.of('turn/start').length) f.end('host-turn-1') // Release the old implementation's unexpected stream reader.
    await tick(GRACE_MS)
    await stream
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.close).not.toHaveBeenCalled()
    expect(f.settle).toHaveBeenCalledTimes(1)
  })

  it('does not restart or undo a matching goal that completes before the activation reply', async () => {
    const f = fixture(null, hostGoal())
    const activation = holdActivation(f)
    const stream = f.stream('goal')
    await tick()
    f.start(AUTO)
    f.notifyGoal(AUTO, activation.receipt())
    f.change({ status: 'complete', tokensUsed: 7 }, AUTO)
    f.end(AUTO)
    activation.release()
    await tick(GRACE_MS)

    expect(f.of('turn/start')).toEqual([])
    await stream
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.writes('active')).toHaveLength(1)
    expect(f.writes('paused').filter(p => p.origin === 'automatic')).toEqual([])
    expect(f.native()).toMatchObject({ status: 'complete', tokensUsed: 7 })
    expect(f.session.state.goal).toMatchObject({ status: 'complete', tokensUsed: 7 })
    expect(f.settle).toHaveBeenCalledTimes(1)
    const [ref, phase, reason] = f.settle.mock.calls[0]!
    expect(ref).toEqual({ id: 'dsh-goal', revision: 1 })
    expect(['complete', 'blocked']).toContain(phase)
    if (phase === 'blocked') expect(reason).toMatchObject({ code: expect.stringMatching(/\S/), message: expect.stringMatching(/\S/) })
  })

  it('does not write to a native goal replaced by another with identical text during activation', async () => {
    const f = fixture(null, hostGoal())
    const activation = holdActivation(f)
    const stream = f.stream('goal')
    await tick()
    f.start(AUTO)
    f.notifyGoal(AUTO, activation.receipt())
    f.start(OTHER)
    f.change({ createdAt: 200, status: 'active' }, OTHER)
    const issued = f.of('thread/goal/set')
    activation.release()
    await tick(GRACE_MS)

    expect(f.of('turn/start')).toEqual([])
    await stream
    f.end(AUTO)
    f.end(OTHER)
    await tick(GRACE_MS)
    expect(f.of('thread/goal/set')).toEqual(issued)
    expect(f.of('thread/goal/clear')).toEqual([])
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.close).not.toHaveBeenCalled()
    expect(f.native()).toMatchObject({ objective: OBJECTIVE, createdAt: 200, status: 'active' })
    expect(f.settle).toHaveBeenCalledExactlyOnceWith({ id: 'dsh-goal', revision: 1 }, 'blocked', {
      code: expect.stringMatching(/\S/), message: expect.stringMatching(/\S/),
    })
  })

  it('does not settle a replacement DSH goal with the same text when the original turn completes', async () => {
    const f = fixture(null, hostGoal())
    const activation = holdActivation(f)
    const stream = f.stream('goal')
    await tick()
    f.start(AUTO)
    f.notifyGoal(AUTO, activation.receipt())
    const replacement = { ...hostGoal(), id: 'replacement-dsh-goal', createdAt: 99 }
    f.setHost(replacement)
    f.change({ status: 'complete', tokensUsed: 7 }, AUTO)
    f.end(AUTO)
    activation.release()
    await tick(GRACE_MS)

    expect(f.of('turn/start')).toEqual([])
    await stream
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.writes('active')).toHaveLength(1)
    expect(f.writes('paused').filter(p => p.origin === 'automatic')).toEqual([])
    expect(f.native()).toMatchObject({ status: 'complete', tokensUsed: 7 })
    expect(f.settle).not.toHaveBeenCalled()
    expect(f.host()).toEqual(replacement)
  })
})

describe('native goal and ordinary stream isolation', () => {
  it('rejects ordinary input while a confirmed standalone native continuation is still running', async () => {
    const f = fixture()
    f.on.active = ack => { f.start(AUTO); f.notifyGoal(AUTO, ack) }
    const resume = f.run('goal resume')
    await tick()
    const settled = vi.fn()
    const ordinary = f.stream().then(settled)
    await tick(GRACE_MS)

    expect.soft(settled).toHaveBeenCalledExactlyOnceWith({ error: expect.stringMatching(/\S/) })
    expect.soft(f.of('turn/start')).toEqual([])
    expect.soft(f.of('turn/interrupt')).toEqual([])
    expect.soft(f.followup).not.toHaveBeenCalled()
    f.end(AUTO)
    if (f.of('turn/start').length) f.end('host-turn-1') // Release the old implementation's unexpected stream reader.
    await tick(GRACE_MS)
    expect(await resume).toMatchObject({ kind: 'success' })
    expect(f.of('turn/start')).toEqual([])
    await ordinary
  })

  it('does not cancel the DSH task or interrupt its ordinary turn on a standalone goal pause', async () => {
    const f = fixture()
    const settled = vi.fn()
    void f.stream().then(settled)
    await tick()
    expect(f.of('turn/start')).toHaveLength(1)
    f.agent.status = 'running'
    const pause = f.run('goal pause')
    await tick(GRACE_MS)

    expect(await pause).toMatchObject({ kind: 'success' })
    expect.soft(f.cancel).not.toHaveBeenCalled()
    expect.soft(f.of('turn/interrupt')).toEqual([])
    const steered = await f.session.steer('ordinary-still-running', 'Synthetic append').then(() => true, () => false)
    expect.soft(steered).toBe(true)
    expect.soft(f.of('turn/steer')).toEqual([expect.objectContaining({ expectedTurnId: 'host-turn-1' })])
    f.end('host-turn-1')
    await tick()
    expect(f.close).not.toHaveBeenCalled()
    expect(settled).toHaveBeenCalledExactlyOnceWith({ chunks: expect.arrayContaining([
      expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
    ]) })
  })
})

describe('DSH goal ownership and unrelated turns', () => {
  it('starts one ordinary DSH /goal round and allows only that round to receive appended input', async () => {
    const f = fixture(null, hostGoal())
    const stream = f.stream('goal')
    await tick()
    expect(f.of('turn/start')).toHaveLength(1)
    expect(f.session.checkpoint?.codexTurnId).toBe('host-turn-1')
    expect(f.session.state.hostGoal).toMatchObject({ id: 'dsh-goal', round: 1 })
    f.start(OTHER)
    await f.session.steer('input-1', 'Synthetic append')
    expect(f.of('turn/steer')).toEqual([expect.objectContaining({ threadId: THREAD, expectedTurnId: 'host-turn-1', clientUserMessageId: 'input-1' })])
    f.end('host-turn-1')
    await tick()
    expect(await stream).toHaveProperty('chunks')
    expect(f.native()?.status).toBe('paused')
    expect(f.host()?.phase).toBe('active')
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.followup).not.toHaveBeenCalled()
    expect(f.close).not.toHaveBeenCalled()
  })

  it.each(['paused', 'exhausted', 'same-name takeover'] as const)('does not append or reopen a host round after it is %s', async reason => {
    const f = fixture(null, hostGoal())
    const stream = f.stream('goal')
    await tick()
    expect(f.of('turn/start')).toHaveLength(1)
    if (reason === 'paused') f.setHost({ ...f.host()!, revision: 2, phase: 'paused', activation: 'disarmed' })
    else if (reason === 'exhausted') f.change({ status: 'budgetLimited', tokenBudget: 20, tokensUsed: 20 }, 'host-turn-1')
    else f.change({ createdAt: 200, status: 'active' }, 'host-turn-1')
    // Try to append as soon as the competing event has arrived; waiting for
    // refreshHostGoal() would miss the window in which an unsafe write can escape.
    const result = await f.session.steer('must-not-send', 'Synthetic append').then(() => 'accepted', () => 'rejected')
    expect.soft(result).toBe('rejected')
    expect.soft(f.of('turn/steer')).toEqual([])
    if (reason === 'paused') await f.session.refreshHostGoal()
    f.end('host-turn-1')
    await tick()
    await stream
    expect(f.of('turn/start')).toHaveLength(1)
    expect(f.of('turn/interrupt').every(p => p.turnId === 'host-turn-1')).toBe(true)
    if (reason === 'same-name takeover') {
      expect(f.native()).toMatchObject({ objective: OBJECTIVE, createdAt: 200, status: 'active' })
      expect(f.writes('paused')).not.toContainEqual(expect.objectContaining({ origin: 'automatic' }))
    }
  })

  it('ignores old started/completed frames with no goal while a new ordinary turn continues', async () => {
    const f = fixture(null)
    const first = f.stream()
    await tick()
    f.end('host-turn-1')
    expect(await first).toHaveProperty('chunks')
    f.start('host-turn-1')
    f.end('host-turn-1')
    await tick()
    const second = f.stream()
    await tick()
    expect(f.session.checkpoint?.codexTurnId).toBe('host-turn-2')
    f.start('host-turn-1')
    f.end('host-turn-1')
    await f.session.steer('correct-turn', 'Synthetic append')
    expect(f.of('turn/steer')).toEqual([expect.objectContaining({ expectedTurnId: 'host-turn-2' })])
    f.end('host-turn-2')
    await tick()
    expect(await second).toHaveProperty('chunks')
    expect(f.of('thread/goal/set')).toEqual([])
    expect(f.of('turn/interrupt')).toEqual([])
    expect(f.close).not.toHaveBeenCalled()
  })
})

describe('DSH goal permission continuation', () => {
  const policy = { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
  const finish = (kind: 'aborted' | 'stop') => ({
    chunks: expect.arrayContaining([expect.objectContaining({ type: 'finish', reason: expect.objectContaining({ kind }) })]),
  })

  async function holdSettingsReply() {
    const f = fixture(null, hostGoal())
    const read = vi.fn()
    void f.stream('goal').then(read)
    await tick()
    expect(f.of('turn/start')).toHaveLength(1)
    expect(f.session.checkpoint?.codexTurnId).toBe('host-turn-1')
    expect(f.native()?.status).toBe('active')

    const reply = { release: undefined as (() => void) | undefined }
    const updated = vi.fn()
    f.on.interrupt = () => {} // Accept the request without confirming the turn has ended.
    f.on.settings = () => new Promise<void>(resolve => { reply.release = resolve })
    f.setPolicy(policy)
    void f.session.refreshPermissions().then(updated, error => updated({ error: String(error) }))
    await tick()
    expect(f.of('turn/interrupt')).toEqual([{ threadId: THREAD, turnId: 'host-turn-1' }])
    expect(f.of('thread/settings/update')).toEqual([])

    f.end('host-turn-1', 'interrupted')
    await tick()
    expect(f.of('thread/settings/update')).toEqual([{ threadId: THREAD, ...policy }])
    expect(reply.release).toBeTypeOf('function')
    expect(updated).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    return { f, read, updated, release: reply.release! }
  }

  it.each(['paused', 'cleared', 'edited'] as const)('does not restart a goal %s while its permission update is awaiting a reply', async action => {
    const { f, read, updated, release } = await holdSettingsReply()
    if (action === 'paused') f.setHost({ ...hostGoal(), revision: 2, phase: 'paused', activation: 'disarmed' })
    else if (action === 'cleared') f.setHost(undefined)
    else f.setHost({ ...hostGoal(), revision: 2, objective: 'Edited synthetic objective' })
    const refreshed = vi.fn()
    void f.session.refreshHostGoal().then(refreshed, error => refreshed({ error: String(error) }))
    await tick()
    release()
    await tick(GRACE_MS)

    expect.soft(f.of('turn/start')).toHaveLength(1)
    expect.soft(f.of('turn/interrupt')).toEqual([{ threadId: THREAD, turnId: 'host-turn-1' }])
    expect.soft(read).toHaveBeenCalledExactlyOnceWith(finish('aborted'))
    expect(updated).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(refreshed).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(f.close).not.toHaveBeenCalled()
  })

  it('continues an unchanged goal once after the permission update without resending the original input', async () => {
    const { f, read, updated, release } = await holdSettingsReply()
    release()
    await tick(GRACE_MS)
    const starts = f.of('turn/start')
    expect(starts).toHaveLength(2)
    expect(starts[1]).toMatchObject({ threadId: THREAD, ...policy })
    expect(starts[1]?.input).not.toEqual(starts[0]?.input)
    expect(JSON.stringify(starts[1]?.input)).not.toContain('Synthetic admitted turn')
    expect(f.session.checkpoint?.codexTurnId).toBe('host-turn-2')
    expect(updated).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(read).not.toHaveBeenCalled()
    f.end('host-turn-2')
    await tick()
    expect(read).toHaveBeenCalledExactlyOnceWith(finish('stop'))
    expect(f.close).not.toHaveBeenCalled()
  })

  it('interrupts only the continued round if DSH edits the goal after the handoff', async () => {
    const { f, read, release } = await holdSettingsReply()
    release()
    await tick(GRACE_MS)
    const starts = f.of('turn/start')
    expect(starts).toHaveLength(2)
    expect(JSON.stringify(starts[1]?.input)).not.toContain('Synthetic admitted turn')
    expect(f.session.checkpoint?.codexTurnId).toBe('host-turn-2')

    const edited = { ...hostGoal(), revision: 2, objective: 'Edited during continuation' }
    f.setHost(edited)
    const refreshed = vi.fn()
    void f.session.refreshHostGoal().then(refreshed, error => refreshed({ error: String(error) }))
    await tick()
    expect(f.of('turn/interrupt')).toEqual([
      { threadId: THREAD, turnId: 'host-turn-1' },
      { threadId: THREAD, turnId: 'host-turn-2' },
    ])
    f.end('host-turn-1', 'interrupted') // A duplicated terminal cannot settle the new interruption.
    await tick()
    expect(read).not.toHaveBeenCalled()
    f.end('host-turn-2', 'interrupted')
    await tick()
    expect(refreshed).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(read).toHaveBeenCalledExactlyOnceWith(finish('aborted'))
    expect(f.of('turn/start')).toEqual(starts)
    expect(f.host()).toEqual(edited)
    expect(f.close).not.toHaveBeenCalled()
  })

  it('keeps the native goal paused through the continuation without reflecting that pause back to DSH', async () => {
    const { f, read, release } = await holdSettingsReply()
    expect(f.native()?.status).toBe('paused')
    release()
    await tick(GRACE_MS)
    expect(f.of('turn/start')).toHaveLength(2)
    expect(f.native()?.status).toBe('paused')
    expect(f.writes('active')).toHaveLength(1)
    expect(f.host()).toEqual(hostGoal())

    f.end('host-turn-2')
    await tick()
    expect(read).toHaveBeenCalledExactlyOnceWith(finish('stop'))
    expect(f.native()?.status).toBe('paused')
    expect(f.writes('paused').filter(p => p.origin === 'automatic')).toHaveLength(1)
    expect(f.settle).not.toHaveBeenCalled()
    expect(f.host()).toEqual(hostGoal())
  })

  it.each(['delivered', 'still pending'] as const)('does not continue if Codex reaches its usage limit while settings are pending (goal notification %s)', async delivery => {
    const { f, read, updated, release } = await holdSettingsReply()
    f.change({ status: 'usageLimited', tokensUsed: 20 }, delivery === 'delivered' ? 'host-turn-1' : undefined)
    await tick()
    expect(f.host()).toEqual(hostGoal())
    expect(f.native()?.status).toBe('usageLimited')
    release()
    await tick(GRACE_MS)

    expect.soft(f.of('turn/start')).toHaveLength(1)
    expect(f.of('turn/interrupt')).toEqual([{ threadId: THREAD, turnId: 'host-turn-1' }])
    expect.soft(read).toHaveBeenCalledExactlyOnceWith(finish('aborted'))
    expect(updated).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(f.close).not.toHaveBeenCalled()
  })
})
