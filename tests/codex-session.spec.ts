import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CodexSession } from '../src/codex-session.ts'
import type { AskFn, CodexSessionDeps, StepRequest } from '../src/codex-session.ts'
import type { AppServer, ServerHandlers } from '../src/app-server.ts'
import { RpcError } from '../src/app-server.ts'
import { nativeReplayState } from '../src/request-input.ts'
import { record } from '../src/protocol.ts'
import { initialNativeState } from '../src/native-state.ts'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionRegistry } from '../src/session-registry.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { GoalId } from '@deepseek-ai/dsh-goal'
import type { HostGoal, HostGoalPort } from '../src/host-goal.ts'

const user = (id = 'u1', content: object[] = [{ type: 'text', text: 'hello' }]): RequestMessage =>
  ({ id, role: 'user', content, source: { kind: 'user' } }) as unknown as RequestMessage
const options = (messages: RequestMessage[] = [user()], extra: Partial<StepRequest> = {}): StepRequest => ({
  messages, model: 'default', currentTurnMessageIds: new Set(['u1', 'u2']), ...extra,
})
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []; for await (const chunk of stream) out.push(chunk); return out
}
function mirrorCallId(chunks: StreamChunk[]): string {
  const blocks = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'codex_tool')
  expect(blocks).toHaveLength(1)
  const block = blocks[0]!
  if (block.type !== 'block-end' || block.block.type !== 'tool-call') throw new Error('missing mirror tool call')
  const id = block.block.id
  expect(id).toEqual(expect.any(String))
  expect(id.length).toBeGreaterThan(0)
  const deltas = chunks.filter(c => c.type === 'tool-call-delta' && c.index === block.index)
  expect(deltas).toHaveLength(1)
  expect(deltas[0]).toMatchObject({ id, name: 'codex_tool' })
  return id
}
class FakeServer implements AppServer {
  calls: { method: string; params: Record<string, unknown> }[] = []
  answers: { id: string | number; result: unknown }[] = []
  closed = false
  onStart?: (params: Record<string, unknown>) => Promise<unknown>
  onAnswer?: (id: string | number, result: unknown) => void
  counter = 0
  goalState: Record<string, unknown> | null = null
  childTurns = new Map<string, unknown[]>()
  childParents = new Map<string, string>()
  onSteer?: () => Promise<unknown>
  onInterrupt?: (params: Record<string, unknown>) => Promise<unknown>
  onTerminals?: () => Promise<unknown>
  onSettings?: (params: Record<string, unknown>) => Promise<unknown>
  onName?: (params: Record<string, unknown>) => Promise<unknown>
  constructor(readonly handlers: ServerHandlers) {}
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params })
    if (method === 'thread/backgroundTerminals/list' && this.onTerminals) return this.onTerminals()
    if (method === 'thread/backgroundTerminals/terminate') return { terminated: true }
    if (method === 'turn/interrupt' && this.onInterrupt) return this.onInterrupt(params)
    if (method === 'turn/interrupt' && params.threadId !== 'thread') {
      this.childTurns.set(String(params.threadId), [{ id: params.turnId, status: 'interrupted' }])
      return {}
    }
    if (method === 'thread/settings/update' && this.onSettings) return this.onSettings(params)
    if (method === 'thread/name/set' && this.onName) return this.onName(params)
    if (method === 'thread/list') return { data: [], nextCursor: null }
    if (method === 'thread/read') return { thread: { id: params.threadId, parentThreadId: this.childParents.get(String(params.threadId)) ?? 'thread', status: { type: this.childTurns.has(String(params.threadId)) ? this.childTurns.get(String(params.threadId))!.some(turn => record(turn).status === 'inProgress') ? 'active' : 'idle' : 'notLoaded' } } }
    if (method === 'thread/turns/list') return { data: this.childTurns.get(String(params.threadId)) ?? [] }
    if (method === 'turn/steer') return this.onSteer ? this.onSteer() : { turnId: params.expectedTurnId }
    if (method === 'thread/goal/get') return { goal: this.goalState }
    if (method === 'thread/goal/clear') { this.goalState = null; return { cleared: true } }
    if (method === 'thread/goal/set') {
      this.goalState = { threadId: 'thread', objective: 'goal', status: 'paused', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, ...this.goalState, ...params, updatedAt: Number(this.goalState?.updatedAt ?? 0) + 1 }
      this.emit('thread/goal/updated', { goal: this.goalState })
      return { goal: this.goalState }
    }
    if (method === 'thread/fork') this.childTurns.set('fork', [{ id: params.lastTurnId, status: 'completed' }])
    if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') return {
      thread: method === 'thread/fork' ? { id: 'fork', forkedFromId: params.threadId } : { id: params.threadId ?? 'thread' },
      model: 'configured-model', reasoningEffort: 'medium', serviceTier: params.serviceTier === 'fast' ? 'priority' : params.serviceTier ?? null }
    if (method === 'account/read') return { account: { type: 'chatgpt' } }
    if (method === 'windowsSandbox/readiness') return { status: 'ready' }
    if (method === 'model/list') return { data: [{ model: 'configured-model', displayName: 'Native', description: '', inputModalities: ['text', 'image'], supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: null }
    if (method === 'turn/start') {
      if (this.onStart) return this.onStart(params)
      this.counter++
      return { turn: { id: `turn${this.counter}` } }
    }
    return {}
  }
  notify(method: string, params: Record<string, unknown> = {}): void { this.calls.push({ method, params }) }
  respond(id: string | number, result: unknown): void { this.answers.push({ id, result }); this.onAnswer?.(id, result) }
  reject(id: string | number, message: string): void { this.answers.push({ id, result: { error: message } }) }
  async close(): Promise<void> { this.closed = true }
  emit(method: string, params: Record<string, unknown> = {}): void {
    this.handlers.notification({ method, params: { threadId: 'thread', turnId: `turn${this.counter}`, ...params } })
  }
  item(method: 'started' | 'completed', item: Record<string, unknown>): void { this.emit(`item/${method}`, { item }) }
  end(status = 'completed'): void { this.emit('turn/completed', { turn: { id: `turn${this.counter}`, status } }) }
  ask(method: string, itemId: string, extra: Record<string, unknown> = {}): void {
    this.handlers.request({ method, id: `req-${this.answers.length}`, params: { threadId: 'thread', turnId: `turn${this.counter}`, itemId, ...extra } })
  }
}
const sessions: CodexSession[] = []
afterEach(async () => { for (const session of sessions.splice(0)) await session.dispose() })
function setup(overrides: Partial<CodexSessionDeps> = {}): { session: CodexSession; server: () => FakeServer; deps: CodexSessionDeps } {
  let server: FakeServer
  const deps: CodexSessionDeps = {
    dshSessionId: 'dsh', cwd: '/workspace', provider: 'codex', sentMessageIds: new Set(), after: Promise.resolve(), cancelGraceMs: 100,
    nativeState: initialNativeState(), publishNativeState: vi.fn(),
    startServer: handlers => {
      server = new FakeServer(handlers)
      for (const agent of Object.values(deps.nativeState.agents)) {
        server.childParents.set(agent.threadId, agent.parentThreadId)
        if (agent.status === 'completed') server.childTurns.set(agent.threadId, [{ id: 'old-child-turn', status: 'completed' }])
      }
      return server
    }, policy: () => ({}), readImage: async () => new Uint8Array([1, 2]),
    onModels: vi.fn(), onContextWindow: vi.fn(), askQuestion: vi.fn(async () => undefined), warn: vi.fn(), ...overrides,
  }
  const session = new CodexSession(deps); sessions.push(session)
  return { session, server: () => server, deps }
}
async function started(server: () => FakeServer): Promise<void> { await vi.waitFor(() => expect(server().counter).toBeGreaterThan(0)) }

function hostGoalFixture() {
  let current: HostGoal | undefined = { id: 'host-goal', revision: 1, objective: 'Finish the migration', phase: 'active', activation: 'armed', roundsStarted: 1 }
  const port: HostGoalPort = {
    current: () => current,
    settle: (ref, phase) => { if (current?.id === ref.id && current.revision === ref.revision) current = { ...current, revision: current.revision + 1, phase, activation: 'disarmed' } },
  }
  return { port, current: () => current, change: (patch: Partial<HostGoal>) => { if (current) current = { ...current, ...patch } }, clear: () => { current = undefined },
    request: () => {
      const goal = current!
      const message = createUserMessage({ content: [{ type: 'text', text: 'Continue the admitted host goal round.' }], source: { kind: 'goal', goalId: GoalId(goal.id), revision: goal.revision, round: goal.roundsStarted } })
      return options([{ ...message, role: 'user' }], { currentTurnMessageIds: new Set([message.id]) })
    },
  }
}

