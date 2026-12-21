import { setImmediate as drain } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { AssistantStreamAccumulator, assembleAssistantStream, createAssistantMessage, createToolResultMessage, createUserMessage, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, SessionId, SessionLogOffset, SessionSeq, type Session, type SessionEvent, type SessionEventInput } from '@deepseek-ai/dsh-session'
import { RpcError, type AppServer, type ServerHandlers } from '../src/app-server.ts'
import { CodexSession, type StepRequest } from '../src/codex-session.ts'
import { codexCommand } from '../src/commands.ts'
import { initialNativeState } from '../src/native-state.ts'
import { SessionOperations } from '../src/operation-binding.ts'
import { openOperationStore, type Operation } from '../src/operation-store.ts'

const cwd = '/operation-flow', threadId = 'native-thread', model = 'synthetic-model'
const idleThread = { id: threadId, cwd, status: { type: 'idle' }, turns: [], parentThreadId: null, forkedFromId: null,
  attachedToThreadId: null, environments: null, ephemeral: false, canAcceptDirectInput: true }
const ready = { thread: idleThread, cwd, model, runtimeWorkspaceRoots: [cwd] }
const prompt = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const nativeText = (text: string) => ({ type: 'text', text, text_elements: [] })
const turn = (id: string, status = 'inProgress', items: object[] = []) => ({ id, status, items, itemsView: 'full', error: null })
const tool = { type: 'commandExecution', id: 'tool-card', command: 'synthetic', cwd, status: 'inProgress', source: 'agent',
  commandActions: [], aggregatedOutput: null, exitCode: null, processId: null, durationMs: null, pluginId: null, scriptPath: null }

// A cold open gets only serialized table entries and the original host event log.
// No CodexSession, projection, live operation permit or in-process sent set survives.
class MemoryStorage {
  json = '[]'
  async open() {
    const rows = new Map<string, unknown>(JSON.parse(this.json))
    const put = async (key: string, value: unknown) => {
      rows.set(key, structuredClone(value))
      this.json = JSON.stringify([...rows])
    }
    return { close: async () => { rows.clear() }, table: () => ({
      get size() { return rows.size }, get: (key: string) => rows.get(key), entries: () => rows.entries(), put,
      update: async (key: string, transform: (current: unknown) => unknown) => {
        const next = transform(rows.get(key)); await put(key, next); return next
      },
    }) }
  }
}

function host(seed: SessionEvent[], cut = 0) {
  const id = SessionId('flow-owner'), header = buildSessionHeader(id, { cwd, createdAt: 10, isSeeded: cut > 0,
    ...(cut && { parentSession: SessionId('parent') }) })
  const inheritedEventCount = SessionLogOffset(cut)
  const { events } = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  const append = (...[type, data, options]: SessionEventInput) => {
    const candidate = { type, data, ...options, seq: SessionSeq(events.length), time: 10 + events.length } as SessionEvent
    const event = checkSessionLog(id, header, [...events, candidate], inheritedEventCount, 'snapshot').events.at(-1)!
    events.push(event)
    return event
  }
  if (cut && events.length === cut) append('session/end-seed', { inherited: true })
  const journal = vi.fn((type: 'user/message', data: UserMessage, options: { surfaceOp: 'append' }) => append(type, data, options))
  const session = { id, header, inheritedEventCount, get seq() { return SessionLogOffset(events.length) },
    readEvents: async (from = 0, to = events.length) => events.slice(from, to), append: journal } as unknown as Session
  const add = (message: UserMessage) => append('user/message', message, { surfaceOp: 'append' })
  const openTurnStartSeq = () => {
    const last = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
    return last?.type === 'turn/start' ? last.seq : null
  }
  return { session, events, append, add, journal, openTurnStartSeq }
}

type Call = { method: string; params: Record<string, unknown>; atSend: Operation[] }
const cleanups = new Set<() => Promise<void>>()
afterEach(async () => { for (const close of cleanups) await close() })

async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

async function fixture(disk = new MemoryStorage(), seed: SessionEvent[] = [], cut = 0) {
  const { session, events, append, add, journal, openTurnStartSeq } = host(seed, cut)
  const store = await openOperationStore(disk)
  const flush = vi.fn(async () => true), readImage = vi.fn(async (): Promise<Uint8Array> => { throw new Error('unexpected image') })
  let current = true
  const operations = new SessionOperations({ session, cwd, store: async () => store, flush, isCurrent: () => current, openTurnStartSeq })
  const calls: Call[] = [], unexpected: string[] = []
  const sent = (method: string) => calls.filter(call => call.method === method)
  const replies = new Map<string, () => Promise<unknown>>()
  const override = (method: string, reply: () => Promise<unknown>) => replies.set(method, reply)
  let peer!: ServerHandlers, policy = { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' } }
  const startServer = vi.fn((handlers: ServerHandlers): AppServer => {
    peer = handlers
    return {
      async request(method, params) {
        // Capture at entry, not after awaiting the server reply. A missing ledger is a test failure,
        // not an exception from the fake transport that could masquerade as a lost reply.
        let atSend: Operation[] = []
        try { atSend = operations.inspect().operations } catch { /* not opened */ }
        calls.push({ method, params: structuredClone(params), atSend })
        const next = replies.get(method)
        if (next) { replies.delete(method); return next() }
        switch (method) {
          case 'initialize': return { userAgent: 'fixture' }
          case 'account/read': return { account: { type: 'chatgpt' } }
          case 'windowsSandbox/readiness': return { status: 'ready' }
          case 'model/list': return { data: [{ model, inputModalities: ['text', 'image'] }], nextCursor: null }
          case 'thread/start': case 'thread/resume': return structuredClone(ready)
          case 'thread/fork': return { ...ready, thread: { ...idleThread, forkedFromId: params.threadId } }
          case 'thread/goal/get': return { goal: null }
          case 'thread/list': case 'thread/turns/list': return { data: [], nextCursor: null }
          case 'thread/read': return { thread: structuredClone(idleThread) }
          case 'thread/settings/update': case 'turn/interrupt': return {}
          case 'turn/start': return { turn: turn(`t${sent(method).length}`) }
          case 'turn/steer': return { turnId: params.expectedTurnId }
          default: unexpected.push(method); throw new Error(`unexpected request: ${method}`)
        }
      },
      notify() {}, respond() { unexpected.push('respond') }, reject() { unexpected.push('reject') }, async close() {},
    }
  })
  const codex = new CodexSession({ operations, cwd, dshSessionId: session.id, provider: 'codex', nativeState: initialNativeState(),
    sentMessageIds: new Set(), after: Promise.resolve(), cancelGraceMs: 2000, isCurrent: () => current, startServer,
    policy: () => policy, readImage,
    askQuestion: async () => { throw new Error('unexpected question') }, publishNativeState: vi.fn(),
    onModels: vi.fn(), onContextWindow: vi.fn(), warn: vi.fn(),
  })
  const definition = codexCommand({ state: () => codex.state, resolve: () => codex, peek: () => codex, rename: () => '' })
  const followup = vi.fn()
  const agent = { session, get status() { return openTurnStartSeq() === null ? 'idle' : 'running' },
    model: { current: () => ({ provider: 'codex', model: 'default' }) }, followup } as unknown as Agent
  let serial = events.filter(event => event.type === 'command/run').length
  async function command(rawInput: string) {
    const commandId = CommandId(`cmd-${++serial}`)
    append('command/run', { commandId, name: 'codex', args: rawInput, source: { kind: 'user' } })
    const result = await definition.handler({ commandId, agent, rawInput, signal: new AbortController().signal, attachments: [] })
    append('command/done', { commandId, ...result })
    return result
  }
  const step = (input?: UserMessage, signal?: AbortSignal) => {
    const request: StepRequest = { messages: input ? [input] : [], signal, model: 'default', currentTurnMessageIds: new Set(input ? [input.id] : []) }
    const pending = collect(codex.stream(request))
    void pending.catch(() => {}) // The test awaits settlement after driving the peer.
    return pending
  }
  const begin = (input: UserMessage, signal?: AbortSignal) => {
    append('turn/start', { turn: 1 }); add(input); append('step/start', { turn: 1, step: 1 })
    return step(input, signal)
  }
  const finish = (id: string, status = 'completed') => peer.notification({ method: 'turn/completed', params: { threadId,
    turn: turn(id, status, status === 'completed' ? [{ type: 'agentMessage', id: `${id}-reply`, text: 'answer' }] : []) } })
  const close = async () => {
    cleanups.delete(close)
    await codex.dispose(); current = false; await store.close()
    expect(unexpected).toEqual([])
  }
  cleanups.add(close)
  const reopen = async () => { await close(); return fixture(disk, JSON.parse(JSON.stringify(events)), cut) }
  return { operations, codex, disk, events, append, add, flush, readImage, journal, command, followup, calls, sent, startServer, override,
    begin, step, finish, reopen, changePolicy: () => { policy = { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } } },
    get peer() { return peer } }
}

