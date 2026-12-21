import { describe, expect, it } from 'vitest'
import { initialNativeState, nativeStateSchema, zeroUsage } from '../src/native-state.ts'
import { UsageTracker } from '../src/usage-tracker.ts'

const tokens = (inputTokens: number, outputTokens: number, cachedInputTokens = 0, reasoningOutputTokens = 0) => ({
  inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens, totalTokens: inputTokens + outputTokens,
})
const wire = (total: ReturnType<typeof tokens>, last = total, modelContextWindow = 1000) => ({ total, last, modelContextWindow })
const start = (first = tokens(700, 20)) => {
  const t = new UsageTracker(initialNativeState().usage, true)
  t.beginTurn('m'); t.setActiveTurnId('one')
  t.update(wire(first), 'one', 'm', true)
  return t
}
const read = (t: UsageTracker) => {
  const { last, consumed, turnConsumed, nativeTotal } = t.snapshot
  return [last?.totalTokens, consumed.totalTokens, turnConsumed.totalTokens, nativeTotal?.totalTokens]
}

describe('ordinary requests across native compaction and recovery', () => {
  it('C03: duplicate watermarks and changed last-only payloads do not undo the boundary', () => {
    const t = start()
    t.clearSample(); t.clearSample()
    for (const last of [tokens(700, 20), tokens(50, 1)]) {
      t.update(wire(tokens(700, 20), last), 'one', 'm', true)
      expect(read(t)).toEqual([undefined, 720, 720, 720])
    }
    expect(t.snapshot.contextWindow).toBe(1000)
    t.update(wire(tokens(790, 28), tokens(90, 8)), 'one', 'm', true)
    expect(read(t)).toEqual([98, 818, 818, 818])
  })

  it('C04: does not bill a running observation, even on redelivery after completion', () => {
    const t = start()
    t.clearSample()
    const during = wire(tokens(800, 25), tokens(100, 5))
    t.update(during, 'one', 'm', true, true)
    expect(read(t).slice(0, 3)).toEqual([undefined, 720, 720])
    t.clearSample()
    t.update(during, 'one', 'm', true)
    expect(read(t).slice(0, 3)).toEqual([undefined, 720, 720])
    t.update(wire(tokens(890, 33), tokens(90, 8)), 'one', 'm', true)
    expect(read(t)).toEqual([98, 818, 818, 923])
  })

  it('C06: a lower watermark needs a new turn identity, not just a local begin or a missing id', () => {
    const t = start()
    t.clearSample()
    const lower = wire(tokens(80, 5))
    t.update(lower, 'one', 'm', true)
    expect(read(t)).toEqual([undefined, 720, 720, 720])
    t.beginTurn('m'); t.setActiveTurnId('one')
    t.update(lower, 'one', 'm', true)
    expect(read(t)).toEqual([undefined, 720, 0, 720])
    t.beginTurn('m')
    t.update(lower, 'not-acknowledged', 'm', true)
    expect(read(t)).toEqual([undefined, 720, 0, 720])
    t.setActiveTurnId('two')
    t.update(lower, undefined, 'm', true)
    expect(read(t)).toEqual([undefined, 720, 0, 720])
    t.update(lower, 'two', 'm', true)
    expect(read(t)).toEqual([85, 805, 85, 85])
    expect(t.snapshot.baseline).toBe('reset')
    t.update(wire(tokens(700, 20)), 'one', 'm', false)
    expect(read(t)).toEqual([85, 805, 85, 85])
  })

  it('C07: idle history moves the watermark but charges neither ledger nor old turn timing', () => {
    const t = start(tokens(100, 5))
    t.finishTurn('one', 500)
    const old = t.snapshot
    const resumed = new UsageTracker(old, false)
    expect.soft(resumed.snapshot.turnConsumed).toEqual(zeroUsage())
    for (let i = 0; i < 2; i++) {
      resumed.update(wire(tokens(200, 10), tokens(100, 5)), 'one', 'm', false)
      expect(read(resumed).slice(1)).toEqual([105, 0, 210])
      expect(resumed.snapshot.lastTurn).toEqual({ turnId: 'one', outputTokens: 5, durationMs: 500 })
    }
    resumed.beginTurn('m'); resumed.setActiveTurnId('two')
    resumed.update(wire(tokens(270, 12), tokens(70, 2)), 'two', 'm', true)
    expect(read(resumed)).toEqual([72, 177, 72, 282])
    expect(old.turnConsumed.totalTokens).toBe(105)
  })

  it('C11: preserves the handshake boundary through projection, then accepts a matching new request', () => {
    const t = start(tokens(600, 10))
    const resumed = new UsageTracker(t.snapshot, false)
    resumed.clearSample()
    const saved = nativeStateSchema.shape.usage.parse(resumed.snapshot)
    expect(saved.awaitingRequest).toBe(true)
    const next = new UsageTracker(saved, false)
    next.update(wire(tokens(600, 10)), 'one', 'm', false)
    expect(read(next)).toEqual([undefined, 610, 0, 610])
    next.update(wire(tokens(650, 12), tokens(50, 2)), 'one', 'm', false)
    expect(read(next)).toEqual([undefined, 610, 0, 662])
    next.beginTurn('m'); next.setActiveTurnId('two')
    next.update(wire(tokens(730, 19), tokens(80, 7)), 'two', 'm', true)
    expect(read(next)).toEqual([87, 697, 87, 749])
    expect(next.snapshot.awaitingRequest).toBeUndefined()
    expect(t.snapshot.last?.totalTokens).toBe(610)
  })

  it('treats old cleared snapshots as waiting and retains the known same-model capacity', () => {
    const old = start().snapshot
    delete old.last
    const t = new UsageTracker(old, false)
    t.update(wire(tokens(740, 23), tokens(40, 3)), 'one', 'm', false)
    expect(read(t)).toEqual([undefined, 720, 0, 763])
    t.beginTurn('m'); t.setActiveTurnId('two')
    t.update({ total: tokens(830, 31), last: tokens(90, 8) }, 'two', 'm', true)
    expect(read(t)).toEqual([98, 818, 98, 861])
    expect(t.snapshot.contextWindow).toBe(1000)
  })

  it('pairs a late correction by completed turn id even when there is no speed measurement', () => {
    const t = start()
    t.finishTurn('one', undefined)
    t.update(wire(tokens(700, 25)), 'one', 'm', false)
    expect(read(t)).toEqual([725, 725, 725, 725])
    expect(t.snapshot.lastTurn).toBeUndefined()
  })

  it('does not resurrect a legacy zero sample or replace a confirmed request with a zero one', () => {
    const old = start().snapshot
    old.last = zeroUsage()
    const t = new UsageTracker(old, false)
    expect(t.snapshot.last).toBeUndefined()
    t.beginTurn('m'); t.setActiveTurnId('two')
    t.update(wire(tokens(790, 28), tokens(90, 8)), 'two', 'm', true)
    t.update(wire(tokens(790, 28), tokens(0, 0)), 'two', 'm', true)
    expect(read(t)).toEqual([98, 818, 98, 818])
  })

  it('keeps an unknown baseline inferred and never charges startup history on a fork', () => {
    const t = start()
    t.rebaseUnknown(); t.beginTurn('m'); t.setActiveTurnId('child')
    t.update(wire(tokens(900, 100), tokens(50, 5)), 'child', 'm', true)
    expect(read(t)).toEqual([55, 775, 55, 1000])
    expect(t.snapshot.baseline).toBe('inferred')
    t.update(wire(tokens(900, 100), tokens(50, 5)), 'child', 'm', true)
    expect(read(t)).toEqual([55, 775, 55, 1000])
  })

  it('requires a coherent new request instead of any change in totals after a boundary', () => {
    const t = start()
    t.clearSample()
    for (const invalid of [
      wire(tokens(790, 28), tokens(700, 20)),
      wire(tokens(790, 28), { ...tokens(90, 8), totalTokens: 100 }),
      wire(tokens(790, 28), tokens(0, 0)),
      wire(tokens(Number.MAX_SAFE_INTEGER, 28), tokens(90, 8)),
    ]) {
      t.update(invalid, 'one', 'm', true)
      expect(read(t)).toEqual([undefined, 720, 720, 720])
    }
    t.update(wire(tokens(790, 28), tokens(90, 8)), 'one', 'm', true)
    expect(read(t)).toEqual([98, 818, 818, 818])
  })
})

