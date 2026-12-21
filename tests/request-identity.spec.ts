import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CodexSession } from '../src/codex-session.ts'
import type { CodexSessionDeps, StepRequest } from '../src/codex-session.ts'
import type { AppServer, ServerHandlers } from '../src/app-server.ts'
import { initialNativeState } from '../src/native-state.ts'

const message = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] } as unknown as RequestMessage
const request = (messages: RequestMessage[] = [message]): StepRequest => ({ messages, model: 'default', currentTurnMessageIds: new Set(['u1']) })
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
function card(chunks: StreamChunk[]): string {
  const cards = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'codex_tool')
  expect(cards).toHaveLength(1)
  const chunk = cards[0]!
  if (chunk.type !== 'block-end' || chunk.block.type !== 'tool-call') throw new Error('missing tool card')
  expect(chunk.block.id).toEqual(expect.any(String))
  expect(chunk.block.id.length).toBeGreaterThan(0)
  return chunk.block.id
}
class FakeServer implements AppServer {
  answers: { id: string | number; result: unknown }[] = []
  calls: { method: string; params: Record<string, unknown> }[] = []
  parent: string | undefined = 'root'
  childStatus = 'active'
  childTurn = 'child-turn'
  onRead?: () => Promise<void>
  counter = 0
  constructor(readonly handlers: ServerHandlers) {}
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params })
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'root' }, model: 'model', reasoningEffort: 'medium' }
    if (method === 'turn/start') return { turn: { id: `turn${++this.counter}` } }
    if (method === 'model/list') return { data: [{ model: 'model', inputModalities: ['text'] }], nextCursor: null }
    if (method === 'thread/read') {
      await this.onRead?.()
      return { thread: { id: 'child', parentThreadId: this.parent, status: { type: this.childStatus } } }
    }
    if (method === 'thread/turns/list') return { data: [{ id: this.childTurn, status: 'inProgress' }], nextCursor: null }
    if (method === 'thread/list') return { data: [], nextCursor: null }
    return {}
  }
  notify(): void {}
  respond(id: string | number, result: unknown): void { this.answers.push({ id, result }) }
  reject(id: string | number, reason: string): void { this.answers.push({ id, result: { error: reason } }) }
  async close(): Promise<void> {}
  emit(method: string, params: Record<string, unknown>): void { this.handlers.notification({ method, params }) }
  item(phase: 'started' | 'completed', item: Record<string, unknown>): void {
    this.emit(`item/${phase}`, { threadId: 'root', turnId: 'turn1', item })
  }
  ask(id: string, params: Record<string, unknown>, method = 'item/commandExecution/requestApproval'): void {
    this.handlers.request({ id, method, params })
  }
}
const sessions: CodexSession[] = []
afterEach(async () => { for (const session of sessions.splice(0)) await session.dispose() })
function fixture(child?: { parentThreadId: string; activeTurnId: string }) {
  let server!: FakeServer
  const state = initialNativeState()
  if (child) state.agents.child = { threadId: 'child', status: 'running', ...child }
  const deps: CodexSessionDeps = {
    dshSessionId: 'fixture', cwd: '/fixture', provider: 'codex', sentMessageIds: new Set(), after: Promise.resolve(), cancelGraceMs: 50,
    nativeState: state, publishNativeState: vi.fn(), startServer: handlers => (server = new FakeServer(handlers)),
    policy: () => ({}), readImage: async () => new Uint8Array(), onModels: vi.fn(), onContextWindow: vi.fn(),
    askQuestion: vi.fn(async () => undefined), warn: vi.fn(),
  }
  const session = new CodexSession(deps)
  sessions.push(session)
  return { session, deps, server: () => server }
}
async function start(f: ReturnType<typeof fixture>) {
  const stream = collect(f.session.stream(request()))
  await vi.waitFor(() => expect(f.server()?.counter).toBe(1), { interval: 1, timeout: 500 })
  return { stream }
}
const command = { type: 'commandExecution', id: 'cmd', command: 'fixture', status: 'inProgress' }
const rootRequest = { threadId: 'root', turnId: 'turn1', itemId: 'cmd', command: 'fixture' }
const answered = async (server: FakeServer, id: string) => {
  await vi.waitFor(() => expect(server.answers.some(a => a.id === id)).toBe(true), { interval: 1, timeout: 500 })
}
const childRequest = { threadId: 'child', turnId: 'child-turn', itemId: 'edit', command: 'fixture' }

