import { describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { RpcError } from '../src/app-server.ts'
import { SessionOperations, type SessionOperationsDeps } from '../src/operation-binding.ts'
import { openOperationStore, operationLimits } from '../src/operation-store.ts'

const cwd = '/test', threadId = 'native', turnId = 'native-turn'
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const start = (turn = 1) => ({ type: 'turn/start', data: { turn } })
const end = (turn = 1) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
const input = (data: UserMessage) => ({ type: 'user/message', data, surfaceOp: 'append' })
function reply(owner: string, native = threadId, turn = turnId, modern = true) {
  const replayState = { response: { dshSessionId: owner, codexSessionId: native, codexTurnId: turn,
    ...(modern && { operationLedgerVersion: 1, codexTurnCompleted: true }) } }
  const message = createAssistantMessage({ source: { provider: 'codex', model: 'synthetic', replayState },
    content: [{ type: 'text', text: 'reply' }] })
  return { type: 'assistant/message', surfaceOp: 'append', data: { message, turn: 1,
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' }, replayState } }] } }
}

// Only the JSON string survives closing this single-writer test double.
class Disk {
  json = '[]'
  beforeWrite?: () => void | Promise<void>
  afterWrite?: () => void
  async open() {
    const rows = new Map<string, unknown>(JSON.parse(this.json))
    const put = async (key: string, value: unknown) => {
      await this.beforeWrite?.()
      this.json = JSON.stringify([...new Map(rows).set(key, value)])
      this.afterWrite?.()
      rows.set(key, value)
    }
    return { close: async () => { rows.clear() }, table: () => ({
      get size() { return rows.size }, get: (key: string) => rows.get(key), entries: () => rows.entries(), put,
      update: async (key: string, transform: (value: unknown) => unknown) => put(key, transform(rows.get(key))),
    }) }
  }
}

async function fixture(disk = new Disk(), history?: object[], cut = 0) {
  const store = await openOperationStore(disk)
  const id = SessionId('owner'), header = buildSessionHeader(id, { createdAt: 1, cwd, isSeeded: cut !== 0 })
  const original = user('SYNTHETIC secret prompt')
  const rows: SessionEvent[] = []
  const push = (row: object) => rows.push({ ...row, seq: rows.length, time: 1 } as SessionEvent)
  for (const row of history ?? [start(), input(original)]) push(row)
  const append = vi.fn((_type: string, message: UserMessage) => { push(input(message)) })
  const session = { id, header, get seq() { return rows.length }, inheritedEventCount: cut, append,
    readEvents: async (from: number, to: number) => rows.slice(from, to) } as unknown as Session
  const flush = vi.fn(async () => true), current = vi.fn(() => true)
  const getStore = vi.fn(async () => store)
  const deps: SessionOperationsDeps = { session, cwd, store: getStore, isCurrent: current, flush,
    openTurnStartSeq: () => {
      const last = rows.findLast(row => row.type === 'turn/start' || row.type === 'turn/end')
      return last?.type === 'turn/start' ? last.seq : null
    } }
  const ops = new SessionOperations(deps)
  const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'thread/turns/list') return { data: [{ id: 'cut', status: 'completed' }] }
    if (method === 'thread/goal/get') return { goal: null }
    if (method === 'turn/steer') return { turnId }
    return { thread: { id: threadId, ...(method === 'thread/fork' && { forkedFromId: params.threadId }) } }
  })
  const connect = async (instance = ops) => instance.connect(await instance.plan(), request, {}, new AbortController().signal)
  const admit = (queued = false) => ops.admitInput([original], [original.id], { queued })
  const steer = { text: 'synthetic steer private', expectedTurnId: turnId, request, current: () => true,
    signal: new AbortController().signal }
  return { ops, deps, request, disk, store, original, rows, push, append, current, flush, getStore, connect, admit, steer }
}

