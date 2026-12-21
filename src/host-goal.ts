/** DSH owns goal identity and scheduling; Codex executes one admitted round. */
import { isDeepStrictEqual } from 'node:util'
import { goalLimited, sameNativeGoal, type NativeControls } from './native-controls.ts'
import type { NativeGoal, NativeState } from './native-state.ts'

export interface HostGoalRef { id: string; revision: number }
export interface HostGoal extends HostGoalRef {
  objective: string
  createdAt?: number
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  activation: 'armed' | 'disarmed'
  roundsStarted: number
}
export interface HostGoalRound extends HostGoalRef { round: number }
export interface HostGoalPort {
  current(): HostGoal | undefined
  settle(ref: HostGoalRef, phase: 'paused' | 'blocked' | 'complete', reason?: { code: string; message: string }): void
}
interface Deps {
  host?: HostGoalPort
  state(): NativeState
  bind(binding: NativeState['hostGoal']): void
  controls: NativeControls
  request(method: string, params: Record<string, unknown>): Promise<unknown>
}
const same = (a: HostGoalRef | null | undefined, b: HostGoalRef | null | undefined): boolean => !!a && !!b && a.id === b.id && a.revision === b.revision
type Binding = NativeState['hostGoal']
function sameRound(host: HostGoal, current: HostGoal | undefined): boolean {
  return !!current && same(host, current) && host.createdAt === current.createdAt && host.objective === current.objective
    && host.roundsStarted === current.roundsStarted && host.phase === current.phase && host.activation === current.activation
}
function owns(binding: Binding, native: NativeGoal | null): boolean {
  return !!binding && !!native && binding.nativeCreatedAt === native.createdAt && binding.objective === native.objective
}
function canSync(host: HostGoal, binding: Binding, native: NativeGoal | null): boolean {
  if (!binding) return !native
  return owns(binding, native) && binding.id === host.id && binding.hostCreatedAt === host.createdAt
    && (binding.round ?? 0) <= host.roundsStarted && binding.revision <= host.revision
    && (binding.revision !== host.revision || binding.objective === host.objective)
}
function matches(host: HostGoal, binding: Binding): boolean {
  return !!binding && same(host, binding) && host.objective === binding.objective && host.createdAt === binding.hostCreatedAt
    && host.roundsStarted === binding.round && host.revision === binding.admittedRevision
}

