import { describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createUserMessage, type ReplayEnvelope, type UserMessage } from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed, buildSessionHeader, checkSessionLog, SessionId, SessionLogOffset, SessionSeq,
  type Session, type SessionEvent, type SessionEventInput,
} from '@deepseek-ai/dsh-session'
import { hasSteerMessage, readSessionEvidence, verifiedInputs } from '../src/session-evidence.ts'

// Only synthetic inputs. Use DSH's own pure snapshot validator and fork builder,
// not live services, session writers, projections, plugin records or storage.
const current = () => true
const open = () => 0
const start = (turn = 1): SessionEventInput => ['turn/start', { turn }]
const end = (turn = 1): SessionEventInput => ['turn/end', { turn, reason: { kind: 'completed' } }]
const text = (value: string) => [{ type: 'text' as const, text: value }]
const user = (value: string) => createUserMessage({ source: { kind: 'user' }, content: text(value) })
const input = (message: UserMessage): SessionEventInput => ['user/message', message, { surfaceOp: 'append' }]
const native = { codexSessionId: 'native', dshSessionId: 'parent', codexTurnId: 'turn' }
const modern = { ...native, operationLedgerVersion: 1, codexTurnCompleted: true }
function reply(response: unknown, options: {
  provider?: string; interrupted?: boolean; tool?: boolean; empty?: boolean; raw?: ReplayEnvelope; turn?: number
} = {}): SessionEventInput {
  const replayState = { response }
  const message = createAssistantMessage({
    content: options.empty ? [] : text('answer'), source: { provider: options.provider ?? 'codex', model: 'model', replayState },
  })
  return ['assistant/message', {
    turn: options.turn ?? 1, step: 1, message, ...(options.interrupted ? { interrupted: true } : {}),
    stream: [{ type: 'chunk', time: 1, chunk: {
      type: 'finish', reason: { kind: options.tool ? 'tool-calls' : 'stop' }, replayState: options.raw ?? replayState,
    } }],
  }, { surfaceOp: 'append' }]
}
function events(...inputs: SessionEventInput[]): SessionEvent[] {
  return inputs.map(([type, data, surface], index) => ({ type, data, ...surface, seq: SessionSeq(index), time: 1 } as SessionEvent))
}
function sessionOf(log: SessionEvent[], cut = 0, parent?: string) {
  const id = SessionId(cut ? 'child' : 'parent')
  const header = buildSessionHeader(id, { createdAt: 1, isSeeded: cut > 0, ...(parent && { parentSession: SessionId(parent) }) })
  const snapshot = checkSessionLog(id, header, log, SessionLogOffset(cut), 'snapshot')
  const rows = [...snapshot.events]
  const read = vi.fn(async (from: number, to: number) => rows.slice(from, to))
  const session = {
    id, header: snapshot.header, inheritedEventCount: cut, get seq() { return rows.length }, readEvents: read,
    firstLiveSeq: rows.length, firstLifecycleSeq: rows.length,
  } as unknown as Session
  return { session, read, rows }
}
function fork(log: SessionEvent[], parent?: string) {
  return sessionOf(buildForkSeed(log, SessionSeq(log.length - 1)), log.length, parent)
}