describe('scoped cancellation of a running unified command', () => {
  const command = { type: 'commandExecution', id: 'item', status: 'inProgress', source: 'unifiedExecStartup', processId: 'p7', cwd: '/workspace', command: 'clock' }
  const row = { itemId: 'item', processId: 'p7', cwd: '/workspace', command: 'wrapped clock', osPid: 900 }
  const list = 'thread/backgroundTerminals/list', terminate = 'thread/backgroundTerminals/terminate'
  async function running(extra = {}, deps: Partial<CodexSessionDeps> = {}) {
    const { session, server } = setup({ cancelGraceMs: 1000, ...deps })
    const result = collect(session.stream(options()))
    await started(server)
    const peer = server()
    peer.onTerminals = async () => ({ data: [row], nextCursor: null })
    peer.item('started', { ...command, ...extra })
    await result
    const stops = () => peer.calls.filter(c => c.method.endsWith('/terminate') || c.method.endsWith('/clean'))
    return { session, peer, stops }
  }
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  it('requires both native acknowledgements, uses only the matching id once and does not synthesize tool success', async () => {
    const { session, peer, stops } = await running()
    const ack = Promise.withResolvers<object>()
    peer.onInterrupt = () => ack.promise
    peer.onTerminals = async () => ({ data: [{ ...row, itemId: 'other', processId: 'old' }, row], nextCursor: null })
    session.abandonTurn(); session.abandonTurn(); peer.end('interrupted'); await tick()
    expect(stops()).toEqual([])
    ack.resolve({}); await tick(); peer.end('interrupted'); await tick()
    expect(peer.calls.filter(c => c.method === list)).toHaveLength(1)
    expect(stops()).toEqual([{ method: terminate, params: { threadId: 'thread', processId: 'p7' } }])
    expect(Object.values(session.state.tools)[0]?.status).toBe('waiting')
    peer.item('completed', { ...command, status: 'failed', exitCode: 1 })
    expect(Object.values(session.state.tools)[0]?.status).toBe('failed')
  })
  it.each(['natural', 'other', 'cwd', 'reused', 'page', 'duplicate', 'ended', 'interaction', 'secret', 'host', 'many', 'unsupported',
    'unowned', 'no-id', 'changed', 'deferred', 'foreign-row', 'bad-list', 'lost-ack', 'hidden-row', 'other-source'])(
    'does not stop an unproven terminal: %s', async scenario => {
      const { session, peer, stops } = await running(scenario === 'interaction' ? { source: 'unifiedExecInteraction' }
        : scenario === 'secret' ? { isSecret: true } : scenario === 'no-id' ? { processId: null }
          : scenario === 'other-source' ? { source: 'agent' } : {})
      if (scenario === 'lost-ack') peer.onInterrupt = async () => { throw new RpcError(-32601, 'no ack') }
      if (scenario === 'ended') peer.item('completed', { ...command, status: 'completed', exitCode: 0 })
      if (scenario === 'deferred') peer.item('completed', { ...command, outputDeferred: true })
      if (scenario === 'many') peer.item('started', { ...command, id: 'b', processId: 'p8' })
      if (scenario === 'changed') peer.item('started', { ...command, processId: 'changed' })
      peer.onTerminals = async () => {
        if (scenario === 'unsupported') throw new RpcError(-32601, 'unsupported')
        if (scenario === 'foreign-row') return { data: [{ ...row, threadId: 'other' }], nextCursor: null }
        if (scenario === 'hidden-row') return { data: [{ ...row, isSecret: true }], nextCursor: null }
        if (scenario === 'bad-list') return { data: [null, row], nextCursor: null }
        if (scenario === 'unowned') peer.emit('turn/started', { turn: { id: 'foreign', status: 'inProgress' } })
        const match = scenario === 'other' ? { ...row, itemId: 'old' } : scenario === 'cwd' ? { ...row, cwd: '/elsewhere' }
          : scenario === 'reused' ? { ...row, processId: 'other' } : row
        return { data: scenario === 'duplicate' ? [row, { ...row, itemId: 'other' }] : [match], nextCursor: scenario === 'page' ? 'more' : null }
      }
      if (scenario === 'host') session.hostTurnEnded()
      else session.abandonTurn()
      peer.end(scenario === 'natural' ? 'completed' : 'interrupted'); await tick()
      expect(stops()).toEqual([]); expect(peer.closed).toBe(false)
      if (scenario === 'unsupported' || scenario === 'lost-ack') expect(session.state.diagnostics.some(d => d.id === 'terminalStop')).toBe(true)
    })
  it('never treats a settings transition as an explicit terminal stop', async () => {
    let sandbox = 'workspaceWrite'
    const { session, peer, stops } = await running({}, { policy: () => ({ sandboxPolicy: { type: sandbox } }) })
    peer.onInterrupt = async () => { peer.end('interrupted'); return {} }
    sandbox = 'readOnly'; await session.refreshPermissions()
    expect(peer.counter).toBe(2); expect(stops()).toEqual([])
    expect(peer.calls.some(c => c.method === list)).toBe(false); peer.end()
  })
  it.each(['replaced', 'tool-end', 'deadline', 'next-turn'])('rechecks after waiting for the list: %s', async scenario => {
    let current = true
    const { session, peer, stops } = await running({}, { isCurrent: () => current, cancelGraceMs: scenario === 'deadline' ? 30 : 1000 })
    const rows = Promise.withResolvers<object>()
    peer.onTerminals = () => rows.promise
    session.abandonTurn(); await tick(); expect(stops()).toEqual([])
    peer.end('interrupted'); await tick(); expect(peer.calls.some(c => c.method === list)).toBe(true)
    if (scenario === 'replaced') current = false
    if (scenario === 'tool-end') peer.item('completed', { ...command, status: 'completed', exitCode: 0 })
    if (scenario === 'deadline') await new Promise(resolve => setTimeout(resolve, 60))
    const next = scenario === 'next-turn' ? collect(session.stream(options([user('u2')]))) : undefined
    await tick(); expect(peer.counter).toBe(1)
    rows.resolve({ data: [row], nextCursor: null }); await tick()
    expect(peer.closed).toBe(false)
    if (next) {
      expect(stops()).toHaveLength(1); expect(peer.counter).toBe(2); peer.end(); await next
    } else expect(stops()).toEqual([])
  })
})

