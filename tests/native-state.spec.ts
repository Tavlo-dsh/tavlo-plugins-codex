import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { checkSessionLog, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService, type SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import { appendPluginRecord, Session } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { foldNativeState, initialNativeState, nativeStateProjection, nativeStateProjectionWithDefaults, legacyStatePatch, STATE_RECORD, type NativeState } from '../src/native-state.ts'

// Only a test fixture can manufacture 0.2.4 records. Runtime reads them but never appends them.
function publishNativeState(session: Session, state: NativeState, previous: NativeState): void {
  const patch = legacyStatePatch(state, previous)
  if (patch) appendPluginRecord(session, 'plugin:tavlo-codex/state-patch', patch)
}

class TestSessionData extends SessionDataService {
  protected async createData(header: SessionHeader, options: SessionDataCreateOptions) {
    return new ArraySessionData(checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'), this)
  }
  async open(): Promise<never> { throw new Error('No stored sessions') }
}

async function createSession(ctx: Context, id: string, previous?: Session) {
  const seed = previous && JSON.parse(JSON.stringify(await previous.readEvents()))
  const data = await ctx.sessionData.create(SessionId(id), {}, { seed })
  return Session.fromData(data, { mode: previous ? 'restore' : 'create' })
}

describe('native state through real DSH persistence and projections', () => {
  it('publishes a client snapshot and replays persisted events without touching the model surface', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(TestSessionData)
      await ctx.plugin(SessionProjectionRegistry)
      const handle = await ctx.sessionProjections.register(nativeStateProjection)
      const session = await createSession(ctx, 'native-state-test')
      const state = initialNativeState()
      state.threadId = 'thread'
      state.usage.consumed.totalTokens = 330
      state.usage.lastTurn = { turnId: 'turn', outputTokens: 30, durationMs: 1500 }
      state.speed = { selected: 'fast', effectiveTier: 'fast', capability: 'supported' }
      publishNativeState(session, state, handle.stateOf(session))
      expect(handle.stateOf(session)).toEqual(state)
      expect(ctx.sessionProjections.snapshot(session).values.tavloCodex).toMatchObject({ threadId: 'thread', usage: state.usage, speed: state.speed })
      expect(ctx.sessionProjections.summaryKeys().has('tavloCodex')).toBe(false)
      expect(session.readonlyView().getState('tavloCodex')).toMatchObject({
        value: state, meta: { stateVersion: nativeStateProjection.stateVersion, error: false },
      })
      // Restoration is tested using the persisted event bytes, not only a mocked fold.
      const restored = await createSession(ctx, 'restored', session)
      expect(handle.stateOf(restored)).toEqual(state)
      expect(restored.surface.nodes).toHaveLength(0)
    } finally { await ctx.fiber.dispose() }
  })
  it('replays mixed legacy and incremental records without duplicating unchanged tool output', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(TestSessionData)
      await ctx.plugin(SessionProjectionRegistry)
      const handle = await ctx.sessionProjections.register(nativeStateProjection)
      const session = await createSession(ctx, 'long-history')
      const state = initialNativeState()
      const output = 'retained output'.repeat(4096)
      state.tools.first = { threadId: 'thread', turnId: 'turn', itemId: 'first', type: 'commandExecution', status: 'completed', output, truncated: false, messages: [] }
      state.diff = { turnId: 'turn', text: output, truncated: false }
      state.turnId = 'turn'
      appendPluginRecord(session, STATE_RECORD, state)
      const publish = () => publishNativeState(session, state, handle.stateOf(session))
      for (let turn = 1; turn <= 50; turn++) {
        state.usage.consumed.totalTokens = turn
        publish()
      }
      const wire = ctx.sessionProjections.snapshot(session).values.tavloCodex
      expect(wire).not.toHaveProperty('tools')
      expect(wire).not.toHaveProperty('diff')
      const incremental = JSON.stringify(session.snapshotEvents().slice(1))
      expect(incremental).not.toContain(output)
      expect(incremental.length).toBeLessThan(output.length * 2)
      state.tools.second = { ...state.tools.first, itemId: 'second', output: 'new' }
      delete state.tools.first
      delete state.diff
      delete state.turnId
      publish()
      state.tools.second.output = 'updated'
      publish()
      const count = session.snapshotEvents().length
      publish()
      expect(session.snapshotEvents()).toHaveLength(count)
      const reopened = await createSession(ctx, 'long-history-reopened', session)
      expect(handle.stateOf(reopened)).toStrictEqual(state)
    } finally { await ctx.fiber.dispose() }
  })
  it('marks a malformed old record untrusted without changing the last known fields or mutating the input', () => {
    const previous = { ...initialNativeState(), threadId: 'known-thread' }
    const original = structuredClone(previous)
    const malformed = { type: 'plugin:tavlo-codex/state', ignorable: true, data: { version: 99 }, seq: 0, time: 0 } as never
    const result = foldNativeState(Object.freeze(previous), malformed)
    expect(previous).toStrictEqual(original)
    expect(result).toStrictEqual({ ...original, untrusted: true })
  })
  it.each([STATE_RECORD, 'plugin:tavlo-codex/state-patch'] as const)('keeps %s corruption untrusted across valid updates and replay', async recordType => {
    const ctx = new Context()
    try {
      await ctx.plugin(TestSessionData)
      await ctx.plugin(SessionProjectionRegistry)
      const handle = await ctx.sessionProjections.register(nativeStateProjection)
      const session = await createSession(ctx, 'corrupt-legacy')
      const lastGood = { ...initialNativeState(), threadId: 'known-thread', dshSessionId: session.id, turnId: 'turn' }
      const fileId = `tavlo_${'a'.repeat(64)}`
      lastGood.tools[fileId] = { threadId: 'known-thread', turnId: 'turn', itemId: 'file', type: 'fileChange',
        status: 'completed', output: 'known-output', truncated: false, messages: [] }
      const withDiff = { ...lastGood, diff: { turnId: 'turn', text: 'known-diff', truncated: false } }
      appendPluginRecord(session, STATE_RECORD, withDiff)
      expect(handle.stateOf(session)).toStrictEqual(withDiff)

      const marker = 'synthetic-corrupt-content'
      const badData = recordType === STATE_RECORD
        ? { ...withDiff, threadId: marker, version: 99 }
        : { tools: { [fileId]: null }, diff: { turnId: 'turn', text: marker, truncated: 'not-a-boolean' } }
      appendPluginRecord(session, recordType, badData as never)
      const tainted = handle.stateOf(session)
      expect(tainted).toStrictEqual({ ...withDiff, untrusted: true })
      const wire = ctx.sessionProjections.snapshot(session).values.tavloCodex
      expect(wire?.diff?.text).toBe('known-diff')
      expect(wire?.files).toMatchObject([{ callId: fileId }])
      expect(wire).not.toHaveProperty('untrusted')
      expect(JSON.stringify([tainted, wire])).not.toContain(marker)

      const checkpoint = nativeStateProjection.stateSchema.parse(JSON.parse(JSON.stringify(tainted)))
      expect(checkpoint).toStrictEqual(tainted)
      expect(legacyStatePatch(withDiff, checkpoint)).toBeUndefined()
      expect(legacyStatePatch(checkpoint, withDiff)).toBeUndefined()
      const updated = { ...lastGood, tools: {}, usage: { ...lastGood.usage, consumed: { ...lastGood.usage.consumed, totalTokens: 50 } } }
      const prefixLength = session.snapshotEvents().length
      publishNativeState(session, updated, withDiff)
      expect(handle.stateOf(session)).toStrictEqual({ ...updated, untrusted: true })
      const replaced = { ...updated, turnId: 'new-turn' }
      appendPluginRecord(session, STATE_RECORD, replaced)
      const expected = { ...replaced, untrusted: true }
      expect(handle.stateOf(session)).toStrictEqual(expected)
      expect(session.snapshotEvents().slice(prefixLength).reduce(foldNativeState, checkpoint)).toStrictEqual(expected)

      const restored = await createSession(ctx, 'corrupt-legacy-restored', session)
      expect(handle.stateOf(restored)).toStrictEqual(expected)
      expect(restored.readonlyView().getState('tavloCodex')).toMatchObject({ meta: { stateVersion: 13, error: false } })
      expect(restored.surface.nodes).toHaveLength(0)
    } finally { await ctx.fiber.dispose() }
  })
  it('loads pre-Fast records with inherited speed instead of dropping their state', () => {
    const previous = initialNativeState()
    const { speed: _speed, ...legacy } = previous
    const event = { type: 'plugin:tavlo-codex/state', ignorable: true, data: { ...legacy, threadId: 'old-thread' }, seq: 0, time: 0 } as never
    expect(foldNativeState(previous, event)).toMatchObject({ threadId: 'old-thread', speed: { selected: 'inherit', capability: 'unknown' } })
  })
  it.each([true, false, undefined])('exposes the deployment default %s without persisting it in history', async fastMode => {
    const ctx = new Context()
    try {
      await ctx.plugin(TestSessionData)
      await ctx.plugin(SessionProjectionRegistry)
      const handle = await ctx.sessionProjections.register(nativeStateProjectionWithDefaults(fastMode))
      const session = await createSession(ctx, 'default-speed-test')
      const state = initialNativeState()
      publishNativeState(session, state, handle.stateOf(session))
      expect(ctx.sessionProjections.snapshot(session).values.tavloCodex).toEqual({
        ...nativeStateProjection.wire.view(state), ...(fastMode === undefined ? {} : { fastModeDefault: fastMode }),
      })
      expect(handle.stateOf(session)).toEqual(state)
      expect(JSON.stringify(session.snapshotEvents())).not.toContain('fastModeDefault')
    } finally { await ctx.fiber.dispose() }
  })
})