describe('binding the native thread to the exact session', () => {
  it('is lazy, races two plans for one claim and cold-resumes an accepted thread even without a first reply', async () => {
    const a = await fixture(), b = new SessionOperations(a.deps)
    expect(a.getStore).not.toHaveBeenCalled()
    const plans = await Promise.all([a.ops.plan(), b.plan()])
    expect(plans.map(p => p.method)).toEqual(['thread/start', 'thread/start'])
    const results = await Promise.allSettled([a.ops.connect(plans[0], a.request, {}), b.connect(plans[1], a.request, {})])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(a.request).toHaveBeenCalledTimes(1)
    expect(a.ops.inspect().binding).toEqual({ threadId })
    await a.store.close()
    const cold = await fixture(a.disk)
    expect(await cold.connect()).toMatchObject({ threadId })
    expect(cold.request.mock.calls).toEqual([['thread/resume', { cwd, threadId, excludeTurns: true }]])
  })
  it('never creates again on a lost creation receipt or guessed ownership', async () => {
    const a = await fixture()
    a.request.mockRejectedValueOnce(new Error('SYNTHETIC secret transport error'))
    await expect(a.connect()).rejects.toThrow(/未知/)
    const op = a.ops.inspect().operations[0]!
    expect(op.phase).toBe('unknown')
    expect(a.disk.json).not.toContain('SYNTHETIC')
    await a.store.close()
    const cold = await fixture(a.disk)
    await expect(cold.connect()).rejects.toThrow(op.operationId)
    expect(cold.request).not.toHaveBeenCalled()
  })
  it('persists valid startup acknowledgements before reporting a late startup cancellation', async () => {
    const a = await fixture(), abort = new AbortController()
    a.request.mockImplementationOnce(async () => { abort.abort(); return { thread: { id: threadId } } })
    await expect(a.ops.connect(await a.ops.plan(), a.request, {}, abort.signal)).rejects.toThrow()
    expect(a.ops.inspect().binding).toEqual({ threadId })
    expect(await new SessionOperations(a.deps).plan()).toMatchObject({ method: 'thread/resume', threadId })
  })
  it('re-reads an ambiguous write after reopening instead of issuing a second thread/start', async () => {
    const a = await fixture()
    a.request.mockImplementationOnce(async () => {
      a.disk.afterWrite = () => { throw new Error('acknowledgement write interrupted') }
      return { thread: { id: threadId } }
    })
    await expect(a.connect()).rejects.toThrow(/未知/)
    expect(() => a.ops.inspect()).toThrow()
    await a.store.close(); a.disk.afterWrite = undefined
    const cold = await fixture(a.disk)
    await cold.connect()
    expect(cold.request.mock.calls.map(([method]) => method)).toEqual(['thread/resume'])
  })
  it('requires an explicit retry link when cancellation preempts the very first transport', async () => {
    const a = await fixture(), controller = new AbortController()
    a.disk.afterWrite = () => controller.abort()
    await expect(a.ops.connect(await a.ops.plan(), a.request, {}, controller.signal)).rejects.toThrow(/未派发/)
    const original = a.ops.inspect().operations[0]!
    expect(original.phase).toBe('notSent')
    await expect(a.ops.plan()).rejects.toThrow(original.operationId)
    expect(a.request).not.toHaveBeenCalled()
    const plan = await a.ops.plan({ retryOf: original.operationId })
    await a.ops.connect(plan, a.request, {})
    expect(a.request).toHaveBeenCalledTimes(1)
    expect(a.ops.inspect().operations.at(-1)).toMatchObject({ phase: 'accepted', retryOf: original.operationId })
  })
  it('refuses legacy turn ids not associated with a verified owner, including after an independent thread was bound', async () => {
    const a = await fixture(); await a.connect()
    const old = new SessionOperations({ ...a.deps, legacy: () => ({ turnId: 'unproven' }) })
    await expect(old.plan()).rejects.toThrow()
    await expect(a.connect()).rejects.toThrow()
    expect(a.request).toHaveBeenCalledTimes(1)
  })
  it('requires existing data for a ledger marker; rejects missing owner, conflicting legacy state and swapped session', async () => {
    const a = await fixture(new Disk(), [start(), reply('owner'), end()])
    await expect(a.connect()).rejects.toThrow(/账本/)
    const b = await fixture(new Disk(), [start(), reply('owner', threadId, turnId, false), end()])
    for (const state of [{ threadId }, { threadId, dshSessionId: 'different' }, { threadId: 'other', dshSessionId: 'owner' }, { untrusted: true }]) {
      await expect(b.connect(new SessionOperations({ ...b.deps, legacy: () => state }))).rejects.toThrow()
    }
    expect(b.request).not.toHaveBeenCalled()
    expect(await b.ops.plan()).toMatchObject({ method: 'thread/resume', threadId, turnId })
    b.request.mockResolvedValueOnce({ thread: { id: 'other' } })
    await expect(b.connect()).rejects.toThrow(/恢复/)
    expect(b.request).toHaveBeenCalledTimes(1)
    b.current.mockReturnValue(false)
    await expect(b.ops.plan()).rejects.toThrow()
  })
  it('cross-checks the accepted native turn against replay proof, never a newer unverified id', async () => {
    const a = await fixture(); await a.connect()
    const op = await a.admit(); await a.ops.claim(op.operationId); await a.ops.ack(op.operationId, turnId)
    a.push(reply('owner')); a.push(end())
    expect(await new SessionOperations(a.deps).plan()).toMatchObject({ method: 'thread/resume', threadId, turnId })
    await a.store.close()
    const cold = await fixture(a.disk, [start(), input(a.original), reply('owner', threadId, 'unverified'), end()])
    await expect(cold.connect()).rejects.toThrow()
    expect(cold.request).not.toHaveBeenCalled()
  })
})