describe('approval request identity and independent outcomes', () => {
  it.each([
    ['unknown child', { threadId: 'unknown', turnId: 'child-turn', itemId: 'edit' }, undefined],
    ['wrong parent', { threadId: 'child', turnId: 'child-turn', itemId: 'edit' }, { parentThreadId: 'other', activeTurnId: 'child-turn' }],
    ['old child turn', { threadId: 'child', turnId: 'old', itemId: 'edit' }, { parentThreadId: 'root', activeTurnId: 'child-turn' }],
    ['missing child turn', { threadId: 'child', itemId: 'edit' }, { parentThreadId: 'root', activeTurnId: 'child-turn' }],
    ['missing thread', { turnId: 'turn1', itemId: 'cmd' }, undefined],
    ['old root turn', { ...rootRequest, turnId: 'old' }, undefined],
    ['missing root turn', { threadId: 'root', itemId: 'cmd' }, undefined],
    ['missing item', { threadId: 'root', turnId: 'turn1' }, undefined],
  ])('rejects %s without asking or granting', async (_label, params, child) => {
    const f = fixture(child)
    const { stream: first } = await start(f)
    f.server().item('started', command)
    const id = card(await first)
    f.server().ask('req', params)
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    await answered(f.server(), 'req')
    f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    await waiting
    expect(ask).not.toHaveBeenCalled()
    expect(f.server().answers.filter(a => a.id === 'req')).toHaveLength(1)
    expect(f.server().answers.some(a => (a.result as { decision?: string }).decision === 'accept')).toBe(false)
  })
  it('permits a known child with matching parent and active child turn', async () => {
    const f = fixture({ parentThreadId: 'root', activeTurnId: 'child-turn' })
    const { stream: first } = await start(f)
    f.server().item('started', command)
    const id = card(await first)
    f.server().ask('req', childRequest)
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    await answered(f.server(), 'req')
    f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    await waiting
    expect(ask).toHaveBeenCalledOnce()
    expect(f.server().calls).toContainEqual(expect.objectContaining({ method: 'thread/read', params: expect.objectContaining({ threadId: 'child' }) }))
    expect(f.server().calls).toContainEqual(expect.objectContaining({ method: 'thread/turns/list', params: expect.objectContaining({ threadId: 'child' }) }))
    expect(f.server().answers).toEqual([{ id: 'req', result: { decision: 'accept' } }])
  })
  it.each([
    ['native turn mismatch', { childTurn: 'different-turn' }],
    ['native notLoaded', { childStatus: 'notLoaded' }],
    ['native parent missing', { parent: undefined }],
    ['native parent mismatch', { parent: 'unrelated' }],
  ])('rejects child approval on %s', async (_label, native) => {
    const f = fixture({ parentThreadId: 'root', activeTurnId: 'child-turn' })
    const { stream: first } = await start(f)
    Object.assign(f.server(), native)
    f.server().item('started', command)
    const id = card(await first)
    f.server().ask('req', childRequest)
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    void waiting.catch(() => undefined)
    await answered(f.server(), 'req')
    f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    await waiting
    expect(ask).not.toHaveBeenCalled()
    expect(f.server().answers.filter(a => a.id === 'req')).toHaveLength(1)
    expect(f.server().answers.some(a => (a.result as { decision?: string }).decision === 'accept')).toBe(false)
  })
  it.each(['cancelled', 'completed'])('does not approve if the root turn is %s during native identity read', async ending => {
    const f = fixture({ parentThreadId: 'root', activeTurnId: 'child-turn' })
    const { stream: first } = await start(f)
    f.server().item('started', command)
    const id = card(await first)
    const gate = Promise.withResolvers<void>()
    f.server().onRead = () => gate.promise
    f.server().ask('req', childRequest)
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    void waiting.catch(() => undefined)
    try {
      await vi.waitFor(() => expect(f.server().calls).toContainEqual(expect.objectContaining({ method: 'thread/read', params: expect.objectContaining({ threadId: 'child' }) })), { interval: 1, timeout: 250 })
      if (ending === 'cancelled') f.session.abandonTurn()
      else f.server().emit('turn/completed', { threadId: 'root', turn: { id: 'turn1', status: 'completed' } })
      gate.resolve()
      await answered(f.server(), 'req')
      expect(f.server().answers.some(a => (a.result as { decision?: string }).decision === 'accept')).toBe(false)
      expect(ask).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    }
  })
  it('does not grant if the child turn ends while its approval answer is pending', async () => {
    const f = fixture({ parentThreadId: 'root', activeTurnId: 'child-turn' })
    const { stream: first } = await start(f)
    f.server().item('started', command)
    const id = card(await first)
    const gate = Promise.withResolvers<'allowed-once'>()
    f.server().ask('req', childRequest)
    const ask = vi.fn(() => gate.promise)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    void waiting.catch(() => undefined)
    try {
      await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce(), { interval: 1, timeout: 250 })
      expect(f.server().calls).toContainEqual(expect.objectContaining({ method: 'thread/read', params: expect.objectContaining({ threadId: 'child' }) }))
      expect(f.server().calls).toContainEqual(expect.objectContaining({ method: 'thread/turns/list', params: expect.objectContaining({ threadId: 'child' }) }))
      f.server().emit('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } })
      gate.resolve('allowed-once')
      await answered(f.server(), 'req')
      expect(f.server().answers.some(a => (a.result as { decision?: string }).decision === 'accept')).toBe(false)
    } finally {
      gate.resolve('allowed-once')
      f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    }
  })
  it('does not ask or answer twice for a repeated request ID', async () => {
    const f = fixture(), { stream: first } = await start(f)
    f.server().item('started', command)
    const id = card(await first)
    f.server().ask('same', rootRequest); f.server().ask('same', rootRequest)
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    await answered(f.server(), 'same')
    f.server().ask('barrier', rootRequest)
    await answered(f.server(), 'barrier')
    f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    await waiting
    expect(ask).toHaveBeenCalledTimes(2)
    expect(f.server().answers.filter(a => a.id === 'same')).toHaveLength(1)
  })
  it('does not ask or answer again when a resolved request ID is replayed', async () => {
    const f = fixture(), { stream: first } = await start(f)
    f.server().item('started', command)
    const id = card(await first)
    f.server().ask('same', rootRequest)
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    await answered(f.server(), 'same')
    expect(f.server().answers.filter(a => a.id === 'same')).toHaveLength(1)
    f.server().ask('same', rootRequest)
    f.server().ask('barrier', rootRequest)
    await answered(f.server(), 'barrier')
    f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    await waiting
    expect(ask).toHaveBeenCalledTimes(2)
    expect(f.server().answers.filter(a => a.id === 'same')).toHaveLength(1)
  })
  it('never accepts when the native request offers only refusal', async () => {
    const f = fixture(), { stream: first } = await start(f)
    f.server().item('started', command)
    const id = card(await first)
    f.server().ask('restricted', { ...rootRequest, availableDecisions: ['decline', 'cancel'] })
    const ask = vi.fn(async () => 'allowed-once' as const)
    const waiting = f.session.waitForTool(id, ask, new AbortController().signal)
    await answered(f.server(), 'restricted')
    f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })
    await waiting
    expect(f.server().answers).toHaveLength(1)
    expect(['decline', 'cancel']).toContain((f.server().answers[0]!.result as { decision: string }).decision)
  })
  it('keeps a prior synthetic approval separate from a later real tool failure', async () => {
    const f = fixture(), { stream: first } = await start(f)
    f.server().ask('early', rootRequest)
    const approvalId = card(await first)
    const approval = await f.session.waitForTool(approvalId, vi.fn(async () => 'allowed-once' as const), new AbortController().signal)
    expect(approval.isError).toBe(false)
    const next = collect(f.session.stream(request([])))
    f.server().item('started', command)
    const toolId = card(await next)
    expect(toolId).not.toBe(approvalId)
    f.server().item('completed', { ...command, status: 'failed', exitCode: 1, aggregatedOutput: 'failed fixture' })
    expect(await f.session.waitForTool(toolId, vi.fn(), new AbortController().signal)).toMatchObject({ isError: true, text: 'failed fixture' })
  })
  it('returns completed A without consuming the unrelated approval B', async () => {
    const f = fixture(), { stream: first } = await start(f)
    f.server().item('started', command)
    const a = card(await first)
    f.server().item('completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'A result' })
    f.server().ask('request-B', { ...rootRequest, itemId: 'other', command: 'B command' })
    const next = collect(f.session.stream(request([])))
    const b = card(await next)
    expect(b).not.toBe(a)
    const askA = vi.fn(async () => 'rejected' as const)
    expect(await f.session.waitForTool(a, askA, new AbortController().signal)).toEqual({ text: 'A result', isError: false })
    expect(askA).not.toHaveBeenCalled()
    expect(f.server().answers.filter(answer => answer.id === 'request-B')).toHaveLength(0)
    const askB = vi.fn(async () => 'rejected' as const)
    await f.session.waitForTool(b, askB, new AbortController().signal)
    expect(askB).toHaveBeenCalledOnce()
    expect(f.server().answers.filter(answer => answer.id === 'request-B')).toEqual([{ id: 'request-B', result: { decision: 'decline' } }])
  })
  it('does not leak secret question fields in the synthetic tool card', async () => {
    const f = fixture(), { stream: first } = await start(f)
    const sentinel = 'SYNTHETIC-SECRET-DO-NOT-DISPLAY'
    f.server().ask('question', { threadId: 'root', turnId: 'turn1', itemId: 'q', questions: [{ id: 'secret', header: sentinel, question: sentinel, isSecret: true, options: [] }] }, 'item/tool/requestUserInput')
    const chunks = await first
    const id = card(chunks)
    expect(JSON.stringify(chunks)).not.toContain(sentinel)
    await f.session.waitForTool(id, vi.fn(), new AbortController().signal)
    expect(JSON.stringify(vi.mocked(f.deps.askQuestion).mock.calls)).not.toContain(sentinel)
  })
})