describe('read-only Codex session evidence', () => {
  it('does no history work for empty sessions and ignores unrelated provider metadata', async () => {
    const empty = sessionOf([])
    expect(await readSessionEvidence(empty.session, current)).toMatchObject({ requireExisting: false, openTurnStartSeq: null })
    expect(empty.read).not.toHaveBeenCalled()
    const { session } = sessionOf(events(start(), reply(modern, { provider: 'other' }), end()))
    const evidence = await readSessionEvidence(session, current)
    expect(evidence.own).toBeUndefined()
    expect(evidence.requireExisting).toBe(false)
  })
  it('keeps the latest own reply and sticky ledger marker, never a later unrelated reply', async () => {
    const { session } = sessionOf(events(start(), reply(modern), reply({ ...native, codexTurnId: 'next' }, { tool: true }),
      reply({ ...modern, codexSessionId: 'wrong' }, { provider: 'other' }), end()))
    expect(await readSessionEvidence(session, current)).toMatchObject({ own: { threadId: 'native', turnId: 'next' }, requireExisting: true })
  })
  it('blocks contradictory raw receipts instead of losing the ledger marker', async () => {
    const { session } = sessionOf(events(start(), reply(native, { raw: { response: modern } }), end()))
    await expect(readSessionEvidence(session, current)).rejects.toThrow(/冲突/)
  })
  it.each([
    null, {}, { ...native, dshSessionId: '' }, { ...native, dshSessionId: 'other' }, { ...native, codexSessionId: 'other' },
    { ...native, codexTurnId: ' ' }, { ...modern, operationLedgerVersion: 2 },
  ])('blocks orphan, conflicting and unsupported own replay %j', async response => {
    const { session } = sessionOf(events(start(), reply(native), reply(response), end()))
    await expect(readSessionEvidence(session, current)).rejects.toThrow(/缺失或冲突/)
  })
  it('uses the selected inherited completion, not the synthetic closer or the lifecycle offset', async () => {
    const { session } = fork(events(start(), reply(native, { tool: true }), reply(modern)))
    const evidence = await readSessionEvidence(session, current, () => null)
    expect(evidence).toMatchObject({
      fork: { threadId: 'native', lastTurnId: 'turn', inheritedEventCount: 3 }, parentSessionId: 'parent', requireExisting: false,
    })
    expect(evidence.own).toBeUndefined()
    expect(session.firstLiveSeq).toBeGreaterThan(3)
  })
  it('rechecks both the parent cut and restored child, without attributing the parent ledger to the child', async () => {
    const { rows } = fork(events(start(), reply(native), end()))
    const child = { ...modern, dshSessionId: 'child', codexSessionId: 'child-native' }
    const log = [...rows, ...events(start(2), reply(child, { turn: 2 }), end(2)).map((event, index) => ({ ...event, seq: SessionSeq(rows.length + index) }))]
    const { session } = sessionOf(log, 3, 'parent')
    expect(await readSessionEvidence(session, current)).toMatchObject({
      own: { threadId: 'child-native' }, fork: { threadId: 'native', inheritedEventCount: 3 }, requireExisting: true,
    })
    await expect(readSessionEvidence(sessionOf(log, 3, 'stranger').session, current)).rejects.toThrow(/分支/)
    await expect(readSessionEvidence(fork(rows).session, current)).rejects.toThrow(/分支/)
  })
  it('never falls back to an older stop when the chosen boundary does not prove completion', async () => {
    for (const tail of [
      reply(native, { tool: true }), reply(native, { empty: true }), reply(modern, { interrupted: true }),
      reply(modern, { tool: true }), reply(modern, { raw: { response: native } }), reply(native, { provider: 'other' }),
      reply({ ...native, operationLedgerVersion: 1 }), reply({ dshSessionId: 'parent', codexSessionId: 'native' }),
      input(user('newer')), ['turn/end', { turn: 1, reason: { kind: 'interrupted' } }] as SessionEventInput,
    ]) {
      const { session } = fork(events(start(), reply(modern), tail))
      await expect(readSessionEvidence(session, current)).rejects.toThrow(/分支/)
    }
    await expect(readSessionEvidence(fork(events(start(), input(user('no reply')))).session, current)).rejects.toThrow(/分支/)
  })
  it('requires a checked open turn, exact id/source/content/order and an unambiguous request tail', async () => {
    const old = user('old'), one = user('one'), two = user('two')
    const { session } = sessionOf(events(start(), input(old), end(), start(2), input(one), input(two)))
    const evidence = await readSessionEvidence(session, current, () => 3)
    expect([...evidence.currentTurnMessageIds]).toEqual([one.id, two.id])
    expect(verifiedInputs(evidence, [old, one, one, two], [one.id, one.id, two.id])).toEqual([
      { id: one.id, seq: 4 }, { id: two.id, seq: 5 },
    ])
    expect(() => verifiedInputs(evidence, [old], [old.id])).toThrow()
    expect(() => verifiedInputs(evidence, [one, { ...one, content: text('changed') }], [one.id])).toThrow()
    expect(() => verifiedInputs(evidence, [{ ...one, source: { kind: 'model' as const, provider: 'codex', model: 'm' } }], [one.id])).toThrow()
    expect(() => verifiedInputs(evidence, [one, { role: 'user', content: text('untracked') }], [one.id])).toThrow()
    expect(() => verifiedInputs(evidence, [two, one], [two.id, one.id])).toThrow()
    expect(() => verifiedInputs(evidence, [one, two], [two.id, one.id])).toThrow()
    expect(() => verifiedInputs(evidence, [one], [two.id])).toThrow()
    const assistant = createAssistantMessage({ content: [], source: { provider: 'other', model: 'm' } })
    expect(() => verifiedInputs(evidence, [one, assistant], [one.id])).toThrow()
    const unchecked = await readSessionEvidence(session, current)
    expect(() => verifiedInputs(unchecked, [one], [one.id])).toThrow(/边界/)
    await expect(readSessionEvidence(session, current, open)).rejects.toThrow(/变化/)
  })
  it('distinguishes an exact current steer from absence, a collision, a duplicate or an earlier entry', async () => {
    const old = user('text'), now = user('text')
    const { session } = sessionOf(events(start(), input(old), end(), start(2), input(now)))
    const evidence = await readSessionEvidence(session, current, () => 3)
    expect(hasSteerMessage(evidence, now.id, 'text')).toBe(true)
    expect(hasSteerMessage(evidence, 'absent', 'text')).toBe(false)
    expect(() => hasSteerMessage(evidence, old.id, 'text')).toThrow()
    expect(() => hasSteerMessage(evidence, now.id, 'TEXT')).toThrow()
    const duplicate = sessionOf(events(start(), input(old), end(), start(2), input(old)))
    await expect(readSessionEvidence(duplicate.session, current, () => 3)).rejects.toThrow(/消息号/)
  })
  it('does not carry user references through a turn boundary or authorize from a closed turn', async () => {
    const original = user('earlier')
    const { session, rows } = sessionOf(events(start(), input(original)))
    const active = await readSessionEvidence(session, current, open)
    rows.push({ type: 'turn/end', seq: SessionSeq(2), time: 1, data: { turn: 1, reason: { kind: 'completed' } } })
    expect(() => verifiedInputs(active, [original], [original.id])).toThrow(/变化/)
    const closed = await readSessionEvidence(session, current, () => null)
    expect(closed.currentTurnMessageIds.size).toBe(0)
    expect(() => hasSteerMessage(closed, 'missing', 'text')).toThrow(/边界/)
    rows.push({ type: 'turn/start', seq: SessionSeq(3), time: 1, data: { turn: 2 } })
    const reopened = await readSessionEvidence(session, current, () => 3)
    expect(() => hasSteerMessage(reopened, original.id, 'earlier')).toThrow(/消息号/)
  })
  it('rejects changed owner, cut, turn or log during the read and stale snapshots afterwards', async () => {
    for (const change of ['agent', 'cut', 'turn', 'append']) {
      let valid = true, boundary: number | null = 0
      const { session, rows, read } = sessionOf(events(start()))
      read.mockImplementationOnce(async () => {
        const page = [...rows]
        if (change === 'agent') valid = false
        if (change === 'cut') Object.assign(session, { inheritedEventCount: 1 })
        if (change === 'turn') boundary = null
        if (change === 'append') rows.push({ type: 'turn/end', seq: SessionSeq(1), time: 1, data: { turn: 1, reason: { kind: 'completed' } } })
        return page
      })
      await expect(readSessionEvidence(session, () => valid, () => boundary)).rejects.toThrow(/变化/)
    }
    const { session, rows } = sessionOf(events(start()))
    const evidence = await readSessionEvidence(session, current, open)
    rows.pop()
    expect(() => hasSteerMessage(evidence, 'new', 'text')).toThrow(/变化/)
    await expect(readSessionEvidence(session, current, () => null)).rejects.toThrow(/变化/)
  })
  it('checks every page and reuses only complete immutable prefixes on the same session object', async () => {
    const log = events(...Array.from({ length: 300 }, (): SessionEventInput => ['session/end-seed', {}]))
    const { session, read, rows } = sessionOf(log)
    read.mockRejectedValueOnce(new Error('synthetic private payload'))
    await expect(readSessionEvidence(session, current)).rejects.toThrow(/^Codex 会话历史读取失败，不能安全恢复，请核查原会话。$/)
    read.mockImplementationOnce(async () => rows.slice(0, 256)).mockResolvedValueOnce([])
    await expect(readSessionEvidence(session, current)).rejects.toThrow(/缺失或冲突/)
    read.mockImplementationOnce(async () => rows.slice(0, 256).reverse())
    await expect(readSessionEvidence(session, current)).rejects.toThrow(/缺失或冲突/)
    await readSessionEvidence(session, current)
    expect(read.mock.calls.slice(-2)).toEqual([[0, 256], [256, 300]])
    rows.push({ type: 'turn/start', seq: SessionSeq(300), time: 1, data: { turn: 1 } })
    await readSessionEvidence(session, current, () => 300)
    expect(read).toHaveBeenLastCalledWith(300, 301)
    const other = sessionOf(log)
    await readSessionEvidence(other.session, current)
    expect(other.read).toHaveBeenCalledTimes(2)
  })
  it('bounds cold scans and times out without granting evidence or continuing to read', async () => {
    const { session, read } = sessionOf(events(start()))
    await expect(readSessionEvidence({ ...session, seq: SessionLogOffset(65_537) }, current)).rejects.toThrow(/安全读取范围/)
    expect(read).not.toHaveBeenCalled()
    vi.useFakeTimers()
    try {
      read.mockImplementationOnce(() => new Promise(() => {}))
      const timeout = expect(readSessionEvidence(session, current)).rejects.toThrow(/超时/)
      await vi.advanceTimersByTimeAsync(10_000)
      await timeout
      expect(read).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
})