const branch = [start(), reply('parent', 'parent-native', 'cut'), end()]
describe('independent forks', () => {
  it('creates one child across two instances, verifies the exact tail and goal, then resumes only the child', async () => {
    const a = await fixture(new Disk(), branch, branch.length), b = new SessionOperations(a.deps)
    const [x, y] = await Promise.all([a.ops.plan(), b.plan()])
    expect(x).toMatchObject({ method: 'thread/fork', threadId: 'parent-native', lastTurnId: 'cut' })
    const result = await Promise.allSettled([a.ops.connect(x, a.request, {}), b.connect(y, a.request, {})])
    expect(result.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(a.request.mock.calls).toEqual([
      ['thread/fork', expect.objectContaining({ threadId: 'parent-native', lastTurnId: 'cut' })],
      ['thread/turns/list', { threadId, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 }],
      ['thread/goal/get', { threadId }],
    ])
    await a.store.close()
    const cold = await fixture(a.disk, branch, branch.length)
    await cold.connect()
    expect(cold.request.mock.calls[0]).toEqual(['thread/resume', { cwd, threadId, excludeTurns: true }])
  })
  it.each(['parent-thread', 'parent-id', 'child-agent', 'wrong-cut', 'running', 'goal'])('fails closed on %s', async problem => {
    const a = await fixture(new Disk(), branch, branch.length)
    a.request.mockResolvedValueOnce({ thread: { id: problem === 'parent-thread' ? 'parent-native' : threadId,
      forkedFromId: problem === 'parent-id' ? 'other' : 'parent-native', parentThreadId: problem === 'child-agent' ? 'agent' : null } })
      .mockResolvedValueOnce({ data: [{ id: problem === 'wrong-cut' ? 'later' : 'cut', status: problem === 'running' ? 'inProgress' : 'completed' }] })
      .mockResolvedValueOnce({ goal: { status: 'active' } })
    await expect(a.connect()).rejects.toThrow()
    await expect(new SessionOperations(a.deps).plan()).rejects.toThrow()
    expect(a.ops.inspect().binding).toBeUndefined()
    expect(a.ops.inspect().operations[0]?.phase).toBe('unknown')
  })
})

describe('durable user input and cancellation', () => {
  it('allows standalone goal resume while idle, checks the null boundary through claim and does not replay it', async () => {
    const a = await fixture(new Disk(), []); await a.connect()
    const key = 'SYNTHETIC private goal resume'
    const goal = await a.ops.admitAction('goal', key)
    expect(await a.ops.claim(goal.operationId)).toBe(true)
    await a.ops.ack(goal.operationId)
    expect(a.ops.inspect().operations.at(-1)).toMatchObject({ phase: 'accepted', kind: 'goal' })
    await expect(a.ops.admitAction('goal', key)).rejects.toThrow(goal.operationId)
    const next = await a.ops.admitAction('goal', `${key} 2`)
    a.disk.beforeWrite = () => { a.disk.beforeWrite = undefined; a.push(start()) }
    expect(await a.ops.claim(next.operationId)).toBe(false)
    expect(a.ops.inspect().operations.at(-1)).toMatchObject({ phase: 'notSent' })
    expect(a.disk.json).not.toContain(key)
  })
  it('does not treat a goal acknowledgement from another host turn as safe to retry', async () => {
    const a = await fixture(new Disk(), []); await a.connect()
    const op = await a.ops.admitAction('goal', 'resume-operation')
    expect(await a.ops.claim(op.operationId)).toBe(true)
    a.push(start())
    await expect(a.ops.ack(op.operationId)).rejects.toThrow(op.operationId)
    expect(a.ops.inspect().operations.at(-1)?.phase).toBe('unknown')
    await expect(a.ops.admitAction('goal', 'resume-operation')).rejects.toThrow(op.operationId)
  })
  it('checks source, original position, flush, duplicate batches, ownership of the permit and overlapping inputs', async () => {
    const a = await fixture(); await a.connect()
    const second = user('second'); a.push(input(second))
    await expect(a.ops.admitInput([user('other')], [a.original.id])).rejects.toThrow()
    a.flush.mockRejectedValueOnce(new Error('SYNTHETIC private host error'))
    await expect(a.admit()).rejects.toThrow(/^无法确认宿主输入已记账，未提交。$/)
    a.flush.mockResolvedValueOnce(false)
    await expect(a.admit()).rejects.toThrow()
    const op = await a.ops.admitInput([a.original, a.original], [a.original.id, a.original.id])
    expect(op.inputs).toEqual([{ id: a.original.id, seq: 1 }])
    expect(op.clientUserMessageId).toBe(op.operationId)
    await expect(a.admit()).rejects.toThrow(op.operationId)
    await expect(a.ops.admitInput([a.original, second], [a.original.id, second.id])).rejects.toThrow(/重叠/)
    const other = new SessionOperations(a.deps); await other.plan()
    expect(await other.claim(op.operationId)).toBe(false)
    expect(await Promise.all([a.ops.claim(op.operationId), a.ops.claim(op.operationId)])).toEqual([true, false])
    await a.ops.ack(op.operationId, turnId)
    expect(a.disk.json).not.toContain('SYNTHETIC')
  })
  it('keeps a failed queue head, refuses it outside the original turn and after a cold reopen, permits explicit cancellation', async () => {
    const a = await fixture(); await a.connect()
    const op = await a.admit(true)
    expect(await a.ops.claim(op.operationId, { previousSucceeded: false })).toBe(false)
    a.push(end()); a.push(start(2))
    expect(await a.ops.claim(op.operationId, { previousSucceeded: true })).toBe(false)
    expect(a.ops.inspect().queue).toEqual([op.operationId])
    await a.store.close()
    const cold = await fixture(a.disk, JSON.parse(JSON.stringify(a.rows)))
    await cold.connect()
    expect(await cold.ops.claim(op.operationId, { previousSucceeded: true })).toBe(false)
    await cold.ops.cancel(op.operationId)
    expect(cold.ops.inspect().queue).toEqual([])
  })
  it('preserves FIFO and rejects overflow without disturbing the first operation', async () => {
    const a = await fixture(); await a.connect()
    for (let i = 0; i <= operationLimits.queue; i++) {
      const message = user(`queue-${i}`); a.push(input(message))
      const pending = a.ops.admitInput([message], [message.id], { queued: true })
      if (i < operationLimits.queue) await pending
      else await expect(pending).rejects.toThrow(/容量/)
    }
    const queue = a.ops.inspect().queue
    expect(queue).toHaveLength(operationLimits.queue)
    expect(await a.ops.claim(queue[1]!, { previousSucceeded: true })).toBe(false)
    expect(await a.ops.claim(queue[0]!, { previousSucceeded: true })).toBe(true)
    expect(a.ops.inspect().queue).toEqual(queue.slice(1))
  })
  it('does not turn explicit proof of non-delivery into an automatic retry, even when cancellation races a disk write', async () => {
    const a = await fixture(); await a.connect()
    const op = await a.admit(), controller = new AbortController()
    a.disk.beforeWrite = () => { controller.abort() }
    expect(await a.ops.claim(op.operationId, { signal: controller.signal })).toBe(false)
    expect(a.ops.inspect().operations.at(-1)?.phase).toBe('notSent')
    await expect(a.admit()).rejects.toThrow(op.operationId)
    const retry = await a.ops.admitInput([a.original], [a.original.id], { retryOf: op.operationId })
    expect(await a.ops.claim(retry.operationId)).toBe(true)
    await a.ops.notSent(retry.operationId)
    expect(a.ops.inspect().operations.at(-1)?.phase).toBe('notSent')
  })
  it.each(['lost', 'disconnect'])('blocks a second connection and cold resubmission for %s acknowledgement', async cause => {
    const a = await fixture(); await a.connect()
    const op = await a.admit(); await a.ops.claim(op.operationId)
    if (cause === 'lost') await a.ops.unknown(op.operationId)
    await expect(new SessionOperations(a.deps).plan()).rejects.toThrow(op.operationId)
    await a.store.close()
    const cold = await fixture(a.disk, JSON.parse(JSON.stringify(a.rows)))
    await expect(cold.connect()).rejects.toThrow(op.operationId)
    expect(cold.ops.inspect().operations.at(-1)?.phase).toBe('unknown')
    expect(cold.request).not.toHaveBeenCalled()
  })
  it('keeps cancellation separate from late acknowledgement, authorizes one interrupt and one proven continuation', async () => {
    const a = await fixture(); await a.connect()
    const op = await a.admit(), id = op.operationId; await a.ops.claim(id); await a.ops.cancel(id)
    expect(await a.ops.claimInterrupt(id, turnId)).toBe(false)
    await a.ops.ack(id, turnId)
    await expect(a.ops.admitContinuation(id, turnId, 'interrupted')).rejects.toThrow()
    expect(await a.ops.claimInterrupt(id, turnId)).toBe(true)
    expect(await a.ops.claimInterrupt(id, turnId)).toBe(false)
    await expect(a.ops.admitContinuation(id, 'other', 'interrupted')).rejects.toThrow()
    const next = await a.ops.admitContinuation(id, turnId, 'interrupted')
    expect(next.inputs).toEqual([])
    await expect(a.ops.admitContinuation(id, turnId, 'interrupted')).rejects.toThrow(next.operationId)
    expect(await a.ops.claim(next.operationId)).toBe(true)
    await a.ops.ack(next.operationId, 'continued')
    const goal = await a.ops.admitAction('goal', 'SYNTHETIC private goal'); await a.ops.claim(goal.operationId); await a.ops.ack(goal.operationId)
    expect(a.disk.json).not.toContain('SYNTHETIC')
  })
})

describe('native steer and separate host journal', () => {
  it('recognizes explicit invalid parameter rejection only on turn/steer, requiring an explicit retry link', async () => {
    const a = await fixture(); await a.connect(); a.request.mockClear()
    a.request.mockRejectedValueOnce(new RpcError(-32602, 'SYNTHETIC private'))
    await expect(a.ops.steer(a.steer)).rejects.toMatchObject({ code: -32602 })
    const op = a.ops.inspect().operations.at(-1)!
    expect(op.phase).toBe('notSent')
    expect(a.append).not.toHaveBeenCalled()
    await expect(a.ops.steer(a.steer)).rejects.toThrow(op.operationId)
    expect(a.request).toHaveBeenCalledTimes(1)
    const retry = await a.ops.steer({ ...a.steer, retryOf: op.operationId })
    expect(retry.operation).toMatchObject({ retryOf: op.operationId, phase: 'accepted' })
    expect(a.request).toHaveBeenCalledTimes(2)
    expect(a.append).toHaveBeenCalledTimes(1)
    expect(a.disk.json).not.toContain('SYNTHETIC')
  })
  it.each([new RpcError(-32600, 'invalid request'), new RpcError(-32603, 'internal error'), { code: -32602 }])(
    'does not release a receipt for a different or unverified RPC error %j', async error => {
      const a = await fixture(); await a.connect(); a.request.mockClear()
      a.request.mockRejectedValueOnce(error)
      await expect(a.ops.steer(a.steer)).rejects.toThrow(/未知/)
      const op = a.ops.inspect().operations.at(-1)!
      expect(op.phase).toBe('unknown')
      await expect(a.ops.steer({ ...a.steer, retryOf: op.operationId })).rejects.toThrow(op.operationId)
      expect(a.request).toHaveBeenCalledTimes(1)
      expect(a.append).not.toHaveBeenCalled()
    },
  )
  it('rechecks cancellation at the exact synchronous transport boundary', async () => {
    const a = await fixture(), controller = new AbortController(); await a.connect(); a.request.mockClear()
    let postWriteChecks = 0
    const current = () => {
      if (a.ops.inspect().operations.at(-1)?.phase === 'dispatching' && ++postWriteChecks === 2) {
        queueMicrotask(() => controller.abort())
      }
      return true
    }
    a.request.mockImplementationOnce(async () => {
      if (controller.signal.aborted) throw new Error('transport called after cancellation')
      return { turnId }
    })
    await a.ops.steer({ ...a.steer, signal: controller.signal, current }).catch(() => {})
    expect(controller.signal.aborted).toBe(true)
    expect(a.ops.inspect().operations.at(-1)?.phase).not.toBe('unknown')
    expect(a.ops.inspect().operations.at(-1)?.phase).toBe(a.request.mock.calls.length ? 'accepted' : 'notSent')
  })
  it('sends and journals once using separate client and user ids, even across new command ids', async () => {
    const a = await fixture(); await a.connect(); a.request.mockClear()
    const { operation, duplicate } = await a.ops.steer({ ...a.steer, commandId: 'first' })
    expect(duplicate).toBe(false)
    expect(operation).toMatchObject({ phase: 'accepted', journalStatus: 'done', commandId: 'first' })
    expect(a.request).toHaveBeenCalledWith('turn/steer', expect.objectContaining({ threadId, expectedTurnId: turnId,
      clientUserMessageId: operation.operationId, input: [{ type: 'text', text: a.steer.text, text_elements: [] }] }))
    expect(a.append).toHaveBeenCalledWith('user/message', expect.objectContaining({ id: operation.inputs[0]!.id }), { surfaceOp: 'append' })
    expect(await a.ops.steer({ ...a.steer, commandId: 'second' })).toMatchObject({ duplicate: true, operation })
    expect(a.request).toHaveBeenCalledTimes(1)
    expect(a.append).toHaveBeenCalledTimes(1)
    expect(a.disk.json).not.toContain(a.steer.text)
  })
  it.each(['append', 'flush', 'no-listener'])('repairs only the journal after %s failure and never writes the body twice', async cause => {
    const a = await fixture(); await a.connect(); a.request.mockClear()
    if (cause === 'append') a.append.mockImplementationOnce(() => { throw new Error('private') })
    if (cause === 'flush') a.flush.mockRejectedValueOnce(new Error('private'))
    if (cause === 'no-listener') a.flush.mockResolvedValueOnce(false)
    await expect(a.ops.steer(a.steer)).rejects.toThrow(/记账/)
    const op = a.ops.inspect().operations.at(-1)!
    expect(op).toMatchObject({ phase: 'accepted', journalStatus: 'pending' })
    const repair = await a.ops.steer(a.steer)
    expect(repair.operation).toMatchObject({ operationId: op.operationId, journalStatus: 'done' })
    expect(a.rows.filter(r => r.type === 'user/message' && r.data.id === op.inputs[0]!.id)).toHaveLength(1)
    expect(a.request).toHaveBeenCalledTimes(1)
  })
  it('never appends an old accepted message into another host turn', async () => {
    const a = await fixture(); await a.connect(); a.request.mockClear()
    a.append.mockImplementationOnce(() => { throw new Error('private') })
    await expect(a.ops.steer(a.steer)).rejects.toThrow(/记账/)
    a.push(end()); a.push(start(2))
    await expect(a.ops.steer(a.steer)).rejects.toThrow(/记账/)
    expect(a.append).toHaveBeenCalledTimes(1)
    expect(a.request).toHaveBeenCalledTimes(1)
  })
  it('repairs a cold unjournaled receipt only from the same confirmed native start and same original turn', async () => {
    const a = await fixture(); await a.connect()
    const { operationId } = await a.admit(); await a.ops.claim(operationId); await a.ops.ack(operationId, turnId)
    a.append.mockImplementationOnce(() => { throw new Error('private') })
    await expect(a.ops.steer(a.steer)).rejects.toThrow(/记账/)
    const op = a.ops.inspect().operations.at(-1)!
    await a.store.close()
    const cold = await fixture(a.disk, JSON.parse(JSON.stringify(a.rows)))
    await cold.connect(); cold.request.mockClear()
    const repair = await cold.ops.steer(cold.steer)
    expect(repair).toMatchObject({ duplicate: true, operation: { operationId: op.operationId, journalStatus: 'done' } })
    expect(cold.append.mock.calls[0]?.[1].id).toBe(op.inputs[0]?.id)
    expect(cold.request).not.toHaveBeenCalled()
  })
  it('rejects a second native delivery when two connections press the same steer before acknowledgement', async () => {
    const a = await fixture(); await a.connect()
    const b = new SessionOperations(a.deps); await a.connect(b); a.request.mockClear()
    const sent = Promise.withResolvers<void>(), reply = Promise.withResolvers<unknown>()
    a.request.mockImplementationOnce(() => { sent.resolve(); return reply.promise })
    const first = a.ops.steer(a.steer)
    await sent.promise
    const id = a.ops.inspect().operations.at(-1)!.operationId
    await expect(b.steer(a.steer)).rejects.toThrow(id)
    reply.resolve({ turnId }); await first
    expect(a.request).toHaveBeenCalledTimes(1)
    expect(a.append).toHaveBeenCalledTimes(1)
  })
  it.each(['lost', 'wrong-turn'])('refuses replay of %s steer at the same turn, without logging a user message', async cause => {
    const a = await fixture(); await a.connect(); a.request.mockClear()
    if (cause === 'lost') a.request.mockRejectedValueOnce(new Error('private'))
    else a.request.mockResolvedValueOnce({ turnId: 'wrong' })
    await expect(a.ops.steer(a.steer)).rejects.toThrow(/未知/)
    const op = a.ops.inspect().operations.at(-1)!
    expect(op.phase).toBe('unknown')
    await expect(a.ops.steer(a.steer)).rejects.toThrow(op.operationId)
    expect(a.request).toHaveBeenCalledTimes(1)
    expect(a.append).not.toHaveBeenCalled()
  })
  it('records a late valid response after abort without authorizing a native interrupt', async () => {
    const a = await fixture(), controller = new AbortController(); await a.connect()
    a.request.mockImplementationOnce(async () => { controller.abort(); return { turnId } })
    await a.ops.steer({ ...a.steer, signal: controller.signal })
    const op = a.ops.inspect().operations.at(-1)!
    expect(op).toMatchObject({ phase: 'accepted', cancelRequested: true, interruptIssued: false })
    expect(await a.ops.claimInterrupt(op.operationId, turnId)).toBe(false)
  })
})