// Numeric replay only (handoff §6.2 and C.mjs); these are not live RPC captures.
describe('native notification totals are not the per-request audit ledger', () => {
  const before = wire(tokens(12791923, 73805, 12559187, 2461), tokens(244550, 915, 244210, 16), 258400)
  const interim = wire(before.total, { ...tokens(0, 0), totalTokens: 22461 }, 258400)
  const after = wire(tokens(12808943, 73883, 12569299, 2461), tokens(17020, 78, 10112), 258400)
  it.each([true, false])('A C12/C13: rejects zero-component samples (running=%s) without flashing 0%%', running => {
    const t = new UsageTracker(initialNativeState().usage, true)
    t.beginTurn('m'); t.setActiveTurnId('one')
    t.update(before, 'one', 'm', true)
    const base = t.snapshot.consumed.totalTokens
    expect(t.snapshot.last?.totalTokens).toBe(245465)
    t.clearSample()
    if (!running) t.clearSample()
    t.update(interim, 'one', 'm', true, running)
    expect(read(t)).toEqual([undefined, base, base, base])
    if (running) t.clearSample()
    expect(t.snapshot.contextWindow).toBe(258400)
    t.update(after, 'one', 'm', true)
    expect(t.snapshot.last).toEqual({ inputTokens: 6908, outputTokens: 78, cacheReadTokens: 10112,
      cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 17098 })
    expect(t.snapshot.consumed.totalTokens - base).toBe(17098)
    expect(t.snapshot.consumed.reasoningTokens).toBe(2461)
    expect(t.snapshot.consumed.totalTokens + 245502 + 2860).toBe(13131188)
  })

  it.each([
    { session: 'A', notified: 13565275, audit: 13813637, compactions: [245502 + 2860] },
    { session: 'B', notified: 154844, audit: 183842, compactions: [15772, 13226] },
  ])('$session: adjacent boundaries never add audit-only compression totals', ({ notified, audit, compactions }) => {
    // Only the ending aggregates are known here. Use a synthetic bucket split for this invariant.
    const t = start(tokens(notified, 0))
    for (const _ of compactions) {
      t.clearSample(); t.clearSample()
      t.update(wire(tokens(notified, 0)), 'one', 'm', true)
      expect(read(t)).toEqual([undefined, notified, notified, notified])
    }
    expect(audit - t.snapshot.consumed.totalTokens).toBe(compactions.reduce((sum, value) => sum + value, 0))
  })
})