function dispatch(call: Call, kind: Operation['kind'], target = threadId) {
  expect(call, `expected a native request for ${kind}`).toBeDefined()
  const active = call.atSend.filter(op => op.phase === 'dispatching')
  expect(active, `${call.method} must have exactly one durable claim at transport entry`).toHaveLength(1)
  const op = active[0]!
  expect(op.kind).toBe(kind)
  if (call.method.startsWith('turn/')) expect(call.params).toMatchObject({ threadId: target, clientUserMessageId: op.operationId })
  return op
}
function stop(chunks: StreamChunk[], codexTurnId: string) {
  const finish = chunks.at(-1)
  expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' }, replayState: { response: {
    dshSessionId: 'flow-owner', codexSessionId: threadId, codexTurnId, operationLedgerVersion: 1, codexTurnCompleted: true,
  } } })
  if (finish?.type !== 'finish') throw new Error('missing finish')
  return finish
}

describe('CodexSession with durable operation binding', () => {
  it('claims creation and input before transport, accepts their exact receipts, marks only an observed native stop', async () => {
    const f = await fixture(), input = prompt('synthetic original')
    const reading = f.begin(input)
    await drain()
    const creation = dispatch(f.sent('thread/start')[0]!, 'thread/start')
    const start = dispatch(f.sent('turn/start')[0]!, 'start')
    expect(f.sent('turn/start')[0]!.params.input).toEqual([nativeText('synthetic original')])
    expect(f.operations.inspect()).toMatchObject({ binding: { threadId }, operations: [
      { operationId: creation.operationId, phase: 'accepted', threadId },
      { operationId: start.operationId, phase: 'accepted', threadId, turnId: 't1', inputs: [{ id: input.id, seq: 1 }] },
    ] })
    expect(f.flush).toHaveBeenCalled()
    f.finish('t1')
    stop(await reading, 't1')
    const idle = (await f.step()).at(-1)
    expect(idle).toMatchObject({ type: 'finish', reason: { kind: 'stop' }, replayState: { response: { operationLedgerVersion: 1 } } })
    expect(idle).not.toHaveProperty('replayState.response.codexTurnCompleted')
    expect(f.disk.json).not.toContain('synthetic original')
  })

  it('cold-resumes the accepted thread without a host reply, and refuses the identical committed input', async () => {
    const f = await fixture(), input = prompt('only send once')
    const reading = f.begin(input)
    await drain()
    f.finish('t1'); await reading
    const before = await f.operations.snapshot()
    expect(before.operations).toMatchObject([{ kind: 'thread/start', phase: 'accepted' }, { kind: 'start', phase: 'accepted', turnId: 't1' }])
    const cold = await f.reopen()
    const retry = cold.step(input)
    await drain()
    expect(cold.sent('thread/resume').map(c => c.params)).toMatchObject([{ cwd, threadId, excludeTurns: true }])
    expect(cold.sent('thread/start')).toHaveLength(0)
    expect(cold.sent('turn/start')).toHaveLength(0)
    await expect(retry).rejects.toThrow(before.operations[1]!.operationId)
    expect(cold.operations.inspect()).toEqual(before)
  })

  it('refuses forged request content even when the user id and current-turn set both match', async () => {
    const f = await fixture(), real = prompt('authorized')
    f.append('turn/start', { turn: 1 }); f.add(real)
    const pending = f.step({ ...prompt('substitution'), id: real.id })
    await drain()
    expect(f.sent('turn/start')).toHaveLength(0)
    await expect(pending).rejects.toThrow(/输入|内容/)
  })

  it('does not submit before the host confirms the original input is durable', async () => {
    const f = await fixture(), durable = Promise.withResolvers<boolean>()
    f.flush.mockImplementationOnce(() => durable.promise)
    const reading = f.begin(prompt('cannot persist'))
    await drain()
    expect(f.flush).toHaveBeenCalled()
    expect(f.sent('turn/start')).toHaveLength(0)
    durable.resolve(false)
    await expect(reading).rejects.toThrow(/记账/)
    expect(f.sent('turn/start')).toHaveLength(0)
    expect(f.operations.inspect().operations.map(op => op.kind)).toEqual(['thread/start'])
  })

  it.each(['initial', 'queued'])('releases a cancelled %s input without waiting for a hung flush or granting a late permit', async path => {
    const f = await fixture(), abort = new AbortController(), durable = Promise.withResolvers<boolean>()
    if (path === 'queued') {
      const active = f.begin(prompt('active parent'))
      await drain()
      f.peer.notification({ method: 'item/started', params: { threadId, turnId: 't1', item: tool } })
      expect((await active).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    } else await f.step()
    const input = prompt('cancel before durability'), starts = f.sent('turn/start').length
    f.flush.mockClear().mockImplementationOnce(() => durable.promise)
    if (path === 'queued') f.add(input)
    const pending = path === 'queued' ? f.step(input, abort.signal) : f.begin(input, abort.signal)
    await drain()
    expect(f.flush).toHaveBeenCalledOnce()
    expect(f.sent('turn/start')).toHaveLength(starts)
    abort.abort()
    await drain()
    // The stream must finish while the original flush is still unresolved. A late
    // success must not even reserve the cancelled message in the real ledger.
    const settled = await Promise.race([pending, drain().then(() => [])])
    expect.soft(settled.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    const cancelled = f.operations.inspect()
    durable.resolve(true); await drain()
    expect.soft(f.sent('turn/interrupt')).toEqual([])
    if (path === 'queued') {
      expect.soft(f.operations.inspect().operations.find(op => op.turnId === 't1')).toMatchObject({ cancelRequested: false, interruptIssued: false })
      f.finish('t1'); await drain()
    }
    expect(f.operations.inspect()).toEqual(cancelled)
    expect(f.operations.inspect().queue).toEqual([])
    expect(f.operations.inspect().operations.some(op => op.inputs.some(i => i.id === input.id) && !['cancelled', 'notSent'].includes(op.phase))).toBe(false)
    expect(f.codex.sentMessageIds.has(input.id)).toBe(false)
    expect(f.sent('turn/start')).toHaveLength(starts)
    expect(f.sent('turn/steer')).toEqual([])
    expect((await pending).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  })

  it('withdraws a prepared operation while its attachment is pending and cannot send when the read finishes', async () => {
    const f = await fixture(), bytes = Promise.withResolvers<Uint8Array>()
    f.readImage.mockImplementationOnce(() => bytes.promise)
    const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'image', attachment: {
      attachmentId: AttachmentId('synthetic-image'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } }] })
    const reading = f.begin(input)
    await drain()
    expect(f.readImage).toHaveBeenCalledOnce()
    const prepared = f.operations.inspect().operations.at(-1)!
    expect(prepared).toMatchObject({ kind: 'start', phase: 'prepared', inputs: [{ id: input.id }] })
    expect((await f.command(`operations cancel ${prepared.operationId}`)).kind).toBe('success')
    bytes.resolve(new Uint8Array([1])); await drain()
    expect(f.sent('turn/start')).toHaveLength(0)
    await expect(reading).rejects.toThrow()
    expect(f.operations.inspect().operations.at(-1)).toMatchObject({ operationId: prepared.operationId, phase: 'cancelled', cancelRequested: true })
    expect(f.codex.sentMessageIds.has(input.id)).toBe(false)
  })

  it.each(['thread/start', 'turn/start'])('keeps a lost %s receipt inspectable by command and blocks cold resubmission', async method => {
    const f = await fixture(), input = prompt('SECRET prompt')
    f.override(method, async () => { throw new Error('SECRET transport failure') })
    await expect(f.begin(input)).rejects.toThrow(/未知|核查/)
    const { operationId } = dispatch(f.sent(method)[0]!, method === 'thread/start' ? 'thread/start' : 'start')
    const snapshot = f.operations.inspect()
    expect(snapshot.operations.at(-1)).toMatchObject({ phase: 'unknown', operationId })
    expect(f.disk.json).not.toContain('SECRET')
    const cold = await f.reopen()
    for (const action of ['operations', `operations ${operationId}`]) {
      const result = await cold.command(action)
      expect(result.kind).toBe('success')
      expect(result.text).toContain(operationId)
      expect(result.text).toMatch(/unknown|未知/)
      expect(result.text).not.toContain('SECRET')
    }
    expect((await cold.command(`operations cancel ${operationId}`)).kind).toBe('error')
    expect((await cold.command(`operations retry ${operationId}`)).kind).toBe('error')
    expect(cold.startServer).not.toHaveBeenCalled()
    expect(await cold.operations.snapshot()).toEqual(snapshot)
    await expect(cold.step(input)).rejects.toThrow(operationId)
    expect(cold.calls.filter(c => /^(thread\/(start|resume|fork)|turn\/)/.test(c.method))).toEqual([])
    expect(cold.operations.inspect()).toEqual(snapshot)
  })

  it('requires the ledger identified by a real stop, rejects foreign ownership and checks the resumed native id', async () => {
    const f = await fixture(), reading = f.begin(prompt('first turn'))
    await drain(); f.finish('t1')
    const chunks = await reading, { replayState } = stop(chunks, 't1')
    const message = createAssistantMessage({ source: { provider: 'codex', model, replayState }, content: [{ type: 'text', text: 'answer' }] })
    const stream = new AssistantStreamAccumulator()
    for (const chunk of chunks) stream.push({ time: 13, chunk })
    f.append('assistant/message', { turn: 1, step: 1, message, stream: [...stream.snapshot()] }, { surfaceOp: 'append' })
    f.append('step/end', { turn: 1, step: 1 }); f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const missing = await fixture(new MemoryStorage(), structuredClone(f.events))
    await expect(missing.step()).rejects.toThrow(/账本/)
    expect(missing.calls.filter(c => c.method.startsWith('thread/'))).toEqual([])
    const foreign = JSON.parse(JSON.stringify(f.events)) as SessionEvent[]
    const reply = foreign.find(e => e.type === 'assistant/message')!
    const foreignReplay = { response: { codexSessionId: threadId, codexTurnId: 't1', dshSessionId: 'other', operationLedgerVersion: 1, codexTurnCompleted: true } }
    reply.data.message = createAssistantMessage({ source: { provider: 'codex', model, replayState: foreignReplay }, content: message.content })
    reply.data.stream = [{ type: 'chunk', time: 20, chunk: { type: 'finish', reason: { kind: 'stop' }, replayState: foreignReplay } }]
    const swapped = await fixture(new MemoryStorage(), foreign)
    await expect(swapped.step()).rejects.toThrow(/历史|归属/)
    expect(swapped.calls.filter(c => c.method.startsWith('thread/'))).toEqual([])
    const cold = await f.reopen()
    cold.override('thread/resume', async () => ({ ...ready, thread: { ...idleThread, id: 'foreign-thread' } }))
    await expect(cold.step()).rejects.toThrow(/恢复|线程/)
    expect(cold.sent('thread/resume').map(c => c.params)).toMatchObject([{ threadId }])
    expect(cold.sent('thread/start')).toHaveLength(0)
    expect(cold.operations.inspect().binding).toEqual({ threadId })
  })

  async function coldThread() {
    const warm = await fixture()
    await warm.step()
    expect(warm.operations.inspect().binding).toEqual({ threadId })
    return warm.reopen()
  }

  it.each(['active', 'missing-status', 'attached', 'remote', 'extra-root', 'other-cwd', 'mixed', 'response-root'])('quarantines a same-id %s resume before goal, child or turn control', async reason => {
    const cold = await coldThread(), before = await cold.operations.snapshot()
    const thread: Record<string, unknown> = { ...idleThread }
    if (reason === 'active') thread.status = { type: 'active', activeFlags: [] }
    if (reason === 'missing-status') delete thread.status
    if (reason === 'attached') thread.attachedToThreadId = 'another-owner'
    if (reason === 'remote') thread.environments = [{ environmentId: 'remote-worker', cwd, runtimeWorkspaceRoots: [cwd] }]
    const local = { environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] }
    if (reason === 'extra-root') thread.environments = [{ ...local, runtimeWorkspaceRoots: [cwd, '/elsewhere'] }]
    if (reason === 'other-cwd') thread.environments = [{ ...local, cwd: '/elsewhere' }]
    if (reason === 'mixed') thread.environments = [local, { ...local, environmentId: 'remote' }]
    cold.override('thread/resume', async () => ({ ...ready, thread, ...(reason === 'response-root' && { runtimeWorkspaceRoots: ['/elsewhere'] }) }))
    const goal = { threadId, objective: 'another active goal', status: 'active', tokenBudget: 100,
      tokensUsed: 1, timeUsedSeconds: 1, createdAt: 1, updatedAt: 2 }
    cold.override('thread/goal/get', async () => {
      cold.override('thread/goal/get', async () => ({ goal }))
      return { goal }
    })
    cold.override('thread/goal/set', async () => ({ goal: { ...goal, status: 'paused', updatedAt: 3 } }))
    const child = { ...idleThread, id: 'foreign-child', parentThreadId: threadId, status: { type: 'active', activeFlags: [] } }
    cold.override('thread/list', async () => ({ data: [child], nextCursor: null }))
    cold.override('thread/read', async () => ({ thread: child }))
    cold.override('thread/turns/list', async () => ({ data: [turn('foreign-child-turn')], nextCursor: null }))
    const attempt = cold.begin(prompt('do not deliver'))
    await drain()
    expect(cold.sent('thread/resume').map(c => c.params)).toMatchObject([{ threadId, cwd }])
    expect(cold.calls.filter(c => /^(thread|turn)\//.test(c.method)).map(c => c.method)).toEqual(['thread/resume'])
    await expect(attempt).rejects.toThrow()
    expect(cold.operations.inspect()).toEqual(before)
    expect(cold.codex.state.threadId).toBeUndefined()
    expect(cold.codex.state.agents).toEqual({})
  })

  it.each([{ environments: null }, { environments: [] }, { environments: [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] }] }])('allows an idle owned resume with environments=$environments', async ({ environments }) => {
    const cold = await coldThread()
    cold.override('thread/resume', async () => ({ ...ready, thread: { ...idleThread, environments } }))
    const reading = cold.begin(prompt('fresh request'))
    await drain()
    expect(cold.sent('thread/resume').map(c => c.params)).toMatchObject([{ threadId, cwd }])
    expect(cold.sent('thread/start')).toHaveLength(0)
    expect(cold.sent('turn/start')).toHaveLength(1)
    dispatch(cold.sent('turn/start')[0]!, 'start')
    cold.finish('t1'); stop(await reading, 't1')
  })

  it('quarantines a foreign turn/started on an idle resumed thread without interrupting it or starting another turn', async () => {
    const cold = await coldThread()
    await cold.step()
    const before = cold.operations.inspect()
    expect(cold.sent('thread/resume')).toHaveLength(1)
    cold.peer.notification({ method: 'turn/started', params: { threadId, turn: turn('foreign-turn') } })
    const attempt = cold.begin(prompt('no second turn'))
    await drain()
    expect(cold.sent('turn/start')).toEqual([])
    await expect(attempt).rejects.toThrow()
    cold.codex.abandonTurn(); await drain()
    expect(cold.sent('turn/interrupt')).toEqual([])
    expect(cold.operations.inspect()).toEqual(before)
  })

  it.each(['thread/resume', 'thread/goal/get'])('quarantines a foreign turn/started during %s before recovery can take control', async method => {
    const cold = await coldThread(), before = await cold.operations.snapshot()
    cold.override(method, async () => {
      cold.peer.notification({ method: 'turn/started', params: { threadId, turn: turn('unowned-live-turn') } })
      return method === 'thread/resume' ? structuredClone(ready) : { goal: null }
    })
    const attempt = cold.begin(prompt('must not follow an unowned turn'))
    await drain()
    expect(cold.sent(method)).toHaveLength(1)
    expect(cold.calls.filter(c => /^(thread|turn)\//.test(c.method)).map(c => c.method)).toEqual(
      method === 'thread/resume' ? ['thread/resume'] : ['thread/resume', 'thread/goal/get'])
    await expect(attempt).rejects.toThrow()
    cold.codex.abandonTurn(); await drain()
    expect(cold.sent('turn/interrupt')).toEqual([])
    expect(cold.operations.inspect()).toEqual(before)
  })

  it('forks only the confirmed inherited stop and cold-resumes the verified child, never the parent', async () => {
    const parent = host([]), replayState = { response: { dshSessionId: 'parent', codexSessionId: 'parent-thread',
      codexTurnId: 'cut', operationLedgerVersion: 1, codexTurnCompleted: true } }
    const message = createAssistantMessage({ source: { provider: 'codex', model, replayState }, content: [{ type: 'text', text: 'parent reply' }] })
    parent.append('turn/start', { turn: 1 }); parent.add(prompt('parent input')); parent.append('step/start', { turn: 1, step: 1 })
    parent.append('assistant/message', { turn: 1, step: 1, message, stream: [
      { type: 'text-chunks', time0: 13, index: 0, dt: [], texts: ['parent reply'] },
      { type: 'chunk', time: 13, chunk: { type: 'finish', reason: { kind: 'stop' }, replayState } },
    ] }, { surfaceOp: 'append' })
    parent.append('step/end', { turn: 1, step: 1 }); parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const child = await fixture(new MemoryStorage(), parent.events, parent.events.length)
    child.override('thread/turns/list', async () => ({ data: [{ id: 'cut', status: 'completed' }], nextCursor: null }))
    await child.step()
    expect(child.sent('thread/fork').map(c => c.params)).toMatchObject([{ threadId: 'parent-thread', lastTurnId: 'cut', excludeTurns: true }])
    const fork = dispatch(child.sent('thread/fork')[0]!, 'thread/fork')
    expect(child.sent('thread/turns/list')[0]!.params).toMatchObject({ threadId, sortDirection: 'desc', limit: 1 })
    expect(child.operations.inspect()).toMatchObject({ binding: { threadId, fork: {
      threadId: 'parent-thread', lastTurnId: 'cut', inheritedEventCount: parent.events.length,
    } }, operations: [{ operationId: fork.operationId, phase: 'accepted', threadId }] })
    const cold = await child.reopen()
    cold.override('thread/resume', async () => ({ ...ready, thread: { ...idleThread, forkedFromId: 'parent-thread' } }))
    await cold.step()
    expect(cold.sent('thread/resume').map(c => c.params)).toMatchObject([{ threadId }])
    expect(cold.sent('thread/fork')).toHaveLength(0)
    expect(cold.sent('thread/start')).toHaveLength(0)
    expect(cold.sent('turn/start')).toHaveLength(0)
  })

  it('restarts under changed permissions only after a matching interrupted terminal and claims a distinct continuation', async () => {
    const f = await fixture(), reading = f.begin(prompt('do not repeat the original'))
    await drain(); f.changePolicy()
    const update = f.codex.refreshPermissions()
    void update.catch(() => {})
    await drain()
    expect(f.sent('turn/interrupt').map(c => c.params)).toEqual([{ threadId, turnId: 't1' }])
    expect(f.sent('turn/interrupt')[0]!.atSend.at(-1)).toMatchObject({ kind: 'start', phase: 'accepted', turnId: 't1', cancelRequested: true, interruptIssued: true })
    f.finish('wrong', 'interrupted'); await drain()
    expect(f.sent('turn/start')).toHaveLength(1)
    f.finish('t1', 'interrupted'); await update
    expect(f.sent('turn/start')).toHaveLength(2)
    const [original, continued] = f.sent('turn/start')
    const start = dispatch(original!, 'start'), continuation = dispatch(continued!, 'continuation')
    expect(continuation.operationId).not.toBe(start.operationId)
    expect(continuation.inputs).toEqual([])
    expect(continued!.params).toMatchObject({ approvalPolicy: 'never', input: [{ type: 'text', text: expect.stringContaining('接续') }] })
    expect(JSON.stringify(continued!.params)).not.toContain('do not repeat the original')
    expect(f.operations.inspect().operations.at(-1)).toMatchObject({ operationId: continuation.operationId, phase: 'accepted', turnId: 't2' })
    f.finish('t1', 'interrupted'); f.finish('t2')
    stop(await reading, 't2')
    expect(f.sent('turn/interrupt')).toHaveLength(1)
    expect(f.sent('turn/start')).toHaveLength(2)
  })

  it('records cancellation before a delayed ack, interrupts the acknowledged turn once and never invents a stop', async () => {
    const f = await fixture(), abort = new AbortController(), receipt = Promise.withResolvers<unknown>()
    f.override('turn/start', () => receipt.promise)
    const reading = f.begin(prompt('cancel while sending'), abort.signal)
    await drain()
    const op = dispatch(f.sent('turn/start')[0]!, 'start')
    expect((await f.command(`operations cancel ${op.operationId}`)).kind).toBe('error')
    expect(f.operations.inspect().operations.at(-1)?.cancelRequested).toBe(false)
    abort.abort(); f.codex.abandonTurn()
    f.peer.notification({ method: 'turn/started', params: { threadId, turn: turn('unconfirmed') } })
    await drain()
    expect(f.operations.inspect().operations.at(-1)).toMatchObject({ phase: 'dispatching', cancelRequested: true, interruptIssued: false })
    expect(f.sent('turn/interrupt')).toEqual([])
    receipt.resolve({ turn: turn('late') }); await drain()
    expect(f.sent('turn/interrupt').map(c => c.params)).toEqual([{ threadId, turnId: 'late' }])
    expect(f.sent('turn/interrupt')[0]!.atSend.at(-1)).toMatchObject({ operationId: op.operationId, turnId: 'late', phase: 'accepted', cancelRequested: true, interruptIssued: true })
    f.codex.abandonTurn(); f.finish('late', 'interrupted'); await drain()
    const finish = (await reading).at(-1)
    expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    expect(finish).not.toHaveProperty('replayState.response.codexTurnCompleted')
    expect(f.sent('turn/interrupt')).toHaveLength(1)
    expect(f.sent('turn/start')).toHaveLength(1)
  })

  it('continues the same host turn after a tool result without re-admitting the original user message', async () => {
    const f = await fixture(), original = prompt('original tool request'), reading = f.begin(original)
    await drain()
    f.peer.notification({ method: 'item/started', params: { threadId, turnId: 't1', item: tool } })
    const chunks = await reading, last = chunks.at(-1)
    if (last?.type !== 'finish' || last.reason.kind !== 'tool-calls') throw new Error('missing tool finish')
    const stream = new AssistantStreamAccumulator()
    for (const chunk of chunks) stream.push({ time: 13, chunk })
    const content = assembleAssistantStream(stream.snapshot()).blocks(), call = content.find(block => block.type === 'tool-call')!
    const message = createAssistantMessage({ source: { provider: 'codex', model, replayState: last.replayState }, content })
    f.append('assistant/message', { turn: 1, step: 1, message, stream: [...stream.snapshot()] }, { surfaceOp: 'append' })
    f.append('tool/call', { turn: 1, step: 1, callId: call.id, name: call.name, arguments: call.arguments })
    f.peer.notification({ method: 'item/completed', params: { threadId, turnId: 't1', item: {
      ...tool, status: 'completed', exitCode: 0, aggregatedOutput: 'result', durationMs: 10,
    } } })
    const result = await f.codex.waitForTool(call.id, async () => { throw new Error('unexpected approval') }, new AbortController().signal)
    expect(result.isError).toBe(false)
    const answer = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: result.text }], isError: false })
    f.append('tool/result', { turn: 1, step: 1, message: answer }, { surfaceOp: 'append' })
    f.append('step/end', { turn: 1, step: 1 }); f.append('step/start', { turn: 1, step: 2 })
    const before = f.operations.inspect()
    const next = collect(f.codex.stream({ model: 'default', messages: [original, message, answer], currentTurnMessageIds: new Set([original.id]) }))
    void next.catch(() => {})
    await drain(); f.finish('t1')
    stop(await next, 't1')
    expect(f.operations.inspect()).toEqual(before)
    expect(f.sent('turn/start')).toHaveLength(1)
    expect(f.sent('turn/steer')).toHaveLength(0)
  })

  async function withQueuedHead() {
    const f = await fixture(), reading = f.begin(prompt('active'))
    await drain()
    f.peer.notification({ method: 'item/started', params: { threadId, turnId: 't1', item: tool } })
    const card = (await reading).at(-1)
    expect(card).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: {
      operationLedgerVersion: 1, codexSessionId: threadId, codexTurnId: 't1',
    } } })
    expect(card).not.toHaveProperty('replayState.response.codexTurnCompleted')
    const second = prompt('queued input')
    const event = f.add(second), pending = f.step(second)
    await drain()
    const state = f.operations.inspect(), queued = state.operations.at(-1)!
    expect(queued).toMatchObject({ kind: 'start', phase: 'queued', inputs: [{ id: second.id, seq: event.seq }] })
    expect(state.queue).toEqual([queued.operationId])
    expect(f.sent('turn/start')).toHaveLength(1)
    return { f, pending, second, state, queued }
  }

  it.each(['send', 'withdraw'])('protects the accepted start and lets a queued operation %s exactly once', async action => {
    const { f, state, pending, queued } = await withQueuedHead()
    expect((await f.command(`operations cancel ${state.operations[1]!.operationId}`)).kind).toBe('error')
    expect(f.operations.inspect()).toEqual(state)
    if (action === 'withdraw') {
      expect((await f.command(`operations cancel ${queued.operationId}`)).kind).toBe('success')
      expect(f.operations.inspect().operations.at(-1)).toMatchObject({ operationId: queued.operationId, phase: 'cancelled', cancelRequested: true })
      expect((await f.command(`operations cancel ${queued.operationId}`)).kind).toBe('error')
    }
    f.finish('t1'); await drain()
    expect(f.operations.inspect().queue).toEqual([])
    expect(f.sent('turn/start')).toHaveLength(action === 'withdraw' ? 1 : 2)
    if (action === 'send') {
      const call = f.sent('turn/start')[1]!
      expect(dispatch(call, 'start').operationId).toBe(queued.operationId)
      expect(call.params.input).toEqual([nativeText('queued input')])
      expect(f.operations.inspect().operations.at(-1)).toMatchObject({ operationId: queued.operationId, phase: 'accepted', turnId: 't2' })
      f.finish('t2')
    }
    stop(await pending, action === 'withdraw' ? 't1' : 't2')
    expect(f.sent('turn/steer')).toEqual([])
    expect(f.sent('turn/interrupt')).toEqual([])
  })

  it('holds the queue through a permission interrupt, then sends its head only after the continuation stops', async () => {
    const { f, pending, queued, state } = await withQueuedHead()
    f.changePolicy()
    const update = f.codex.refreshPermissions()
    void update.catch(() => {})
    await drain()
    expect(f.sent('turn/interrupt').map(c => c.params)).toEqual([{ threadId, turnId: 't1' }])
    expect(f.sent('turn/interrupt')[0]!.atSend[1]).toMatchObject({ operationId: state.operations[1]!.operationId, interruptIssued: true })
    f.finish('unrelated', 'interrupted'); await drain()
    expect(f.sent('turn/start')).toHaveLength(1)
    expect(f.operations.inspect().queue).toEqual([queued.operationId])
    f.finish('t1', 'interrupted'); await update
    expect(f.sent('turn/start')).toHaveLength(2)
    const continuation = f.sent('turn/start')[1]!
    const permit = dispatch(continuation, 'continuation')
    expect(permit.inputs).toEqual([])
    expect(continuation.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, input: [{ text: expect.stringContaining('接续') }] })
    expect(f.operations.inspect()).toMatchObject({ queue: [queued.operationId], operations: [
      { kind: 'thread/start' }, { kind: 'start', turnId: 't1' }, { operationId: queued.operationId, phase: 'queued' },
      { operationId: permit.operationId, phase: 'accepted', turnId: 't2' },
    ] })
    f.finish('t1'); await drain()
    expect(f.sent('turn/start')).toHaveLength(2)
    f.finish('t2'); await drain()
    expect(f.sent('turn/start')).toHaveLength(3)
    const head = f.sent('turn/start')[2]!
    expect(dispatch(head, 'start').operationId).toBe(queued.operationId)
    expect(head.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, input: [nativeText('queued input')] })
    expect(f.operations.inspect().queue).toEqual([])
    const accepted = f.operations.inspect().operations
    expect(accepted).toHaveLength(4)
    expect(accepted.find(op => op.operationId === queued.operationId)).toMatchObject({ kind: 'start', phase: 'accepted', turnId: 't3' })
    expect(accepted.find(op => op.operationId === permit.operationId)).toMatchObject({ kind: 'continuation', phase: 'accepted', turnId: 't2' })
    f.finish('t3'); stop(await pending, 't3')
    expect(f.sent('turn/interrupt')).toHaveLength(1)
    expect(f.sent('turn/start')).toHaveLength(3)
    // Admission order was t1, t3, t2. Only receipt order identifies the actual tail.
    const cold = await f.reopen()
    const idle = (await cold.step()).at(-1)
    expect(cold.sent('thread/resume').map(c => c.params)).toMatchObject([{ threadId, excludeTurns: true }])
    expect(cold.sent('turn/start')).toEqual([])
    expect(cold.codex.checkpoint).toMatchObject({ codexSessionId: threadId, codexTurnId: 't3', dshSessionId: 'flow-owner' })
    expect(idle).toMatchObject({ type: 'finish', replayState: { response: { codexTurnId: 't3', operationLedgerVersion: 1 } } })
    expect(idle).not.toHaveProperty('replayState.response.codexTurnCompleted')
  })

  it('keeps the durable head blocked after failure, including a repeated step, until explicit withdrawal by id', async () => {
    const { f, pending, second, queued } = await withQueuedHead()
    f.finish('t1', 'failed')
    expect((await pending).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    const held = f.operations.inspect()
    expect(held.queue).toEqual([queued.operationId])
    const repeated = f.step(second)
    await drain()
    expect(f.sent('turn/start')).toHaveLength(1)
    await expect(repeated).rejects.toThrow(/队首|排队|撤回/)
    expect((await f.command(`operations retry ${queued.operationId}`)).kind).toBe('error')
    expect(f.operations.inspect()).toEqual(held)
    expect((await f.command(`operations cancel ${queued.operationId}`)).kind).toBe('success')
    expect(f.operations.inspect().queue).toEqual([])
    expect(f.operations.inspect().operations.at(-1)).toMatchObject({ operationId: queued.operationId, phase: 'cancelled' })
    expect(f.sent('turn/start')).toHaveLength(1)
  })

  it('recovers the last accepted turn, not the last admission, even without the live permission transition', async () => {
    // Reproduce the durable ordering independently of whether the live session can yet continue past a queue.
    const disk = new MemoryStorage(), store = await openOperationStore(disk)
    const scope = store.scope({ sessionId: 'flow-owner', createdAt: 10, provider: 'codex' }, cwd)
    const seed = host([]), first = prompt('first'), second = prompt('second')
    seed.append('turn/start', { turn: 1 }); seed.add(first); seed.add(second)
    await scope.bindExisting({ threadId })
    const initial = (await scope.admit({ kind: 'start', threadId, inputs: [{ id: first.id, seq: 1 }] })).operation.operationId
    expect(await scope.claim(initial)).toBe(true)
    await scope.ack(initial, { threadId, turnId: 't1' })
    const queued = (await scope.admit({ kind: 'start', threadId, queued: true, inputs: [{ id: second.id, seq: 2 }] })).operation.operationId
    await scope.cancel(initial)
    expect(await scope.claimInterrupt(initial, 't1')).toBe(true)
    const key = JSON.stringify([initial, 't1', 'interrupted'])
    const continued = (await scope.admit({ kind: 'continuation', threadId, key })).operation.operationId
    expect(await scope.claim(continued)).toBe(true)
    await scope.ack(continued, { threadId, turnId: 't2' })
    expect(await scope.claim(queued, { previousSucceeded: true })).toBe(true)
    await scope.ack(queued, { threadId, turnId: 't3' })
    await store.close()
    const cold = await fixture(disk, seed.events)
    await cold.step()
    expect(cold.sent('turn/start')).toEqual([])
    expect(cold.codex.checkpoint).toMatchObject({ codexSessionId: threadId, codexTurnId: 't3' })
  })

  it.each(['notSent', 'cancelled'] as const)('requires an explicit single-use retry of a cold %s thread/start', async phase => {
    const disk = new MemoryStorage(), store = await openOperationStore(disk)
    const scope = store.scope({ sessionId: 'flow-owner', createdAt: 10, provider: 'codex' }, cwd)
    const { operation: original } = await scope.admit({ kind: 'thread/start' })
    if (phase === 'notSent') await scope.notSent(original.operationId)
    else await scope.cancel(original.operationId)
    const prior = scope.inspect()
    await store.close()
    const blocked = await fixture(disk)
    await expect(blocked.step()).rejects.toThrow(original.operationId)
    expect(blocked.sent('thread/start')).toHaveLength(0)
    const cold = await blocked.reopen()
    const retry = `operations retry ${original.operationId}`
    const declaration = await cold.command(retry)
    expect(declaration.kind).toBe('success')
    expect(declaration.text).toContain(original.operationId)
    expect(declaration.text).toMatch(/下[一]?次初始化/)
    expect((await cold.command(retry)).kind).toBe('error')
    expect(cold.startServer).not.toHaveBeenCalled()
    expect(await cold.operations.snapshot()).toEqual(prior)
    await cold.step()
    expect(cold.sent('thread/start')).toHaveLength(1)
    const next = dispatch(cold.sent('thread/start')[0]!, 'thread/start')
    expect(next.operationId).not.toBe(original.operationId)
    expect(next.retryOf).toBe(original.operationId)
    expect(cold.operations.inspect()).toMatchObject({ binding: { threadId }, operations: [
      { operationId: original.operationId, phase }, { operationId: next.operationId, retryOf: original.operationId, phase: 'accepted', threadId },
    ] })
    expect((await cold.command(retry)).kind).toBe('error')
    await cold.step()
    expect(cold.sent('thread/start')).toHaveLength(1)
    expect(cold.sent('turn/start')).toEqual([])
  })

  async function finalPlan() {
    const f = await fixture()
    expect((await f.command('plan')).kind).toBe('success')
    const reading = f.begin(prompt('prepare a plan'))
    await drain()
    expect(f.sent('turn/start')[0]!.params).toMatchObject({ collaborationMode: { mode: 'plan' } })
    f.peer.notification({ method: 'turn/plan/updated', params: { threadId, turnId: 't1', plan: [] } })
    f.peer.notification({ method: 'item/completed', params: { threadId, turnId: 't1', item: {
      type: 'plan', id: 'final-plan', text: 'SECRET confirmed plan',
    } } })
    f.finish('t1')
    const chunks = await reading, { replayState } = stop(chunks, 't1')
    const stream = new AssistantStreamAccumulator()
    for (const chunk of chunks) stream.push({ time: 15, chunk })
    const message = createAssistantMessage({ source: { provider: 'codex', model, replayState }, content: assembleAssistantStream(stream.snapshot()).blocks() })
    f.append('assistant/message', { turn: 1, step: 1, message, stream: [...stream.snapshot()] }, { surfaceOp: 'append' })
    f.append('step/end', { turn: 1, step: 1 }); f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(f.codex.state.plan).toMatchObject({ final: true, text: 'SECRET confirmed plan' })
    return f
  }

  it.each(['success', 'throw'])('submits a confirmed plan only once across concurrent execute and switching back to plan (followup: %s)', async outcome => {
    const f = await finalPlan(), mode = Promise.withResolvers<unknown>(), deliveries: Call[] = []
    f.followup.mockImplementation((message: UserMessage) => {
      deliveries.push({ method: 'followup', params: { message }, atSend: f.operations.inspect().operations })
      if (outcome === 'throw') throw new Error('SECRET host acknowledgement lost')
    })
    f.override('thread/settings/update', () => mode.promise)
    const first = f.command('execute')
    await drain()
    expect(f.sent('thread/settings/update').at(-1)?.params).toMatchObject({ collaborationMode: { mode: 'default' } })
    expect(f.followup).not.toHaveBeenCalled()
    const concurrent = f.command('execute')
    await drain(); mode.resolve({})
    const result = await first
    expect(result.kind, result.text).toBe(outcome === 'throw' ? 'error' : 'success')
    expect.soft(result.text).not.toContain('SECRET')
    expect((await concurrent).kind).toBe('error')
    expect(f.followup).toHaveBeenCalledOnce()
    expect(f.followup.mock.calls[0]![0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: expect.stringContaining('确认') }] })
    const before = f.operations.inspect()
    expect((await f.command('plan')).kind).toBe('success')
    expect.soft((await f.command('execute')).kind).toBe('error')
    expect.soft(f.followup).toHaveBeenCalledOnce()
    expect(f.sent('turn/start')).toHaveLength(1)
    expect(f.sent('turn/steer')).toEqual([])
    const op = dispatch(deliveries[0]!, 'planExecute')
    expect(before.operations.filter(o => o.kind === 'planExecute')).toMatchObject([
      { operationId: op.operationId, phase: outcome === 'throw' ? 'unknown' : 'accepted' },
    ])
    expect(f.operations.inspect()).toEqual(before)
    expect(f.disk.json).not.toContain('SECRET')
    const cold = await f.reopen()
    expect(await cold.operations.snapshot()).toEqual(before)
    expect((await cold.command(`operations ${op.operationId}`)).text).toContain(op.operationId)
    expect(cold.followup).not.toHaveBeenCalled()
  })

  it('does not inject a plan followup into a manual host turn opened while execute changes mode', async () => {
    const f = await finalPlan(), mode = Promise.withResolvers<unknown>()
    f.override('thread/settings/update', () => mode.promise)
    const executing = f.command('execute')
    await drain()
    expect(f.sent('thread/settings/update').at(-1)?.params).toMatchObject({ collaborationMode: { mode: 'default' } })
    f.append('turn/start', { turn: 2 }); f.add(prompt('different manual task'))
    mode.resolve({})
    expect.soft((await executing).kind).toBe('error')
    expect(f.followup).not.toHaveBeenCalled()
    expect(f.operations.inspect().operations.filter(op => op.kind === 'planExecute' && !['cancelled', 'notSent'].includes(op.phase))).toEqual([])
    expect(f.sent('turn/start')).toHaveLength(1)
  })

  async function childControl() {
    const f = await fixture(), reading = f.begin(prompt('active parent'))
    await drain()
    const child = { ...idleThread, id: 'child', parentThreadId: threadId, status: { type: 'active', activeFlags: [] } }
    f.peer.notification({ method: 'thread/started', params: { thread: child } })
    f.peer.notification({ method: 'turn/started', params: { threadId: child.id, turn: turn('child-turn') } })
    const send = () => {
      // Re-arm the same valid target even on a duplicate; a missing read reply
      // must not masquerade as suppression by the ledger.
      f.override('thread/read', async () => ({ thread: child }))
      f.override('thread/turns/list', async () => ({ data: [turn('child-turn')], nextCursor: null }))
      return f.command('agent-message child SECRET child instruction')
    }
    const finish = async () => {
      // The parent boundary and disposal both re-read known children. Retire
      // any unused duplicate probes so those scans see the completed child.
      const idle = async () => {
        f.override('thread/read', idle)
        return { thread: { ...child, status: { type: 'idle' } } }
      }
      const completed = async () => {
        f.override('thread/turns/list', completed)
        return { data: [turn('child-turn', 'completed')], nextCursor: null }
      }
      f.override('thread/read', idle); f.override('thread/turns/list', completed)
      f.peer.notification({ method: 'turn/completed', params: { threadId: child.id, turn: turn('child-turn', 'completed') } })
      f.finish('t1'); stop(await reading, 't1')
      expect(f.sent('turn/start')).toHaveLength(1)
      expect(f.sent('turn/interrupt')).toEqual([])
      expect(f.followup).not.toHaveBeenCalled()
      expect(f.disk.json).not.toContain('SECRET')
    }
    return { f, send, finish }
  }

  it('claims a childSteer before sending to the verified child, never journalling it as parent input', async () => {
    const { f, send, finish } = await childControl()
    expect((await send()).kind).toBe('success')
    await finish()
    expect(f.sent('turn/steer')).toHaveLength(1)
    const call = f.sent('turn/steer')[0]!
    expect(call.params).toMatchObject({ expectedTurnId: 'child-turn', input: [nativeText('SECRET child instruction')] })
    const claim = dispatch(call, 'childSteer', 'child')
    expect(f.operations.inspect().operations.at(-1)).toMatchObject({ kind: 'childSteer', operationId: claim.operationId, phase: 'accepted' })
    expect(f.journal).not.toHaveBeenCalled()
  })

  it('never resends an agent-message after losing its child receipt, including after reopening the ledger', async () => {
    const { f, send, finish } = await childControl()
    f.override('turn/steer', async () => { throw new Error('SECRET transport failure') })
    const result = await send(), before = f.operations.inspect(), retry = await send()
    expect(result.kind).toBe('error')
    expect.soft(result.text).not.toContain('SECRET')
    expect.soft(retry.kind).toBe('error')
    expect.soft(f.sent('turn/steer')).toHaveLength(1)
    const call = f.sent('turn/steer')[0]!
    expect(call.params).toMatchObject({ threadId: 'child', expectedTurnId: 'child-turn', input: [nativeText('SECRET child instruction')] })
    const op = dispatch(call, 'childSteer', 'child')
    expect(before.operations.at(-1)).toMatchObject({ operationId: op.operationId, phase: 'unknown', kind: 'childSteer' })
    expect(f.operations.inspect()).toEqual(before)
    expect(f.journal).not.toHaveBeenCalled()
    await finish()
    const cold = await f.reopen()
    expect(await cold.operations.snapshot()).toEqual(before)
    const detail = await cold.command(`operations ${op.operationId}`)
    expect(detail.text).toContain(op.operationId)
    expect(detail.text).not.toContain('SECRET')
    expect((await cold.command('agent-message child SECRET child instruction')).kind).toBe('error')
    expect(cold.sent('turn/steer')).toEqual([])
    expect(cold.sent('turn/start')).toEqual([])
    expect(cold.operations.inspect()).toEqual(before)
  })

  it('records an explicit multi-agent v2 denial as not sent and still permits an unrelated parent steer', async () => {
    const { f, send, finish } = await childControl()
    f.override('turn/steer', async () => { throw new RpcError(-32600, 'direct app-server input is not allowed for multi-agent v2 sub-agents') })
    expect(await send()).toMatchObject({ kind: 'error', text: expect.stringContaining('multi-agent v2') })
    expect((await send()).kind).toBe('error')
    expect(f.sent('turn/steer')).toHaveLength(1)
    expect((await f.command('steer unrelated parent input')).kind).toBe('success')
    const [child, parent] = f.sent('turn/steer')
    expect(child!.params).toMatchObject({ threadId: 'child', expectedTurnId: 'child-turn' })
    expect(parent!.params).toMatchObject({ threadId, expectedTurnId: 't1', input: [nativeText('unrelated parent input')] })
    const denied = dispatch(child!, 'childSteer', 'child'), accepted = dispatch(parent!, 'steer')
    expect(f.operations.inspect().operations.slice(-2)).toMatchObject([
      { kind: 'childSteer', operationId: denied.operationId, phase: 'notSent' },
      { kind: 'steer', operationId: accepted.operationId, phase: 'accepted' },
    ])
    expect(f.journal).toHaveBeenCalledOnce()
    await finish()
  })

  it('does not turn a lost steer acknowledgement into a fresh user event or a second delivery', async () => {
    const f = await fixture(), reading = f.begin(prompt('active'))
    await drain()
    f.override('turn/steer', async () => { throw new Error('SECRET reply lost') })
    const first = await f.command('steer SECRET correction')
    expect(first.kind).toBe('error')
    expect(first.text).not.toContain('SECRET')
    const op = dispatch(f.sent('turn/steer')[0]!, 'steer')
    const state = f.operations.inspect()
    expect(state.operations.at(-1)).toMatchObject({ phase: 'unknown', journalStatus: 'none', operationId: op.operationId })
    expect((await f.command('steer SECRET correction')).kind).toBe('error')
    const check = await f.command(`operations ${op.operationId}`)
    expect(check.kind).toBe('success')
    expect(check.text).toContain(op.operationId)
    expect(check.text).not.toContain('SECRET')
    expect(f.operations.inspect()).toEqual(state)
    expect(f.journal).not.toHaveBeenCalled()
    expect(f.sent('turn/steer')).toHaveLength(1)
    expect(f.sent('turn/start')).toHaveLength(1)
    f.finish('t1'); stop(await reading, 't1')
  })

  it.each(['append', 'flush'])('repairs a failed host %s through a new slash invocation, never sending a second steer', async fault => {
    const f = await fixture(), reading = f.begin(prompt('active'))
    await drain()
    if (fault === 'append') f.journal.mockImplementationOnce(() => { throw new Error('SECRET append') })
    else f.flush.mockRejectedValueOnce(new Error('SECRET flush'))
    const result = await f.command('steer SECRET correction')
    const op = dispatch(f.sent('turn/steer')[0]!, 'steer')
    expect(result).toMatchObject({ kind: 'error', text: expect.stringContaining(op.operationId) })
    expect(result.text).not.toContain('SECRET')
    expect(f.sent('turn/steer')[0]!.params).toMatchObject({ expectedTurnId: 't1', input: [nativeText('SECRET correction')] })
    expect(f.operations.inspect().operations.at(-1)).toMatchObject({ operationId: op.operationId, phase: 'accepted', commandId: 'cmd-1', journalStatus: 'pending' })
    expect((await f.command('steer SECRET correction')).kind).toBe('success')
    expect(f.operations.inspect().operations.at(-1)).toMatchObject({ operationId: op.operationId, phase: 'accepted', journalStatus: 'done' })
    expect(f.events.filter(e => e.type === 'user/message').slice(1)).toMatchObject([{ surfaceOp: 'append', data: {
      id: op.inputs[0]!.id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SECRET correction' }],
    } }])
    expect(op.inputs[0]!.id).not.toBe(op.operationId)
    expect(f.sent('turn/steer')).toHaveLength(1)
    expect(f.sent('turn/start')).toHaveLength(1)
    expect(f.followup).not.toHaveBeenCalled()
    expect(f.disk.json).not.toContain('SECRET')
    f.finish('t1'); stop(await reading, 't1')
  })
})
