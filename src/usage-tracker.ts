import { tokenUsage } from './events.ts'
import { zeroUsage } from './native-state.ts'
import type { NativeState, Usage } from './native-state.ts'
import { positiveInteger, record } from './protocol.ts'

const fields = Object.keys(zeroUsage()) as (keyof Usage)[]
const normalize = (raw: unknown): Usage | undefined => {
  const u = tokenUsage(raw), reported = record(raw).totalTokens
  if (!u || !positiveInteger(u.totalTokens) || (reported !== undefined && reported !== u.totalTokens)) return undefined
  return { ...zeroUsage(), ...u }
}
const add = (a: Usage, b: Usage): Usage => Object.fromEntries(fields.map(k => [k, a[k] + b[k]])) as Usage
const subtract = (a: Usage, b: Usage): Usage => Object.fromEntries(fields.map(k => [k, a[k] - b[k]])) as Usage
const contains = (a: Usage, b: Usage): boolean => fields.every(k => a[k] >= b[k])

/** A cumulative watermark, not a sum of notifications. Unknown resumed history is excluded. */
export class UsageTracker {
  private resetFrom: string | undefined
  private activeTurnId: string | undefined
  private finishedTurn: { turnId: string; durationMs?: number } | undefined
  constructor(private state: NativeState['usage'], newThread: boolean) {
    if (newThread) this.resetThread()
    else {
      // A restored lastTurn describes history, not a live owner for late notifications.
      this.state = { ...state, turnConsumed: zeroUsage() }
      // Legacy projections cleared only `last`, or persisted the zero-component transition.
      if (state.awaitingRequest || state.last?.totalTokens === 0 || (!state.last && state.nativeTotal?.totalTokens)) this.clearSample()
    }
  }
  get snapshot(): NativeState['usage'] { return structuredClone(this.state) }
  beginTurn(model: string): void {
    const changedModel = this.state.model !== undefined && this.state.model !== model
    this.resetFrom = this.state.turnId
    this.activeTurnId = undefined
    this.finishedTurn = undefined
    this.state = { ...this.state, model, turnConsumed: zeroUsage() }
    if (changedModel) { this.clearContext(); delete this.state.lastTurn }
  }
  clearContext(): void { delete this.state.last; delete this.state.contextWindow }
  clearSample(): void {
    delete this.state.last
    this.state.awaitingRequest = true
  }
  resetThread(): void {
    this.resetFrom = undefined
    this.activeTurnId = undefined
    this.finishedTurn = undefined
    this.state = { consumed: zeroUsage(), turnConsumed: zeroUsage(), nativeTotal: zeroUsage(), baseline: 'exact' }
  }
  rebaseUnknown(): void {
    this.resetFrom = undefined
    this.activeTurnId = undefined
    delete this.state.awaitingRequest
    delete this.state.nativeTotal
    delete this.state.baseline
    delete this.state.turnId
    delete this.state.lastTurn
    this.finishedTurn = undefined
    this.clearContext()
    this.state.turnConsumed = zeroUsage()
  }
  setActiveTurnId(turnId: string | undefined): void {
    this.activeTurnId = turnId
    if (turnId && this.state.turnId !== turnId) this.state = { ...this.state, turnId }
  }
  /** Pair output with native whole-turn duration, never a DSH mirrored tool step's timing. */
  finishTurn(turnId: string, durationMs: unknown): void {
    if (this.activeTurnId !== turnId || (this.finishedTurn?.turnId === turnId && this.finishedTurn.durationMs)) return
    this.finishedTurn = positiveInteger(durationMs) ? { turnId, durationMs } : { turnId }
    this.refreshTurnTiming()
  }
  private refreshTurnTiming(): void {
    if (this.finishedTurn?.durationMs && this.state.turnId === this.finishedTurn.turnId) {
      const outputTokens = this.state.turnConsumed.outputTokens
      if (positiveInteger(outputTokens)) {
        const { turnId, durationMs } = this.finishedTurn
        this.state = { ...this.state, lastTurn: { turnId, durationMs, outputTokens } }
      }
    }
  }
  update(raw: unknown, turnId: string | undefined, model: string, active: boolean, compacting = false): boolean {
    const wire = record(raw), total = normalize(wire.total), last = normalize(wire.last)
    if (total === undefined || last === undefined || !contains(total, last)) return false
    const previous = this.state.nativeTotal
    if (turnId && this.activeTurnId && this.activeTurnId !== turnId) return false
    if (active && turnId && !this.activeTurnId && this.state.turnId === turnId) return false
    // Neither a changed `last` nor a new window at the old watermark proves a new request.
    if (previous?.totalTokens === total.totalTokens) return false
    const effectiveTurnId = turnId ?? this.activeTurnId
    const observedTurn = active || (this.activeTurnId !== undefined && this.finishedTurn?.turnId === this.activeTurnId)
    const contextWindow = positiveInteger(wire.modelContextWindow) ? wire.modelContextWindow
      : this.state.model === model ? this.state.contextWindow : undefined
    let delta: Usage
    let baseline = this.state.baseline ?? 'exact'
    if (compacting || !observedTurn) {
      // Carry a valid advancing watermark forward so redelivery (or the next delta)
      // cannot charge idle history or count compaction as an ordinary request.
      if (previous && !contains(total, previous)) return false
      if (compacting) this.clearSample()
      this.state.nativeTotal = total
      if (!this.state.awaitingRequest) {
        this.state.last = last
        this.state.model = model
        this.state.contextWindow = contextWindow
      }
      if (turnId) this.state.turnId = turnId
      return true
    } else if (previous === undefined) {
      delta = last
      baseline = 'inferred'
    } else if (!contains(total, previous)) {
      // A local begin, a missing id, or a change in bucket mix is not evidence of a reset.
      if (!this.resetFrom || !turnId || turnId !== this.activeTurnId || turnId === this.resetFrom
        || total.totalTokens >= previous.totalTokens) return false
      delta = last
      baseline = 'reset'
    } else {
      delta = subtract(total, previous)
      // Across a boundary last must fit wholly in new work. Outside it, a late
      // output correction can legitimately describe more than the latest delta.
      if (this.state.awaitingRequest && !contains(delta, last)) return false
    }
    const consumed = add(this.state.consumed, delta), turnConsumed = add(this.state.turnConsumed, delta)
    if (!fields.every(k => Number.isSafeInteger(consumed[k]) && Number.isSafeInteger(turnConsumed[k]))) return false
    this.resetFrom = undefined
    this.activeTurnId = effectiveTurnId
    const { contextWindow: _oldContextWindow, awaitingRequest: _waiting, ...current } = this.state
    this.state = {
      ...current, nativeTotal: total, last, baseline, model, consumed, turnConsumed,
      ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }
    this.refreshTurnTiming()
    return true
  }
}
