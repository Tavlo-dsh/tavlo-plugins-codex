import { describe, expect, it, vi } from 'vitest'
import { AssistantStreamAccumulator, assembleAssistantStream, createAssistantMessage, createUserMessage,
  type ReplayEnvelope, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, buildSessionHeader, checkSessionLog, SessionId, SessionLogOffset, SessionSeq,
  type Session, type SessionEvent, type SessionEventInput } from '@deepseek-ai/dsh-session'
import { SessionOperations, type SessionOperationsDeps } from '../src/operation-binding.ts'
import { openOperationStore } from '../src/operation-store.ts'
import { readSessionEvidence } from '../src/session-evidence.ts'

const cwd = '/isolated', owner = 'host', threadId = 'native', turnId = 'native-1'
const user = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'synthetic input' }] })
const stop = { response: { dshSessionId: owner, codexSessionId: threadId, codexTurnId: turnId,
  operationLedgerVersion: 1, codexTurnCompleted: true } }
const aborted = { kind: 'aborted' as const, reason: { kind: 'user' as const } }

// Use the same compact records and visible prefix as the agent loop. No Session writer or native process.
function reply(turn: number, replayState?: ReplayEnvelope, raw = replayState, interrupted = true): SessionEventInput {
  const stream = new AssistantStreamAccumulator()
  const push = (chunk: StreamChunk) => stream.push({ time: 10, chunk })
  push({ type: 'block-start', index: 0, blockType: 'text' })
  push({ type: 'text-delta', index: 0, text: 'synthetic prefix' })
  if (raw) {
    push({ type: 'block-end', index: 0, block: { type: 'text', text: 'synthetic prefix' } })
    push({ type: 'finish', reason: { kind: 'stop' }, replayState: raw })
  }
  const records = [...stream.snapshot()]
  const message = createAssistantMessage({ content: assembleAssistantStream(records).interruptedBlocks(),
    source: { provider: 'codex', model: 'synthetic', ...(replayState && { replayState }) } })
  return ['assistant/message', { turn, step: 1, message, stream: records, ...(interrupted && { interrupted: true as const }) },
    { surfaceOp: 'append' }]
}

// A new scope, fresh Session object and serialized rows are all a cold reader gets.
async function fixture(seed: SessionEvent[] = [], json = '[]', cut = 0, createdAt = 1) {
  const id = SessionId(cut ? 'child' : owner), inheritedEventCount = SessionLogOffset(cut)
  const header = buildSessionHeader(id, { cwd, createdAt, isSeeded: !!cut })
  const { events } = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  const append = (...[type, data, options]: SessionEventInput) => {
    const row = { type, data, ...options, time: 10, seq: SessionSeq(events.length) } as SessionEvent
    events.push(checkSessionLog(id, header, [...events, row], inheritedEventCount, 'snapshot').events.at(-1)!)
  }
  const start = (turn: number, ...messages: UserMessage[]) => {
    append('turn/start', { turn })
    for (const message of messages) append('user/message', message, { surfaceOp: 'append' })
  }
  const session = { id, header, inheritedEventCount, get seq() { return SessionLogOffset(events.length) },
    readEvents: async (from: number, to: number) => events.slice(from, to) } as unknown as Session
  const rows = new Map<string, unknown>(JSON.parse(json))
  const put = async (key: string, value: unknown) => { rows.set(key, structuredClone(value)) }
  const store = await openOperationStore({ open: async () => ({ close: async () => { rows.clear() }, table: () => ({
    get size() { return rows.size }, get: (key: string) => rows.get(key), entries: () => rows.entries(), put,
    update: async (key: string, transform: (current: unknown) => unknown) => {
      const value = transform(rows.get(key)); await put(key, value); return value
    },
  }) }) })
  const deps: SessionOperationsDeps = { session, cwd, store: async () => store, flush: async () => true, isCurrent: () => true,
    openTurnStartSeq: () => {
      const last = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
      return last?.type === 'turn/start' ? last.seq : null
    } }
  const ops = new SessionOperations(deps)
  const send = vi.fn(async () => ({ thread: { id: threadId } }))
  const connect = async (instance = ops) => instance.connect(await instance.plan(), send, {})
  const accept = async (messages: UserMessage[], native = turnId) => {
    const op = await ops.admitInput(messages, messages.map(m => m.id))
    expect(await ops.claim(op.operationId)).toBe(true)
    await ops.ack(op.operationId, native)
    return op.operationId
  }
  const dump = () => JSON.stringify([...rows])
  const cold = async () => {
    const persisted = dump(); await store.close()
    return fixture(JSON.parse(JSON.stringify(events)), persisted, cut, createdAt)
  }
  return { events, start, append, ops, deps, send, connect, accept, dump, cold, store }
}