export class HostGoalBridge {
  private chain: Promise<void> = Promise.resolve()
  private round: { host: HostGoal; binding: NonNullable<Binding>; continued?: boolean } | undefined
  reporting = false
  synchronizing = false
  constructor(private readonly deps: Deps) {}
  current(): HostGoal | undefined {
    const goal = this.deps.host?.current()
    return goal && { ...goal }
  }
  managed(): boolean { return !!this.current() || !!this.deps.state().hostGoal }
  private confirmedActive(binding: NonNullable<Binding>, continued = false): boolean {
    const { goal, hostGoal, goalControl } = this.deps.state()
    return !this.deps.controls.verifyingGoal && !goalControl.error && isDeepStrictEqual(binding, hostGoal)
      && owns(binding, goal) && goal?.status === (continued ? 'paused' : 'active') && !goalLimited(goal)
  }
  invalidated(): boolean {
    return !!this.round && (!sameRound(this.round.host, this.current()) || !this.confirmedActive(this.round.binding, this.round.continued))
  }
  /** A settings handoff spans finish(), which deliberately drops the live grant.
   * Retain the original DSH identity, not authority to activate another goal. */
  permissionHandoff() {
    const previous = this.round
    if (!previous) return undefined
    const { host, binding } = previous
    const current = () => sameRound(host, this.current()) && matches(host, this.deps.state().hostGoal)
    return {
      current,
      restore: () => {
        if (this.round || !current() || !this.confirmedActive(binding, true)) return false
        // Codex stays paused. Only the already admitted DSH round may continue;
        // making the native goal active again can spawn a second executor.
        this.round = { host, binding, continued: true }
        return true
      },
    }
  }
  accepts(round: HostGoalRound): boolean {
    const goal = this.current()
    return same(round, goal) && goal?.phase === 'active' && goal.activation === 'armed' && round.round > 0 && round.round === goal.roundsStarted
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.chain.then(async () => {
      this.synchronizing = true
      try { return await action() }
      finally { this.synchronizing = false }
    })
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }
  private settle(ref: HostGoal, phase: 'paused' | 'blocked' | 'complete', reason?: { code: string; message: string }): void {
    if (!sameRound(ref, this.current()) || ref.phase !== 'active') return
    this.reporting = true
    try { this.deps.host?.settle({ id: ref.id, revision: ref.revision }, phase, reason) }
    finally { this.reporting = false }
  }
  private conflict(host: HostGoal): false {
    this.settle(host, 'blocked', { code: 'codex-goal-conflict', message: 'Codex 原生目标已清除或归属冲突。请核实已有目标；DSH 不会接管独立目标。' })
    return false
  }
  private report(ref: HostGoal, goal: NativeGoal, allowPause: boolean): void {
    if (goal.status === 'complete') this.settle(ref, 'complete')
    else if (goalLimited(goal)) {
      this.settle(ref, 'blocked', goal.status === 'usageLimited'
        ? { code: 'codex-usage-limit', message: 'Codex 已达到原生用量限制。' }
        : { code: 'codex-token-budget', message: 'Codex 原生目标已达到 token 预算；增加 DSH 轮数不会解除此限制。' })
    }
    else if (goal.status === 'paused' && allowPause) this.settle(ref, 'paused')
    else if (goal.status === 'blocked') this.settle(ref, 'blocked', { code: 'codex-blocked', message: 'Codex 报告目标受阻，请查看本轮回复。' })
  }
  /** Synchronize without creating an unowned native continuation. */
  sync(): Promise<void> {
    return this.serial(async () => {
      const requested = this.current()
      try { await this.syncNow(requested) }
      catch (error) {
        if (requested) this.settle(requested, 'blocked', { code: 'codex-goal-sync', message: String(error).slice(0, 1000) })
        throw error
      }
    })
  }
  private async syncNow(host: HostGoal | undefined, source?: HostGoalRound): Promise<boolean> {
    const binding = this.deps.state().hostGoal
    if (!host && !binding) return true
    const controls = this.deps.controls
    let native = await controls.getGoal()
    if (!isDeepStrictEqual(binding, this.deps.state().hostGoal)) return false
    if (!host) {
      if (this.current()) return false
      if (native && owns(binding, native)) await controls.clearGoal(native, 'user')
      this.deps.bind(null)
      return !this.current()
    }
    if (!sameRound(host, this.current())) return false
    // Completed historical DSH goals do not claim a fresh native thread.
    if (!binding && host.phase === 'complete') return true
    // A name is not evidence of ownership. Only the same DSH owner may edit
    // its prior binding, and only while Codex still has the bound instance.
    if (!canSync(host, binding, native)) return this.conflict(host)
    if (native && goalLimited(native) && native.status !== 'complete') {
      this.report(host, native, false)
      if (native.status === 'active') await controls.writeGoal(native, { status: 'paused' }, 'automatic')
      return host.phase !== 'active'
    }
    if (native && native.objective === host.objective && (native.status === 'complete' || native.status === 'blocked' && same(host, binding))) {
      if (host.phase !== 'active') return true
      if (!matches(host, binding)) return source ? this.conflict(host) : false
      this.report(host, native, false)
      return false
    }
    // An RPC for an earlier round may be replayed with a new message id.
    if (source && source.round <= (binding?.round ?? 0)) return false
    if (source && native?.status === 'active') {
      // A stale continuation may already have an executor. Do not start a second one.
      await controls.writeGoal(native, { status: 'paused' }, 'automatic')
      this.settle(host, 'blocked', { code: 'codex-goal-active', message: '原生目标已自行启动，已暂停目标。请核实当前回合后再恢复。' })
      return false
    }
    if (!native || native.objective !== host.objective) {
      if (!host.objective.trim() || host.objective.length > 4000) throw new Error('Codex 目标需非空且不超过 4000 字符。')
      const previous = native
      native = await controls.writeGoal(previous, { objective: host.objective, status: 'paused', ...(previous?.tokenBudget != null ? { tokenBudget: previous.tokenBudget } : {}) }, 'user')
      if (previous?.tokenBudget != null && native.tokensUsed < previous.tokensUsed) throw new Error('Codex 替换目标后无法核实原预算用量，请检查目标后恢复。')
    }
    // The high water mark survives edits. Passive sync can advance revision,
    // but it cannot turn the previous round into a grant for the new revision.
    if (!isDeepStrictEqual(binding, this.deps.state().hostGoal)) return false
    const admittedRevision = source?.revision ?? binding?.admittedRevision
    const next = { id: host.id, revision: host.revision, objective: host.objective, nativeCreatedAt: native.createdAt,
      ...(host.createdAt !== undefined ? { hostCreatedAt: host.createdAt } : {}), round: source?.round ?? binding?.round ?? 0,
      ...(admittedRevision !== undefined ? { admittedRevision } : {}) }
    this.deps.bind(next)
    if (!sameRound(host, this.current())) return false
    if (goalLimited(native)) { this.report(host, native, false); return false }
    const status = source ? 'active' : host.phase === 'complete' ? 'complete' : host.phase === 'blocked' ? 'blocked' : 'paused'
    if (native.status !== status) native = await controls.writeGoal(native, { status }, 'user')
    if (!sameRound(host, this.current()) || !isDeepStrictEqual(next, this.deps.state().hostGoal)) {
      if (native.status === 'active') {
        const latest = await controls.getGoal()
        if (latest?.status === 'active' && sameNativeGoal(native, latest) && isDeepStrictEqual(next, this.deps.state().hostGoal)) await controls.writeGoal(latest, { status: 'paused' }, 'automatic')
      }
      return false
    }
    return true
  }
  prepare(source?: HostGoalRound): Promise<boolean> {
    return this.serial(async () => {
      if (source && !this.accepts(source)) return false
      const requested = this.current()
      try {
        const stable = await this.syncNow(requested, source)
        if (!stable || source && !this.accepts(source)) {
          if (source) return false
          throw new Error('目标状态在准备期间发生变化，请重试当前输入。')
        }
        const binding = this.deps.state().hostGoal
        if (source && (!requested || !binding || !matches(requested, binding) || !this.confirmedActive(binding))) return false
        this.round = source && requested && binding ? { host: { ...requested }, binding: { ...binding } } : undefined
        return true
      } catch (error) {
        if (requested) this.settle(requested, 'blocked', { code: 'codex-goal-sync', message: String(error).slice(0, 1000) })
        throw error
      }
    })
  }
  /** Re-read authority before reporting; automatic boundary pauses never echo to DSH. */
  finish(failure?: string): Promise<void> {
    const round = this.round?.host
    const continued = this.round?.continued
    const binding = this.round?.binding ?? this.deps.state().hostGoal
    this.round = undefined
    return this.serial(async () => {
      try {
        const goal = await this.deps.controls.getGoal()
        if (!isDeepStrictEqual(binding, this.deps.state().hostGoal)) return
        if (!goal || !owns(binding, goal)) {
          if (round) this.conflict(round)
          return
        }
        if (round) {
          if (!matches(round, binding)) return
          // Native failures may already mark the goal blocked. Keep the actual
          // turn error instead of settling first with the generic blocker.
          if (failure) this.settle(round, 'blocked', { code: 'codex-turn-failed', message: failure.slice(0, 1000) })
          else this.report(round, goal, !continued)
        }
        if (goal.status === 'active') await this.deps.controls.writeGoal(goal, { status: 'paused' }, 'automatic')
      } catch (error) {
        if (round) this.settle(round, 'blocked', { code: 'codex-goal-sync', message: String(error).slice(0, 1000) })
        throw error
      }
    })
  }
  fail(error: Error): void {
    const round = this.round
    this.round = undefined
    if (round && isDeepStrictEqual(round.binding, this.deps.state().hostGoal)) this.settle(round.host, 'blocked', { code: 'codex-connection-lost', message: error.message.slice(0, 1000) })
  }
  suspend(): void {
    const current = this.current()
    if (current && matches(current, this.deps.state().hostGoal)) this.settle(current, 'paused')
    this.round = undefined
  }
}