describe('title synchronization and live input', () => {
  it('allows first input and steer while the rc.4 fallback title has not returned', async () => {
    const { session, server } = setup()
    await session.goal('get', options([]))
    const gate = Promise.withResolvers<void>()
    server().onName = () => gate.promise
    const name = session.setName('fallback', false, options([]))
    await vi.waitFor(() => expect(server().calls.some(c => c.method === 'thread/name/set')).toBe(true))
    const result = collect(session.stream(options())).catch((err: Error) => err)
    try {
      await started(server)
      await session.steer('u2', 'additional input')
      server().end()
      expect(await result).not.toBeInstanceOf(Error)
      expect(server().calls.filter(c => c.method === 'turn/start')).toHaveLength(1)
      expect(server().calls.filter(c => c.method === 'turn/steer')).toHaveLength(1)
    } finally { gate.resolve(); await name }
    expect(session.state.name.nativeTitle).toBe('fallback')
  })
  it('keeps one superseding manual title and ignores automatic titles behind it', async () => {
    const { session, server } = setup()
    await session.goal('get', options([]))
    const gate = Promise.withResolvers<void>()
    server().onName = () => gate.promise
    const first = session.setName('fallback', false, options([]))
    await vi.waitFor(() => expect(server().calls.at(-1)?.method).toBe('thread/name/set'))
    const pending = Promise.allSettled([session.setName('user title', true, options([])), session.setName('auto', false, options([]))])
    gate.resolve(); await first
    expect((await pending).map(p => p.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(server().calls.filter(c => c.method === 'thread/name/set').map(c => c.params.name)).toEqual(['fallback', 'user title'])
    expect(session.state.name).toMatchObject({ nativeTitle: 'user title', pinned: true })
  })
  it('does not send a queued name after losing ownership', async () => {
    let current = true
    const { session, server } = setup({ isCurrent: () => current })
    await session.goal('get', options([]))
    const gate = Promise.withResolvers<void>()
    server().onName = () => gate.promise
    const first = session.setName('initial', false, options([]))
    await vi.waitFor(() => expect(server().calls.at(-1)?.method).toBe('thread/name/set'))
    const pending = Promise.allSettled([first, session.setName('new', true, options([]))])
    current = false; gate.resolve()
    expect((await pending)[1]?.status).toBe('rejected')
    expect(server().calls.filter(c => c.method === 'thread/name/set')).toHaveLength(1)
  })
  it('keeps the exclusive gate for settings that affect actual execution', async () => {
    const { session, server } = setup()
    await session.goal('get', options([]))
    const gate = Promise.withResolvers<void>()
    server().onSettings = () => gate.promise
    const setting = session.setFast(true, options([]))
    try {
      await expect(collect(session.stream(options()))).rejects.toThrow('设置正在更新')
      expect(server().counter).toBe(0)
    } finally { gate.resolve(); await setting }
  })
  it('coalesces duplicate title notifications, rejects superseded writes and skips aborted ones', async () => {
    const { session, server } = setup()
    await session.goal('get', options([]))
    const gate = Promise.withResolvers<void>()
    server().onName = () => gate.promise
    const first = session.setName('one', false, options([]))
    await vi.waitFor(() => expect(server().calls.at(-1)?.method).toBe('thread/name/set'))
    const ctrl = new AbortController()
    const pending = Promise.allSettled([first, session.setName(' one ', false, options([])),
      session.setName('old', false, options([])), session.setName('cancel', true, options([], { signal: ctrl.signal }))])
    ctrl.abort(); gate.resolve()
    expect((await pending).map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'rejected'])
    expect(server().calls.filter(c => c.method === 'thread/name/set')).toHaveLength(1)
    expect(session.state.name.nativeTitle).toBe('one')
  })
})

describe('Codex sessions managed by DSH goal mode', () => {
  it('forwards admitted host rounds and reports completion before releasing the DSH turn', async () => {
    const host = hostGoalFixture(), f = setup({ hostGoal: host.port })
    const first = collect(f.session.stream(host.request())); await started(f.server)
    expect(f.server().goalState?.status).toBe('active')
    f.server().goalState!.tokensUsed = 130
    f.server().end(); await first
    expect(f.server().goalState?.status).toBe('paused')
    expect(host.current()?.phase).toBe('active')
    host.change({ roundsStarted: 2 })
    const second = collect(f.session.stream(host.request()))
    await vi.waitFor(() => expect(f.server().counter).toBe(2))
    expect(f.server().goalState?.tokensUsed).toBe(130)
    f.server().goalState!.status = 'complete'
    f.server().end(); await second
    expect(host.current()?.phase).toBe('complete')
    expect(f.server().calls.filter(call => call.method === 'thread/goal/set' && call.params.objective)).toHaveLength(1)
  })
  it.each(['pause', 'clear', 'edit'])('applies a host %s during native execution after interrupting the old round', async action => {
    const host = hostGoalFixture(), f = setup({ hostGoal: host.port })
    const stream = collect(f.session.stream(host.request())); await started(f.server)
    f.server().onInterrupt = async () => { f.server().end('interrupted'); return {} }
    if (action === 'clear') host.clear()
    else if (action === 'pause') host.change({ revision: 2, phase: 'paused', activation: 'disarmed' })
    else host.change({ revision: 2, objective: 'Edited migration' })
    await f.session.refreshHostGoal(); await stream
    expect(f.server().calls.some(call => call.method === 'turn/interrupt')).toBe(true)
    if (action === 'clear') {
      expect(f.session.state.hostGoal).toBeNull(); expect(f.server().goalState).toBeNull()
    } else {
      expect(f.server().goalState?.status).toBe('paused')
      expect(f.session.state.hostGoal?.revision).toBe(2)
      if (action === 'edit') expect(f.server().goalState?.objective).toBe('Edited migration')
    }
    expect(f.server().counter).toBe(1)
    expect(f.server().closed).toBe(false)
  })
  it('keeps legacy goal mutations from competing with the existing host goal bar', async () => {
    const host = hostGoalFixture(), f = setup({ hostGoal: host.port })
    await expect(f.session.goal('set', options([]), 'Conflicting goal')).rejects.toThrow('DSH')
    expect(f.session.state.hostGoal).toBeNull()
  })
  it('blocks the host and pauses its native goal when turn submission is rejected', async () => {
    const host = hostGoalFixture(), f = setup({ hostGoal: host.port })
    const first = collect(f.session.stream(host.request())); await started(f.server)
    f.server().end(); await first
    host.change({ roundsStarted: 2 })
    f.server().onStart = async () => { throw new RpcError(-32600, 'model unavailable') }
    const request = host.request()
    await expect(collect(f.session.stream(request))).rejects.toThrow('model unavailable')
    expect(host.current()?.phase).toBe('blocked')
    expect(f.server().goalState?.status).toBe('paused')
    expect(f.session.sentMessageIds.has(request.messages[0]!.id!)).toBe(false)
    expect(f.server().closed).toBe(false)
  })
})

describe('native Codex conversation', () => {
  it.each([undefined, true, false])('applies the Fast default (%s) to thread creation and each turn', async fastMode => {
    const { session, server } = setup({ fastMode })
    const stream = collect(session.stream(options()))
    await started(server)
    for (const method of ['thread/start', 'turn/start']) {
      const params = server().calls.find(call => call.method === method)?.params
      if (fastMode === undefined) expect(params).not.toHaveProperty('serviceTier')
      else expect(params).toHaveProperty('serviceTier', fastMode ? 'fast' : null)
    }
    expect(session.state.speed.effectiveTier).toBe(fastMode ? 'fast' : null)
    server().end(); await stream
  })
  it('switches Fast for subsequent turns without changing selected reasoning or Plan mode', async () => {
    const { session, server } = setup()
    await session.setMode('plan', options([]))
    await session.setFast(true, options([]))
    expect(server().calls.at(-1)).toEqual({ method: 'thread/settings/update', params: { threadId: 'thread', serviceTier: 'fast' } })
    const first = collect(session.stream(options()))
    await started(server)
    expect(server().calls.find(c => c.method === 'turn/start')?.params).toMatchObject({ serviceTier: 'fast', effort: 'medium', collaborationMode: { mode: 'plan' } })
    await expect(session.setFast(false, options([]))).rejects.toThrow()
    server().end(); await first
    await session.setFast(false, options([]))
    const second = collect(session.stream(options([user('u2')])))
    await vi.waitFor(() => expect(server().counter).toBe(2))
    expect(server().calls.filter(c => c.method === 'turn/start').at(-1)?.params).toMatchObject({ serviceTier: null, effort: 'medium', collaborationMode: { mode: 'plan' } })
    server().end(); await second
  })
  it('updates observed speed from native settings notifications and ignores other threads', async () => {
    const { session, server } = setup()
    const stream = collect(session.stream(options()))
    await started(server)
    server().emit('thread/settings/updated', { threadSettings: { serviceTier: 'priority' } })
    expect(session.state.speed).toMatchObject({ selected: 'inherit', effectiveTier: 'fast' })
    server().emit('thread/settings/updated', { threadId: 'other-thread', threadSettings: { serviceTier: null } })
    expect(session.state.speed.effectiveTier).toBe('fast')
    server().end(); await stream
  })
  it.each(['resume', 'fork'])('preserves an explicit Fast-off selection on %s even when the plugin default is on', async operation => {
    const nativeState = initialNativeState()
    nativeState.speed = { selected: 'standard', effectiveTier: null, capability: 'supported' }
    const { session, server } = setup({
      fastMode: true, nativeState,
      inheritedReplay: { codexSessionId: 'original', codexTurnId: 'previous', dshSessionId: operation === 'resume' ? 'dsh' : 'parent' },
    })
    const stream = collect(session.stream(options()))
    await started(server)
    expect(server().calls.find(c => c.method === `thread/${operation}`)?.params).toHaveProperty('serviceTier', null)
    expect(server().calls.find(c => c.method === 'turn/start')?.params).toHaveProperty('serviceTier', null)
    server().emit('turn/completed', { threadId: operation === 'fork' ? 'fork' : 'original', turn: { id: 'turn1', status: 'completed' } })
    await stream
  })
  it('refreshes sandbox and approval policy when the host changes permissions between turns', async () => {
    let policy = { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'workspaceWrite' } }
    const { session, server } = setup({ policy: () => policy })
    const first = collect(session.stream(options()))
    await started(server)
    expect(server().calls.find(c => c.method === 'thread/start')?.params).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' })
    server().end(); await first
    policy = { approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } }
    const second = collect(session.stream(options([user('u2')])))
    await vi.waitFor(() => expect(server().counter).toBe(2))
    expect(server().calls.filter(c => c.method === 'turn/start').at(-1)?.params).toMatchObject(policy)
    server().end(); await second
  })

  it.each([
    [{ approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' } }, { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }],
    [{ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }, { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } }],
  ])('interrupts and continues an active turn with changed permissions (%j)', async (before, after) => {
    let policy = before
    const { session, server } = setup({ policy: () => policy })
    const stream = collect(session.stream(options()))
    await started(server)
    server().emit('item/agentMessage/delta', { itemId: 'm', delta: 'before ' })
    server().onInterrupt = async () => { server().end('interrupted'); return {} }
    policy = after
    await session.refreshPermissions()
    expect(server().counter).toBe(2)
    const calls = server().calls.filter(c => ['turn/start', 'turn/interrupt', 'thread/settings/update'].includes(c.method))
    expect(calls.map(c => c.method)).toEqual(['turn/start', 'turn/interrupt', 'thread/settings/update', 'turn/start'])
    expect(calls[2]?.params).toMatchObject({ threadId: 'thread', ...after })
    expect(calls[3]?.params).toMatchObject({ threadId: 'thread', ...after, model: 'configured-model', effort: 'medium' })
    expect(JSON.stringify(calls[3]?.params.input)).not.toContain('hello')
    expect(session.sentMessageIds).toEqual(new Set(['u1']))
    server().emit('item/agentMessage/delta', { itemId: 'late', delta: 'stale', turnId: 'turn1' })
    server().emit('item/agentMessage/delta', { itemId: 'm2', delta: 'after' })
    server().end()
    const chunks = await stream
    expect(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')).toBe('before after')
    expect(chunks.filter(c => c.type === 'finish')).toEqual([expect.objectContaining({ reason: { kind: 'stop' } })])
  })

  it('cancels an already displayed approval and keeps completed mirror outcomes across continuation', async () => {
    let fullAccess = false
    const { session, server } = setup({ policy: () => ({ approvalPolicy: fullAccess ? 'never' : 'on-request', sandboxPolicy: { type: fullAccess ? 'dangerFullAccess' : 'workspaceWrite' } }) })
    const first = collect(session.stream(options()))
    await started(server)
    server().item('completed', { type: 'commandExecution', id: 'done', command: 'completed', aggregatedOutput: 'kept', exitCode: 0 })
    const doneId = mirrorCallId(await first)
    server().ask('item/commandExecution/requestApproval', 'pending', { command: 'pending' })
    const next = collect(session.stream(options([])))
    const pendingId = mirrorCallId(await next)
    expect(pendingId).not.toBe(doneId)
    let lateAnswer!: (answer: 'allowed-once') => void
    const ask = vi.fn<AskFn>(() => new Promise(resolve => { lateAnswer = resolve }))
    const waiting = session.waitForTool(pendingId, ask, new AbortController().signal)
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ callId: pendingId }), expect.any(AbortSignal))
    server().onInterrupt = async () => { server().end('interrupted'); return {} }
    fullAccess = true
    await session.refreshPermissions()
    expect(ask.mock.calls[0]?.[1].aborted).toBe(true)
    expect((await waiting).isError).toBe(true)
    lateAnswer('allowed-once')
    expect(await session.waitForTool(doneId, vi.fn(), new AbortController().signal)).toEqual({ text: 'kept', isError: false })
    await Promise.resolve()
    expect(server().answers).toEqual([{ id: 'req-0', result: { decision: 'cancel' } }])
    server().end()
  })

  it('uses the latest selection made while an interrupt is pending, without duplicate continuation', async () => {
    let type = 'workspaceWrite'
    const { session, server } = setup({ policy: () => ({ sandboxPolicy: { type }, approvalPolicy: 'never' }) })
    const stream = collect(session.stream(options()))
    await started(server)
    type = 'dangerFullAccess'
    const first = session.refreshPermissions()
    await vi.waitFor(() => expect(server().calls.some(c => c.method === 'turn/interrupt')).toBe(true))
    type = 'readOnly'
    const second = session.refreshPermissions()
    server().end('interrupted')
    await Promise.all([first, second])
    expect(server().counter).toBe(2)
    expect(server().calls.filter(c => c.method === 'turn/start').at(-1)?.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' } })
    expect(server().calls.filter(c => c.method === 'turn/interrupt')).toHaveLength(1)
    server().end(); await stream
  })

  it('does not restart after user cancellation during a permission change', async () => {
    let policy = {}
    const { session, server } = setup({ policy: () => policy })
    const controller = new AbortController()
    const stream = collect(session.stream(options(undefined, { signal: controller.signal })))
    await started(server)
    policy = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
    const changed = session.refreshPermissions()
    await vi.waitFor(() => expect(server().calls.some(c => c.method === 'turn/interrupt')).toBe(true))
    controller.abort()
    server().end('interrupted')
    await changed
    expect((await stream).at(-1)).toMatchObject({ reason: { kind: 'aborted' } })
    expect(server().counter).toBe(1)
  })

  it('does not continue a turn that naturally completed while permission update was stopping it', async () => {
    let policy = {}
    const { session, server } = setup({ policy: () => policy })
    const stream = collect(session.stream(options()))
    await started(server)
    server().onInterrupt = async () => { server().end(); throw new RpcError(-32600, 'no active turn to interrupt') }
    policy = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
    await session.refreshPermissions()
    expect((await stream).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(server().counter).toBe(1)
  })

  it.each(['settings rejected', 'interrupt timeout'])('stops the process when permission synchronization fails: %s', async failure => {
    let policy = {}
    const { session, server } = setup({ policy: () => policy, cancelGraceMs: 50 })
    const stream = collect(session.stream(options()))
    const rejected = expect(stream).rejects.toThrow('权限同步失败')
    await started(server)
    if (failure === 'settings rejected') {
      server().onInterrupt = async () => { server().end('interrupted'); return {} }
      server().onSettings = async () => { throw new RpcError(-32602, 'unsupported permissions') }
    }
    policy = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
    await expect(session.refreshPermissions()).rejects.toThrow('权限同步失败')
    await rejected
    expect(server().closed).toBe(true)
    expect(server().counter).toBe(1)
  })

  it('coalesces preset knob events and does not initialize or revive disposed sessions', async () => {
    const { session, server } = setup()
    const refresh = vi.spyOn(session, 'refreshPermissions').mockResolvedValue()
    const agent = { id: 'dsh', session: { id: 'dsh', header: { cwd: '/workspace' } } } as Agent
    const createSession = vi.fn(() => session)
    const registry = new SessionRegistry({ getAgent: () => agent, ask: vi.fn(), warn: vi.fn(), createSession })
    registry.observeEvent(agent.session, { type: 'sandbox/mode' })
    expect(createSession).not.toHaveBeenCalled()
    registry.resolveSession('dsh')
    for (const type of ['permission/preset', 'sandbox/mode', 'approval/policy']) registry.observeEvent(agent.session, { type })
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledOnce()
    expect(server()).toBeUndefined()
    registry.observeEvent(agent.session, { type: 'sandbox/mode' })
    await registry.disposeAll()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('updates an idle thread without generating another model turn and ignores unchanged permissions', async () => {
    let policy = {}
    const { session, server } = setup({ policy: () => policy })
    const stream = collect(session.stream(options()))
    await started(server); server().end(); await stream
    await session.refreshPermissions()
    expect(server().calls.some(c => c.method === 'thread/settings/update')).toBe(false)
    policy = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
    await session.refreshPermissions()
    expect(server().calls.filter(c => c.method === 'thread/settings/update')).toHaveLength(1)
    expect(server().counter).toBe(1)
    expect(server().calls.some(c => c.method === 'turn/interrupt')).toBe(false)
  })

  it('waits for a pending turn/start identity before interrupting and continuing', async () => {
    let policy = {}
    const { session, server } = setup({ policy: () => policy, cancelGraceMs: 1000 })
    const first = collect(session.stream(options()))
    await started(server); server().end(); await first
    let accept!: (value: unknown) => void
    server().onStart = () => { server().counter++; return new Promise(resolve => { accept = resolve }) }
    const next = collect(session.stream(options([user('u2')])))
    await vi.waitFor(() => expect(server().counter).toBe(2))
    policy = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
    const changed = session.refreshPermissions()
    await Promise.resolve(); await Promise.resolve()
    expect(server().calls.some(c => c.method === 'turn/interrupt')).toBe(false)
    server().onStart = undefined
    server().onInterrupt = async () => { server().end('interrupted'); return {} }
    accept({ turn: { id: 'turn2' } })
    await changed
    expect(server().counter).toBe(3)
    expect(server().calls.find(c => c.method === 'turn/interrupt')?.params.turnId).toBe('turn2')
    server().end(); await next
    expect(session.sentMessageIds).toEqual(new Set(['u1', 'u2']))
  })

  it('waits for known child turns to stop before continuing under narrower permissions', async () => {
    let type = 'dangerFullAccess'
    const state = initialNativeState()
    state.agents.child = { threadId: 'child', parentThreadId: 'thread', status: 'running' }
    const { session, server } = setup({ nativeState: state, policy: () => ({ approvalPolicy: 'never', sandboxPolicy: { type } }), cancelGraceMs: 1000 })
    const stream = collect(session.stream(options()))
    await started(server)
    server().childTurns.set('child', [{ id: 'child-turn', status: 'inProgress' }])
    let stopChild!: () => void
    server().onInterrupt = async params => {
      if (params.threadId === 'thread') { server().end('interrupted'); return {} }
      await new Promise<void>(resolve => { stopChild = resolve })
      return {}
    }
    type = 'readOnly'
    const changed = session.refreshPermissions()
    await vi.waitFor(() => expect(stopChild).toBeTypeOf('function'))
    expect(server().counter).toBe(1)
    server().childTurns.set('child', [])
    stopChild()
    await changed
    expect(server().counter).toBe(2)
    server().end(); await stream
  })
  it.each([undefined, 'provider_approved_dsh'])(
    'uses the configured Codex client identity (%s) in the real session handshake', async clientName => {
      const { session, server } = setup({ clientName })
      const stream = collect(session.stream(options()))
      await started(server)
      expect(server().calls.find(call => call.method === 'initialize')?.params).toMatchObject({
        clientInfo: { name: clientName ?? 'codex_dsh', title: 'Tavlo DSH' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      server().end()
      await stream
    },
  )
  it('steers exactly once and never resubmits the acknowledged message as queued input', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options())); await started(server)
    server().item('started', { type: 'commandExecution', id: 'cmd' }); const callId = mirrorCallId(await first)
    await session.steer('u2', 'focus on tests')
    await session.steer('u2', 'focus on tests')
    expect(server().calls.filter(c => c.method === 'turn/steer')).toHaveLength(1)
    expect(session.state.steering).toMatchObject({ id: 'u2', turnId: 'turn1', status: 'accepted' })
    server().item('completed', { type: 'commandExecution', id: 'cmd', exitCode: 0 })
    await session.waitForTool(callId, vi.fn(), new AbortController().signal)
    const next = collect(session.stream(options([user('u2')])))
    server().end(); await next
    expect(server().calls.filter(c => c.method === 'turn/start')).toHaveLength(1)
    await expect(session.steer('u3', 'late')).rejects.toThrow('活跃')
  })
  it('distinguishes definitive steering rejection from an ambiguous transport outcome', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options())); await started(server)
    server().item('started', { type: 'commandExecution', id: 'cmd' }); await first
    server().onSteer = async () => { throw new RpcError(-32600, 'turn already completed') }
    await expect(session.steer('u2', 'follow up')).rejects.toThrow('already completed')
    expect(session.sentMessageIds.has('u2')).toBe(false)
    expect(session.state.steering?.status).toBe('rejected')
    server().onSteer = async () => { throw new Error('transport lost') }
    await expect(session.steer('u2', 'follow up')).rejects.toThrow('transport lost')
    expect(session.state.steering?.status).toBe('unknown')
    expect(session.state.sentInputIds).toContain('u2')
    const replacement = setup({ nativeState: session.state })
    expect(replacement.session.sentMessageIds.has('u2')).toBe(true)
    expect(server().closed).toBe(true)
  })
  it('releases steering reservations when cancelled while persisting the pre-submit receipt', async () => {
    const controller = new AbortController()
    const { session, server } = setup({ publishNativeState: state => {
      if (state.steering?.status === 'submitting') controller.abort(new Error('cancel before steer submit'))
    } })
    const first = collect(session.stream(options())); await started(server)
    server().item('started', { type: 'commandExecution', id: 'cmd' }); await first
    await expect(session.steer('u2', 'follow up', controller.signal)).rejects.toThrow('cancel before steer submit')
    expect(server().calls.some(c => c.method === 'turn/steer')).toBe(false)
    expect(session.state.steering?.status).toBe('rejected')
    expect(session.state.sentInputIds).not.toContain('u2')
    expect(session.replaceable).toBe(false)
    await session.steer('u2', 'retry after cancellation')
    expect(session.state.steering?.status).toBe('accepted')
    server().end()
  })
  it('waits for image attachment persistence even when the native turn finishes first', async () => {
    let finishSave!: () => void
    const image = { attachmentId: AttachmentId('image'), mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 }
    const save = vi.fn(() => new Promise<typeof image>(resolve => { finishSave = () => resolve(image) }))
    const { session, server } = setup({ imageStore: () => ({ maxBytes: 1024, save }) })
    const first = collect(session.stream(options())); await started(server)
    server().item('completed', { type: 'imageGeneration', id: 'image', status: 'completed', result: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' })
    const callId = mirrorCallId(await first)
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    const waiting = session.waitForTool(callId, vi.fn(), new AbortController().signal)
    server().end(); finishSave()
    expect(await waiting).toMatchObject({ isError: false, images: [image] })
    await collect(session.stream(options([])))
  })
  it('refuses image input before reading attachments when native image capability is absent', async () => {
    const readImage = vi.fn()
    const { session, server } = setup({ readImage })
    const messages = [user('u1', [{ type: 'image', attachment: { attachmentId: 'img', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }])]
    await expect(collect(session.stream(options(messages, { model: 'text-only' })))).rejects.toThrow('图片输入能力')
    expect(readImage).not.toHaveBeenCalled()
    expect(session.sentMessageIds.size).toBe(0)
    expect(server().calls.some(c => c.method === 'turn/start')).toBe(false)
  })
  it('reads child details, steers only active known children, and propagates a parent boundary interrupt', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options())); await started(server)
    server().childTurns.set('child', [{ id: 'child-turn', status: 'inProgress', items: [{ type: 'agentMessage', text: 'reviewing' }] }])
    server().item('started', { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', senderThreadId: 'thread', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } })
    const callId = mirrorCallId(await first)
    expect(session.state.agents.child).toMatchObject({ parentThreadId: 'thread', status: 'running' })
    await expect(session.agentDetail('unrelated', options([]))).rejects.toThrow('已知')
    expect(await session.agentDetail('child', options([]))).toContain('reviewing')
    await session.agentInput('child', 'focus on tests', options([]))
    expect(server().calls.at(-1)).toMatchObject({ method: 'turn/steer', params: { threadId: 'child', expectedTurnId: 'child-turn', input: [{ text: 'focus on tests' }] } })
    server().item('completed', { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent' })
    await session.waitForTool(callId, vi.fn(), new AbortController().signal)
    const next = collect(session.stream(options([])))
    server().end(); await next
    expect(server().calls.some(c => c.method === 'turn/interrupt' && c.params.threadId === 'child')).toBe(true)
    expect(session.state.agents.child?.interruptRequested).toBe(true)
    server().emit('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'interrupted' } })
    expect(session.state.agents.child?.status).toBe('interrupted')
  })
  it('preserves Goal usage and pauses it at the DSH-facing boundary instead of treating a turn as completion', async () => {
    const { session, server } = setup()
    await session.goal('set', options([]), 'finish migration')
    expect(session.state.goal?.status).toBe('paused')
    expect(server().counter).toBe(0)
    await session.goal('resume', options([]))
    const first = collect(session.stream(options()))
    await started(server)
    const goal = { ...server().goalState!, status: 'active', tokensUsed: 120, updatedAt: 5 }
    server().goalState = goal
    server().emit('thread/goal/updated', { goal })
    server().end(); await first
    expect(session.state.goal).toMatchObject({ objective: 'finish migration', status: 'paused', tokensUsed: 120 })
    expect(server().calls.findLast(c => c.method === 'thread/goal/set')?.params).toMatchObject({ origin: 'automatic', status: 'paused' })
    expect(server().calls.findLast(c => c.method === 'thread/goal/set')?.params).not.toHaveProperty('objective')
    server().emit('turn/started', { turn: { id: 'unmanaged-continuation' } })
    // A paused goal and an unsolicited turn id are not proof of authority to interrupt it.
    expect(session.state.diagnostics.some(entry => entry.id === 'unownedTurn')).toBe(true)
    expect(server().calls.some(c => c.method === 'turn/interrupt' && c.params.turnId === 'unmanaged-continuation')).toBe(false)
    await session.goal('clear', options([]))
    expect(session.state.goal).toBeNull()
  })
  it('closes the process when a child acknowledges interruption but never stops', async () => {
    const { session, server } = setup({ cancelGraceMs: 80 })
    const stream = collect(session.stream(options())); await started(server)
    server().childTurns.set('child', [{ id: 'child-turn', status: 'inProgress' }])
    server().emit('thread/started', { thread: { id: 'child', parentThreadId: 'thread', status: { type: 'active' } } })
    server().onInterrupt = async () => ({})
    server().end()
    await expect(stream).rejects.toThrow()
    expect(server().closed).toBe(true)
    expect(session.state.agents.child?.status).toBe('connectionLost')
  })
  it('stops a late-starting child after its parent has already completed', async () => {
    const { session, server } = setup({ cancelGraceMs: 1000 })
    const stream = collect(session.stream(options())); await started(server)
    server().end(); await stream
    server().childTurns.set('child', [{ id: 'child-turn', status: 'inProgress' }])
    server().emit('thread/started', { thread: { id: 'child', parentThreadId: 'thread', status: { type: 'active' } } })
    await vi.waitFor(() => expect(session.state.agents.child?.status).toBe('interrupted'))
    expect(server().counter).toBe(1)
  })
  it('pauses an active Goal before gracefully disposing its process', async () => {
    const { session, server } = setup()
    await session.goal('set', options([]), 'finish work')
    await session.goal('resume', options([]))
    await session.dispose()
    expect(server().goalState?.status).toBe('paused')
    expect(server().closed).toBe(true)
  })
  it('uses the final revised Plan body and retains structured step state', async () => {
    const { session, server } = setup()
    await session.setMode('plan', options([]))
    expect(server().calls.find(c => c.method === 'initialize')?.params).toMatchObject({ capabilities: { experimentalApi: true } })
    const result = collect(session.stream(options()))
    await started(server)
    expect(server().calls.find(c => c.method === 'turn/start')?.params).toMatchObject({ collaborationMode: { mode: 'plan', settings: { model: 'configured-model', reasoning_effort: 'medium' } } })
    server().emit('turn/plan/updated', { explanation: 'first', plan: [{ step: 'Implement', status: 'inProgress' }] })
    server().emit('item/plan/delta', { itemId: 'plan', delta: 'Old draft' })
    expect(session.state.plan.text).toBe('Old draft')
    server().item('completed', { type: 'plan', id: 'plan', text: 'Revised final plan' })
    server().item('completed', { type: 'plan', id: 'plan', text: 'Revised final plan' })
    server().end()
    const chunks = await result
    expect(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')).toBe('Revised final plan')
    expect(session.state.plan).toMatchObject({ final: true, text: 'Revised final plan', steps: [{ step: 'Implement', status: 'inProgress' }] })
    await session.setMode('default', options([], { model: 'other', reasoningEffort: 'high' }))
    expect(server().calls.at(-1)?.params).toMatchObject({ collaborationMode: { mode: 'default', settings: { model: 'other', reasoning_effort: 'high' } } })
  })
  it('keeps native consumption across tool steps and queued turns without projecting aggregate host usage', async () => {
    const { session, server, deps } = setup()
    const sample = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens })
    const usage = (total: object, last: object) => server().emit('thread/tokenUsage/updated', { tokenUsage: { total, last, modelContextWindow: 200000 } })
    const first = collect(session.stream(options()))
    await started(server)
    usage(sample(100, 10), sample(100, 10))
    server().item('started', { type: 'commandExecution', id: 'cmd', command: 'pwd' })
    const chunks = await first
    expect(chunks.some(c => c.type === 'usage')).toBe(false)
    const callId = mirrorCallId(chunks)
    usage(sample(300, 30), sample(200, 20))
    server().item('completed', { type: 'commandExecution', id: 'cmd', exitCode: 0 })
    await session.waitForTool(callId, vi.fn(), new AbortController().signal)
    const second = collect(session.stream(options([user('u2')])))
    server().end()
    await vi.waitFor(() => expect(server().counter).toBe(2))
    usage(sample(600, 60), sample(300, 30))
    server().end(); await second
    expect(session.state.usage.consumed.totalTokens).toBe(660)
    expect(session.state.usage.turnConsumed.totalTokens).toBe(330)
    expect(session.state.usage.last?.totalTokens).toBe(330)
    expect(deps.publishNativeState).toHaveBeenCalled()
  })
  it('tracks compaction lifecycle and clears a stale context sample until native refresh', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options())); await started(server)
    server().emit('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 100, outputTokens: 10 }, last: { inputTokens: 100, outputTokens: 10 }, modelContextWindow: 200000 } })
    await expect(session.compact(options([]))).rejects.toThrow('当前任务')
    server().item('started', { type: 'contextCompaction', id: 'compact1' })
    expect(session.state.compaction.status).toBe('running')
    expect(session.state.usage.last).toBeUndefined()
    expect(session.state.usage.contextWindow).toBe(200000)
    server().item('completed', { type: 'contextCompaction', id: 'compact1' })
    expect(session.state.compaction.status).toBe('completed')
    server().end(); await first
    await session.compact(options([]))
    expect(server().calls.at(-1)).toMatchObject({ method: 'thread/compact/start', params: { threadId: 'thread' } })
    server().emit('turn/started', { turn: { id: 'manual-compact' } })
    server().emit('item/started', { turnId: 'manual-compact', item: { type: 'contextCompaction', id: 'compact2' } })
    server().emit('item/completed', { turnId: 'manual-compact', item: { type: 'contextCompaction', id: 'compact2' } })
    server().emit('turn/completed', { turn: { id: 'manual-compact', status: 'completed' } })
    expect(session.state.compaction.status).toBe('completed')
    expect((await collect(session.stream(options([])))).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
  })
  it('publishes native whole-turn timing and handles a final usage notification after completion', async () => {
    const { session, server, deps } = setup()
    const result = collect(session.stream(options())); await started(server)
    server().emit('turn/completed', { turn: { id: 'turn1', status: 'completed', durationMs: 4000 } })
    await result
    server().emit('thread/tokenUsage/updated', { turnId: undefined, tokenUsage: {
      total: { inputTokens: 100, outputTokens: 80 }, last: { inputTokens: 100, outputTokens: 80 }, modelContextWindow: 200000,
    } })
    expect(session.state.usage.lastTurn).toEqual({ turnId: 'turn1', outputTokens: 80, durationMs: 4000 })
    expect(deps.publishNativeState).toHaveBeenLastCalledWith(expect.objectContaining({
      usage: expect.objectContaining({ lastTurn: { turnId: 'turn1', outputTokens: 80, durationMs: 4000 } }),
    }))
  })
  it('computes native whole-turn timing from start and completion timestamps', async () => {
    const { session, server } = setup()
    const result = collect(session.stream(options())); await started(server)
    server().emit('thread/tokenUsage/updated', { tokenUsage: {
      total: { inputTokens: 100, outputTokens: 80 }, last: { inputTokens: 100, outputTokens: 80 }, modelContextWindow: 200000,
    } })
    server().emit('turn/completed', { turn: {
      id: 'turn1', status: 'completed', durationMs: null, startedAt: 1_000, completedAt: 1_004,
    } })
    await result
    expect(session.state.usage.lastTurn).toEqual({ turnId: 'turn1', outputTokens: 80, durationMs: 4000 })
  })
  it('uses the observed wall clock only when the native turn omits all timing', async () => {
    let now = 10_000
    const { session, server } = setup({ now: () => now })
    const result = collect(session.stream(options())); await started(server)
    server().emit('thread/tokenUsage/updated', { tokenUsage: {
      total: { inputTokens: 100, outputTokens: 80 }, last: { inputTokens: 100, outputTokens: 80 }, modelContextWindow: 200000,
    } })
    now = 14_500
    server().emit('turn/completed', { turn: {
      id: 'turn1', status: 'completed', durationMs: null, startedAt: null, completedAt: null,
    } })
    await result
    expect(session.state.usage.lastTurn).toEqual({ turnId: 'turn1', outputTokens: 80, durationMs: 4500 })
  })
  it('initializes once, streams text without completion duplication, and records a replay boundary', async () => {
    const { session, server, deps } = setup()
    const result = collect(session.stream(options()))
    await started(server)
    server().emit('item/agentMessage/delta', { itemId: 'm', delta: 'hello' })
    server().item('completed', { type: 'agentMessage', id: 'm', text: 'hello world' })
    server().emit('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 8, totalTokens: 108 }, total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 8 }, modelContextWindow: 200000 } })
    server().end()
    const chunks = await result
    expect(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')).toBe('hello world')
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' }, replayState: { response: { codexSessionId: 'thread', codexTurnId: 'turn1', dshSessionId: 'dsh' } } })
    expect(chunks.some(c => c.type === 'usage')).toBe(false)
    expect(deps.publishNativeState).toHaveBeenLastCalledWith(expect.objectContaining({ usage: expect.objectContaining({ consumed: expect.objectContaining({ totalTokens: 108 }), last: expect.objectContaining({ totalTokens: 108 }) }) }))
    expect(deps.onContextWindow).toHaveBeenCalledWith('default', 200000)
    expect(server().calls.slice(0, 3).map(c => c.method)).toContain('initialize')
    expect(server().calls.slice(0, 3).map(c => c.method)).toContain('initialized')
    expect(server().calls.some(c => c.method === 'thread/start')).toBe(true)
    expect(server().calls.find(c => c.method === 'turn/start')?.params).toMatchObject({ model: 'configured-model', effort: 'medium', input: [{ type: 'text', text: 'hello', text_elements: [] }] })
    await collect(session.stream(options()))
    expect(server().calls.filter(c => c.method === 'turn/start')).toHaveLength(1)
  })

  it('mirrors a command, answers approval only once, and continues the same native turn', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options()))
    await started(server)
    const command = { type: 'commandExecution', id: 'cmd', command: 'git status', status: 'inProgress' }
    server().item('started', command)
    const chunks = await first
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'tool-calls' } })
    const callId = mirrorCallId(chunks)
    expect(chunks.find(c => c.type === 'block-end')).toMatchObject({ block: { name: 'codex_tool', id: callId } })
    server().ask('item/commandExecution/requestApproval', 'cmd', { command: 'git status', proposedExecpolicyAmendment: ['git'] })
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waited = session.waitForTool(callId, ask, new AbortController().signal)
    await vi.waitFor(() => expect(server().answers).toHaveLength(1))
    expect(server().answers[0]?.result).toEqual({ decision: 'accept' })
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ callId }), expect.any(AbortSignal))
    server().item('completed', { ...command, status: 'completed', aggregatedOutput: 'clean', exitCode: 0 })
    expect(await waited).toEqual({ text: 'clean', isError: false })
    const next = collect(session.stream(options([])))
    server().item('completed', { type: 'agentMessage', id: 'answer', text: 'done' })
    server().end()
    expect((await next).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(server().calls.filter(c => c.method === 'turn/start')).toHaveLength(1)
  })

  it('services standalone user-input requests through a synthetic mirror call', async () => {
    const askQuestion = vi.fn(async () => ({ answers: [{ id: 'choice', selected: ['A'], custom: 'extra' }] }))
    const { session, server } = setup({ askQuestion })
    const first = collect(session.stream(options()))
    await started(server)
    server().ask('item/tool/requestUserInput', 'question', { questions: [{ id: 'choice', question: 'Which?', header: 'Choice', options: [{ label: 'A', description: 'First' }] }] })
    const callId = mirrorCallId(await first)
    const result = await session.waitForTool(callId, vi.fn(), new AbortController().signal)
    expect(result.isError).toBe(false)
    expect(server().answers[0]?.result).toEqual({ answers: { choice: { answers: ['A', 'extra'] } } })
    expect(askQuestion).toHaveBeenCalledWith([expect.objectContaining({ id: 'choice', question: 'Which?' })], expect.any(AbortSignal))
    server().end()
  })

  it('handles child-thread approval while a parent agent card waits', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options()))
    await started(server)
    server().childParents.set('child', 'thread')
    server().childTurns.set('child', [{ id: 'child-turn', status: 'inProgress' }])
    server().emit('thread/started', { thread: { id: 'child', parentThreadId: 'thread', status: { type: 'active' } } })
    server().emit('turn/started', { threadId: 'child', turn: { id: 'child-turn', status: 'inProgress' } })
    server().item('started', { type: 'collabAgentToolCall', id: 'agent', tool: 'wait' })
    const callId = mirrorCallId(await first)
    server().emit('item/started', { threadId: 'child', turnId: 'child-turn', item: { type: 'fileChange', id: 'edit', status: 'inProgress',
      changes: [{ path: '/workspace/example.txt', kind: { type: 'add' }, diff: 'test' }] } })
    server().ask('item/fileChange/requestApproval', 'edit', { threadId: 'child', turnId: 'child-turn' })
    const ask = vi.fn<AskFn>(async () => 'rejected' as const)
    const waiting = session.waitForTool(callId, ask, new AbortController().signal)
    await vi.waitFor(() => expect(server().answers).toHaveLength(1))
    expect(ask).toHaveBeenCalledOnce()
    expect(ask.mock.calls[0]?.[0]).not.toHaveProperty('callId')
    expect(server().answers[0]?.result).toEqual({ decision: 'decline' })
    server().item('completed', { type: 'collabAgentToolCall', id: 'agent', status: 'completed' })
    await waiting
    server().end()
  })

  it('resumes its own thread and forks inherited history through the saved turn', async () => {
    for (const owner of ['dsh', 'parent']) {
      const reply = { role: 'assistant', content: [], source: { provider: 'codex', replayState: nativeReplayState('old-thread', owner, 'old-turn') } } as unknown as RequestMessage
      const state = initialNativeState()
      state.agents.child = { threadId: 'child', parentThreadId: 'old-thread', status: 'completed' }
      state.tools.tool = { threadId: 'old-thread', turnId: 'old-turn', itemId: 'tool', type: 'commandExecution', status: 'completed', output: 'previous output', truncated: false, messages: [] }
      state.diff = { turnId: 'old-turn', text: 'previous diff', truncated: false }
      const { session, server } = setup({ nativeState: state })
      const result = collect(session.stream(options([reply, user()])))
      await vi.waitFor(() => expect(server().calls.some(c => c.method === 'turn/start')).toBe(true))
      const call = server().calls.find(c => c.method === (owner === 'dsh' ? 'thread/resume' : 'thread/fork'))
      expect(call?.params).toMatchObject({ threadId: 'old-thread', excludeTurns: true })
      if (owner === 'parent') expect(call?.params.lastTurnId).toBe('old-turn')
      expect(Object.keys(session.state.agents)).toEqual(owner === 'parent' ? [] : ['child'])
      expect(Object.keys(session.state.tools)).toEqual(owner === 'parent' ? [] : ['tool'])
      expect(session.state.diff).toEqual(owner === 'parent' ? undefined : state.diff)
      server().emit('turn/completed', { threadId: owner === 'parent' ? 'fork' : 'old-thread', turn: { id: 'turn1', status: 'completed' } })
      await result
    }
  })

  it('releases input on definitive model rejection and retries the same message', async () => {
    const { session, server } = setup()
    const initial = collect(session.stream(options()))
    await started(server); server().end(); await initial
    server().onStart = async () => { throw new RpcError(-32600, 'model unavailable') }
    await expect(collect(session.stream(options([user('u2')], { model: 'missing' })))).rejects.toThrow('model unavailable')
    expect(session.sentMessageIds.has('u1')).toBe(true)
    expect(session.sentMessageIds.has('u2')).toBe(false)
    server().onStart = undefined
    const retry = collect(session.stream(options([user('u2')])))
    await vi.waitFor(() => expect(server().counter).toBe(2)); server().end(); await retry
    expect(session.sentMessageIds.has('u2')).toBe(true)
  })

  it('does not submit partially prepared images after cancellation, and permits retry', async () => {
    let release!: (data: Uint8Array) => void
    const readImage = vi.fn(() => new Promise<Uint8Array>(resolve => { release = resolve }))
    const { session, server } = setup({ readImage })
    const controller = new AbortController()
    const messages = [user('u1', [{ type: 'image', attachment: { attachmentId: 'img', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }])]
    const result = collect(session.stream(options(messages, { signal: controller.signal })))
    await vi.waitFor(() => expect(readImage).toHaveBeenCalledOnce())
    controller.abort(); release(new Uint8Array([1]))
    expect((await result).at(-1)).toMatchObject({ reason: { kind: 'aborted' } })
    expect(server().calls.some(c => c.method === 'turn/start')).toBe(false)
    expect(session.sentMessageIds.size).toBe(0)
    readImage.mockResolvedValue(new Uint8Array([1]))
    const retry = collect(session.stream(options(messages)))
    await started(server); server().end(); await retry
    const input = record(server().calls.find(c => c.method === 'turn/start')?.params).input
    expect(input).toEqual([{ type: 'image', url: 'data:image/png;base64,AQ==' }])
  })

  it('interrupts an in-flight turn, drops late events, and waits before the next turn', async () => {
    const { session, server } = setup()
    const controller = new AbortController()
    const first = collect(session.stream(options(undefined, { signal: controller.signal })))
    await started(server)
    server().emit('item/agentMessage/delta', { itemId: 'm', delta: 'partial' })
    controller.abort()
    expect((await first).at(-1)).toMatchObject({ reason: { kind: 'aborted' } })
    expect(server().calls.some(c => c.method === 'turn/interrupt')).toBe(true)
    server().emit('item/agentMessage/delta', { itemId: 'm', delta: 'stale' })
    const second = collect(session.stream(options([user('u2')])))
    expect(server().counter).toBe(1)
    server().end('interrupted')
    await vi.waitFor(() => expect(server().counter).toBe(2)); server().end()
    expect((await second).some(c => c.type === 'text-delta' && c.text.includes('stale'))).toBe(false)
  })

  it('marks process death readable and retains submitted ids/checkpoint', async () => {
    const { session, server } = setup()
    const result = collect(session.stream(options()))
    const rejected = expect(result).rejects.toThrow('crashed')
    await started(server); server().handlers.failure(new Error('crashed')); await rejected
    expect(session.replaceable).toBe(true)
    expect(session.sentMessageIds.has('u1')).toBe(true)
    expect(session.checkpoint?.codexSessionId).toBe('thread')
    expect(server().closed).toBe(true)
  })

  it('queues newly typed input until the previous native turn completes', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options()))
    await started(server)
    server().item('started', { type: 'commandExecution', id: 'cmd', command: 'pwd' })
    const callId = mirrorCallId(await first)
    server().item('completed', { type: 'commandExecution', id: 'cmd', exitCode: 0, aggregatedOutput: '/workspace' })
    await session.waitForTool(callId, vi.fn(), new AbortController().signal)
    const second = collect(session.stream(options([user('u2', [{ type: 'text', text: 'follow up' }])])))
    await vi.waitFor(() => expect(server().calls.filter(c => c.method === 'turn/start')).toHaveLength(1))
    server().end()
    await vi.waitFor(() => expect(server().counter).toBe(2))
    expect(server().calls.filter(c => c.method === 'turn/start')[1]?.params.input).toEqual([{ type: 'text', text: 'follow up', text_elements: [] }])
    server().end()
    expect((await second).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect([...session.sentMessageIds]).toEqual(['u1', 'u2'])
  })

  it('does not replay ambiguously submitted input after a transport failure', async () => {
    const { session, server } = setup()
    const first = collect(session.stream(options()))
    await started(server); server().end(); await first
    server().onStart = async () => { throw new Error('connection lost before acknowledgement') }
    await expect(collect(session.stream(options([user('u2')])))).rejects.toThrow('connection lost')
    expect(session.sentMessageIds.has('u2')).toBe(true)
    expect(session.replaceable).toBe(true)
    expect(server().closed).toBe(true)
  })

  it('replaces a failed process only after teardown, resumes its checkpoint and never replays submitted input', async () => {
    let durable = initialNativeState()
    const created: ReturnType<typeof setup>[] = []
    const agent = { id: 'dsh', session: { id: 'dsh', header: { cwd: '/workspace' } } } as Agent
    const registry = new SessionRegistry({
      getAgent: () => agent,
      ask: async () => 'unavailable', warn: vi.fn(),
      createSession: (_agent, _id, _cwd, start) => {
        const entry = setup({ ...start, nativeState: durable, publishNativeState: state => { durable = structuredClone(state) } })
        created.push(entry)
        return entry.session
      },
    })
    const first = registry.resolveSession('dsh')
    const interrupted = collect(first.stream(options()))
    const rejected = expect(interrupted).rejects.toThrow('transport lost')
    await started(created[0]!.server)
    created[0]!.server().handlers.failure(new Error('transport lost'))
    await rejected
    let release!: () => void
    const teardown = new Promise<void>(resolve => { release = resolve })
    const dispose = first.dispose.bind(first)
    vi.spyOn(first, 'dispose').mockImplementation(async reason => { await teardown; await dispose(reason) })

    const replacement = registry.resolveSession('dsh')
    expect(replacement).not.toBe(first)
    const continued = collect(replacement.stream(options([user(), user('u2', [{ type: 'text', text: 'fresh input' }])])))
    await Promise.resolve()
    expect(created[1]!.server()).toBeUndefined()
    release()
    await started(created[1]!.server)
    const calls = created[1]!.server().calls
    expect(calls.find(c => c.method === 'thread/resume')?.params.threadId).toBe('thread')
    expect(calls.some(c => c.method === 'thread/start')).toBe(false)
    expect(calls.filter(c => c.method === 'turn/start').map(c => c.params.input)).toEqual([
      [{ type: 'text', text: 'fresh input', text_elements: [] }],
    ])
    expect([...replacement.sentMessageIds]).toEqual(['u1', 'u2'])
    created[1]!.server().end()
    await continued
    await registry.disposeAll()
  })

  it('terminates an unresponsive native turn after cancellation grace expires', async () => {
    const { session, server } = setup({ cancelGraceMs: 10 })
    const controller = new AbortController()
    const first = collect(session.stream(options(undefined, { signal: controller.signal })))
    await started(server); controller.abort(); await first
    await vi.waitFor(() => expect(server().closed).toBe(true))
    await expect(collect(session.stream(options([user('u2')])))).rejects.toThrow('停止回合超时')
    expect(session.replaceable).toBe(true)
    expect(server().calls.filter(c => c.method === 'turn/start')).toHaveLength(1)
  })

  it('returns a native failed turn as a DSH failure and rejects unsupported client requests', async () => {
    const { session, server } = setup()
    const result = collect(session.stream(options()))
    await started(server)
    server().ask('item/tool/call', 'dynamic')
    expect(server().answers[0]?.result).toHaveProperty('error')
    server().emit('item/agentMessage/delta', { threadId: 'child', itemId: 'child-msg', delta: 'private child text' })
    server().emit('turn/completed', { turn: { id: 'turn1', status: 'failed', error: { message: 'provider unavailable' } } })
    const chunks = await result
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'error', failure: { message: 'provider unavailable' } } })
    expect(chunks.some(c => c.type === 'text-delta')).toBe(false)
  })
  it('classifies native failed turns separately from completed content', async () => {
    const { session, server } = setup()
    const result = collect(session.stream(options())); await started(server)
    server().end('failed')
    expect((await result).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(session.state.diagnostics).toContainEqual(expect.objectContaining({ id: 'turn', severity: 'error' }))
  })
})