async function accepted() {
  const f = await fixture(), first = user()
  f.start(1, first); await f.connect(); const operationId = await f.accept([first])
  return { ...f, operationId, first }
}

describe('host cancellation after visible Codex output', () => {
  it.each(['partial', 'stop', 'crash-closer'])('resumes only the signed thread after %s, live and cold', async shape => {
    const f = await accepted()
    f.append(...reply(1, shape === 'stop' ? stop : undefined))
    f.append('turn/end', { turn: 1, reason: shape === 'crash-closer' ? { kind: 'interrupted' } : aborted })
    const next = user(); f.start(2, next)
    const before = f.dump()
    const proof = await f.ops.evidence()
    expect(proof.requireExisting).toBe(true)
    expect(proof.own).toBeUndefined()
    expect([...proof.currentTurnMessageIds]).toEqual([next.id])
    expect(await new SessionOperations(f.deps).plan()).toEqual({ method: 'thread/resume', threadId, turnId })
    await expect(f.ops.admitInput([f.first], [f.first.id])).rejects.toThrow()
    expect(f.dump()).toBe(before)
    const cold = await f.cold()
    expect(await cold.connect()).toMatchObject({ threadId, turnId })
    expect(cold.send.mock.calls).toEqual([['thread/resume', { cwd, threadId, excludeTurns: true }]])
    expect(cold.dump()).toBe(before)
    await cold.accept([next], 'native-2')
    expect(await new SessionOperations(cold.deps).plan()).toEqual({ method: 'thread/resume', threadId, turnId: 'native-2' })
  })

  it('checks every interruption even after a later good receipt, and never reuses the earlier reply', async () => {
    const f = await accepted()
    f.append(...reply(1, stop, stop, false)); f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const second = user(); f.start(2, second); const previous = f.dump()
    await f.accept([second], 'native-2')
    f.append(...reply(2)); f.append('turn/end', { turn: 2, reason: aborted })
    const third = user(); f.start(3, third)
    expect((await f.ops.evidence()).own).toBeUndefined()
    expect(await new SessionOperations(f.deps).plan()).toMatchObject({ turnId: 'native-2' })
    const old = await fixture(structuredClone(f.events), previous)
    await expect(old.connect()).rejects.toThrow(); expect(old.send).not.toHaveBeenCalled()
    await f.accept([third], 'native-3')
    f.append(...reply(3)); f.append('turn/end', { turn: 3, reason: aborted })
    const cold = await f.cold()
    expect(await cold.ops.plan()).toMatchObject({ turnId: 'native-3' })
    const stale = await fixture(structuredClone(cold.events), cold.dump().replace(second.id, 'not-the-second-input'))
    await expect(stale.connect()).rejects.toThrow(); expect(stale.send).not.toHaveBeenCalled()
  })

  it.each(['missing', 'other-owner', 'thread-only', 'wrong-id', 'wrong-seq', 'unsent', 'unknown', 'other-thread', 'earlier-input'])
    ('refuses %s evidence before any reconnect or existing-connection admission', async failure => {
      const f = await fixture(), input = user()
      f.start(1, input); await f.connect(); f.send.mockClear()
      if (failure !== 'thread-only') {
        const op = await f.ops.admitInput([input], [input.id]); await f.ops.claim(op.operationId)
        if (failure === 'unsent') await f.ops.notSent(op.operationId)
        else if (failure === 'unknown') await f.ops.unknown(op.operationId)
        else await f.ops.ack(op.operationId, turnId)
      }
      const turn = failure === 'earlier-input' ? 2 : 1
      if (turn === 2) { f.append('turn/end', { turn: 1, reason: aborted }); f.start(2, user()) }
      f.append(...reply(turn, failure === 'other-thread' ? { response: { ...stop.response, codexSessionId: 'foreign' } } : undefined))
      f.append('turn/end', { turn, reason: aborted })
      const next = user(); f.start(turn + 1, next)
      let json = f.dump()
      if (failure === 'missing') json = '[]'
      else if (failure === 'wrong-id') json = json.replace(input.id, 'foreign')
      else if (failure === 'wrong-seq') json = json.replace('"seq":1', '"seq":2')
      else if (failure !== 'other-owner') {
        await expect(f.ops.admitInput([next], [next.id])).rejects.toThrow()
        expect(f.dump()).toBe(json)
      }
      const cold = await fixture(structuredClone(f.events), json, 0, failure === 'other-owner' ? 2 : 1)
      const legacy = new SessionOperations({ ...cold.deps, legacy: () => ({ dshSessionId: owner, threadId, turnId }) })
      await expect(cold.connect(legacy)).rejects.toThrow()
      expect(cold.send).not.toHaveBeenCalled(); expect(cold.dump()).toBe(json)
    })

  it('requires the full ordered input batch and refuses to pick between two starts in one host turn', async () => {
    const f = await fixture(), a = user(), b = user()
    f.start(1, a, b); await f.connect(); await f.accept([a, b])
    f.append(...reply(1)); f.append('turn/end', { turn: 1, reason: aborted })
    expect(await new SessionOperations(f.deps).plan()).toMatchObject({ turnId })
    const wrong = await fixture(structuredClone(f.events), f.dump().replace('"seq":2', '"seq":3'))
    await expect(wrong.connect()).rejects.toThrow(); expect(wrong.send).not.toHaveBeenCalled()
    const ambiguous = await fixture()
    ambiguous.start(1, a, b); await ambiguous.connect(); await ambiguous.accept([a]); await ambiguous.accept([b], 'native-2')
    ambiguous.append(...reply(1)); ambiguous.append('turn/end', { turn: 1, reason: aborted })
    await expect(ambiguous.ops.evidence()).rejects.toThrow()
  })

  it('does not reuse a completed reply from the same host turn as the interrupted start', async () => {
    const f = await accepted()
    f.append(...reply(1, stop, stop, false)); f.append(...reply(1))
    f.append('turn/end', { turn: 1, reason: aborted })
    await expect(f.ops.evidence()).rejects.toThrow()
  })

  it('does not erase a prior conflicting ledger-backed turn when the next reply is partial', async () => {
    const f = await accepted()
    f.append(...reply(1, { response: { ...stop.response, codexTurnId: 'not-accepted' } }, undefined, false))
    f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const next = user(); f.start(2, next); await f.accept([next], 'native-2')
    f.append(...reply(2)); f.append('turn/end', { turn: 2, reason: aborted })
    const cold = await f.cold()
    await expect(cold.connect()).rejects.toThrow(); expect(cold.send).not.toHaveBeenCalled()
  })

  it('rejects an unrelated legacy turn rather than silently dropping it during recovery', async () => {
    const f = await accepted()
    f.append(...reply(1)); f.append('turn/end', { turn: 1, reason: aborted })
    const cold = await f.cold()
    const stale = new SessionOperations({ ...cold.deps, legacy: () => ({ dshSessionId: owner, threadId, turnId: 'foreign' }) })
    await expect(cold.connect(stale)).rejects.toThrow(); expect(cold.send).not.toHaveBeenCalled()
  })

  it('rejects a raw prefix that does not match what the host committed', async () => {
    const f = await accepted(), event = reply(1)
    if (event[0] === 'assistant/message') event[1].stream = []
    f.append(...event); f.append('turn/end', { turn: 1, reason: aborted })
    await expect(f.ops.evidence()).rejects.toThrow()
  })

  it.each(['missing-marker', 'missing-source', 'raw-conflict', 'wrong-owner', 'wrong-turn', 'unsupported', 'duplicate-finish',
    'open-turn', 'successful-closer', 'second-reply'])('fails closed on %s', async problem => {
    const f = await accepted()
    const replay = { response: { ...stop.response } }
    if (problem === 'wrong-owner') replay.response.dshSessionId = 'other'
    if (problem === 'wrong-turn') replay.response.codexTurnId = 'different'
    if (problem === 'unsupported') replay.response.operationLedgerVersion = 2
    const event = problem === 'missing-marker' ? reply(1, undefined, undefined, false)
      : problem === 'missing-source' ? reply(1, undefined, stop)
      : reply(1, replay, problem === 'raw-conflict' ? { response: { ...replay.response, codexTurnId: 'other' } } : replay)
    if (problem === 'duplicate-finish' && event[0] === 'assistant/message') event[1].stream.push(event[1].stream.at(-1)!)
    f.append(...event)
    if (problem === 'second-reply') f.append(...reply(1, stop, stop, false))
    if (problem !== 'open-turn') f.append('turn/end', { turn: 1, reason: problem === 'successful-closer' ? { kind: 'completed' } : aborted })
    const cold = await f.cold()
    await expect(cold.connect()).rejects.toThrow(); expect(cold.send).not.toHaveBeenCalled()
  })

  it.each(['partial', 'stop'])('never forks at %s or borrows an earlier inherited completion', async shape => {
    const f = await fixture()
    f.start(1, user()); f.append(...reply(1, stop, stop, false)); f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    f.start(2, user()); f.append(...reply(2, shape === 'stop' ? { response: { ...stop.response, codexTurnId: 'native-2' } } : undefined))
    const cut = f.events.length
    const child = await fixture(buildForkSeed(f.events, SessionSeq(cut - 1)), '[]', cut)
    await expect(readSessionEvidence(child.deps.session, () => true)).rejects.toThrow(/分支/)
    await expect(child.connect()).rejects.toThrow(); expect(child.send).not.toHaveBeenCalled()
  })
})
