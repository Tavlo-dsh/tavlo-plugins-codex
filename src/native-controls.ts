import { isDeepStrictEqual } from 'node:util'
import { RpcError } from './app-server.ts'
import { goalSchema } from './native-state.ts'
import type { NativeGoal, NativeState } from './native-state.ts'
import { isEffortLevel } from './models.ts'
import { record, text } from './protocol.ts'
export type Mode = 'default' | 'plan'
export interface ControlsDeps {
  state(): NativeState
  update(patch: Partial<NativeState>): void
  request(method: string, params: Record<string, unknown>): Promise<unknown>
  canEditGoal?(): boolean
}
type GoalMutation = Partial<Pick<NativeGoal, 'objective' | 'status' | 'tokenBudget'>>
type GoalOrigin = 'user' | 'automatic'
export function sameNativeGoal(a: NativeGoal | null, b: NativeGoal | null): boolean {
  return !!a && !!b && a.threadId === b.threadId && a.createdAt === b.createdAt && a.objective === b.objective
}
export function goalLimited(goal: NativeGoal): boolean {
  return goal.status === 'usageLimited' || goal.status === 'budgetLimited' || (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget)
}
function regresses(previous: NativeGoal, next: NativeGoal): boolean {
  return sameNativeGoal(previous, next) && (previous.tokensUsed > next.tokensUsed || previous.status === 'complete' && next.status !== 'complete')
}
export function collaborationMode(mode: Mode, model: string, effort: string | null): object {
  return { mode, settings: { model, reasoning_effort: isEffortLevel(effort ?? '') ? effort : null, developer_instructions: null } }
}
export function unsupported(error: unknown): boolean {
  return error instanceof RpcError && (error.code === -32601 || (error.code === -32600 || error.code === -32602) && /experimental|unknown|unsupported|unrecognized|not found/i.test(error.message))
}
/** Current Codex normalizes its legacy `fast` alias to the `priority` tier. */
export function isFastTier(tier: unknown): boolean { return tier === 'fast' || tier === 'priority' }

/** Thread mutations never rewrite sandbox settings or retry an ambiguous model submission. */
export class NativeControls {
  private verification?: Promise<void>
  private cleared: NativeGoal | null = null
  constructor(private readonly deps: ControlsDeps) {}
  get verifyingGoal(): boolean { return !!this.verification }
  async setFast(enabled: boolean): Promise<void> {
    const serviceTier = enabled ? 'fast' : null
    try {
      await this.deps.request('thread/settings/update', { serviceTier })
      this.deps.update({ speed: { selected: enabled ? 'fast' : 'standard', effectiveTier: serviceTier, capability: 'supported' } })
    } catch (error) {
      this.deps.update({ speed: { ...this.deps.state().speed, ...(unsupported(error) ? { capability: 'unavailable' } : {}), error: String(error) } })
      throw error
    }
  }
  restoreSpeed(serviceTier: unknown): void {
    if (serviceTier === null || typeof serviceTier === 'string') {
      this.deps.update({ speed: { ...this.deps.state().speed, effectiveTier: isFastTier(serviceTier) ? 'fast' : serviceTier === 'default' ? null : serviceTier } })
    }
  }
  async setMode(mode: Mode, model: string, effort: string | null): Promise<void> {
    try {
      await this.deps.request('thread/settings/update', { collaborationMode: collaborationMode(mode, model, effort) })
      this.deps.update({ mode: { selected: mode, explicit: true, capability: 'supported' } })
    } catch (error) {
      this.deps.update({ mode: { ...this.deps.state().mode, ...(unsupported(error) ? { capability: 'unavailable' } : {}), error: String(error) } })
      throw error
    }
  }
  restoreMode(raw: unknown): void {
    const mode = record(raw).mode
    if ((mode === 'plan' || mode === 'default') && !this.deps.state().mode.explicit) this.deps.update({ mode: { selected: mode, explicit: true, capability: 'supported' } })
  }
  async setName(title: string, pinned: boolean): Promise<void> {
    const previous = this.deps.state().name
    if (!pinned && previous.pinned) return
    const normalized = title.replace(/\s+/g, ' ').trim()
    if (!normalized || Buffer.byteLength(normalized) > 1024) throw new Error('会话名称需非空且不超过 1024 UTF-8 字节。')
    if (previous.title === normalized && previous.nativeTitle === normalized && previous.pinned === pinned && !previous.error) return
    this.deps.update({ name: { ...previous, title: normalized, pinned: previous.pinned || pinned } })
    try {
      await this.deps.request('thread/name/set', { name: normalized })
      const current = this.deps.state().name
      if (current.title === normalized) this.deps.update({ name: { title: normalized, nativeTitle: normalized, pinned: current.pinned } })
    } catch (error) {
      this.deps.update({ name: { ...this.deps.state().name, error: String(error) } })
      throw error
    }
  }
  observeName(raw: unknown): string | undefined {
    const name = text(raw).trim()
    if (!name) return undefined
    const previous = this.deps.state().name
    if (previous.nativeTitle === name) return undefined
    this.deps.update({ name: { ...previous, nativeTitle: name, ...(!previous.pinned ? { title: name } : {}) } })
    return previous.pinned ? undefined : name
  }
  private parseGoal(raw: unknown): NativeGoal {
    const parsed = goalSchema.safeParse(raw)
    if (!parsed.success) throw new Error('Codex 返回的目标状态格式无效。')
    if (this.deps.state().threadId && parsed.data.threadId !== this.deps.state().threadId) throw new Error('Codex 目标所属线程不一致。')
    return parsed.data
  }
  private publishGoal(goal: NativeGoal | null): void {
    const { goal: previous, goalControl } = this.deps.state()
    if (!goal) this.cleared = previous ?? this.cleared
    else this.cleared = null
    if (isDeepStrictEqual(previous, goal) && goalControl.capability === 'supported' && !goalControl.error) return
    this.deps.update({ goal, goalControl: { capability: 'supported', continuation: 'bounded' } })
  }
  /** Notifications have no revision or sequence. Verify conflicting observations
   * against the thread, never by arrival order or by issuing another mutation. */
  observeGoal(raw: unknown): void | Promise<void> {
    if (raw === null) return this.publishGoal(null)
    const next = this.parseGoal(raw), previous = this.deps.state().goal
    if (previous && previous.updatedAt > next.updatedAt || isDeepStrictEqual(previous, next)) return
    if (this.cleared || previous && (previous.updatedAt === next.updatedAt || regresses(previous, next))) {
      this.verification ??= this.getGoal().then(() => {}, () => { /* getGoal recorded the error; keep the last confirmed snapshot. */ })
        .finally(() => { this.verification = undefined })
      return this.verification
    }
    this.publishGoal(next)
  }
  private goalError(error: unknown): void {
    this.deps.update({ goalControl: { ...this.deps.state().goalControl, ...(unsupported(error) ? { capability: 'unavailable' } : {}), error: String(error) } })
  }
  async getGoal(): Promise<NativeGoal | null> {
    const previous = this.deps.state().goal
    try {
      const result = record(await this.deps.request('thread/goal/get', {}))
      const next = result.goal === null ? null : this.parseGoal(result.goal)
      const current = this.deps.state().goal
      if (!isDeepStrictEqual(current, previous) && !isDeepStrictEqual(current, next)) throw new Error('读取期间 Codex 目标已改变，无法确认归属。')
      if (next && (sameNativeGoal(this.cleared, next) || current && (current.updatedAt > next.updatedAt || regresses(current, next)))) {
        throw new Error('Codex 目标时间、用量或终态冲突，请核实目标后重试。')
      }
      this.publishGoal(next)
      return this.deps.state().goal
    } catch (error) {
      if (isDeepStrictEqual(this.deps.state().goal, previous)) this.goalError(error)
      throw error
    }
  }
  private assertIndependent(): void {
    if (this.deps.state().hostGoal || this.deps.canEditGoal?.() === false) throw new Error('目标归属已改变，请使用 DSH 目标栏或 /goal 命令。')
  }
  /** The protocol offers no compare-and-set. Check the snapshot immediately
   * before dispatch and never treat an old or conflicting reply as authority. */
  async writeGoal(current: NativeGoal | null, mutation: GoalMutation, origin: GoalOrigin): Promise<NativeGoal> {
    if (!isDeepStrictEqual(current, this.deps.state().goal)) throw new Error('写入前 Codex 目标已改变。')
    if (mutation.status === 'active' && (!current || current.status === 'complete' || goalLimited(current))) throw new Error('目标已清除、完成或受用量／预算限制，不能恢复。')
    try {
      const result = record(await this.deps.request('thread/goal/set', { origin, ...mutation }))
      const next = this.parseGoal(result.goal)
      const verification = this.verification
      if (verification) await verification
      const { goal: observed, goalControl } = this.deps.state()
      const changed = !isDeepStrictEqual(observed, current)
      if ((verification && goalControl.error) || ((verification || changed) && !isDeepStrictEqual(observed, next))) {
        throw new Error('写入期间 Codex 目标已改变，回执冲突。')
      }
      if ((current && next.updatedAt < current.updatedAt) || (mutation.objective === undefined ? !sameNativeGoal(current, next) : next.objective !== mutation.objective)) {
        throw new Error('Codex 目标回执与请求的目标归属或时间不符。')
      }
      if (current && mutation.objective === undefined && regresses(current, next)) throw new Error('Codex 目标用量或终态回退，无法核实回执。')
      this.publishGoal(next)
      if (mutation.status !== undefined && next.status !== mutation.status) throw new Error('Codex 未确认请求的目标状态。')
      const budget = mutation.tokenBudget === undefined ? current?.tokenBudget : mutation.tokenBudget
      if (budget !== undefined && next.tokenBudget !== budget) throw new Error('Codex 未确认目标预算。')
      if (mutation.status === 'active' && goalLimited(next)) {
        await this.changeGoal('pause', undefined, 'automatic')
        throw new Error('原生目标已达到用量／预算限制。')
      }
      return next
    } catch (error) { this.goalError(error); throw error }
  }
  async clearGoal(current: NativeGoal, origin: GoalOrigin): Promise<void> {
    if (!isDeepStrictEqual(current, this.deps.state().goal)) throw new Error('清除前 Codex 目标已改变。')
    try {
      await this.deps.request('thread/goal/clear', { origin })
      if (await this.getGoal()) throw new Error('Codex 未确认目标已清除。')
    } catch (error) { this.goalError(error); throw error }
  }
  async setGoal(objective: string): Promise<void> {
    const normalized = objective.trim()
    if (!normalized || normalized.length > 4000) throw new Error('目标需非空且不超过 4000 字符。')
    const current = await this.getGoal()
    this.assertIndependent()
    await this.writeGoal(current, { objective: normalized, status: 'paused', ...(current?.tokenBudget != null ? { tokenBudget: current.tokenBudget } : {}) }, 'user')
    this.assertIndependent()
  }
  async changeGoal(action: 'pause' | 'resume' | 'clear' | 'budget', budget?: number | null, origin: GoalOrigin = 'user'): Promise<void> {
    const { goal: expected, hostGoal: binding } = this.deps.state()
    const current = await this.getGoal()
    if (origin === 'user') this.assertIndependent()
    if (origin === 'automatic' && action === 'pause' && (!sameNativeGoal(expected, current) || !isDeepStrictEqual(binding, this.deps.state().hostGoal))) return
    if (!current) throw new Error('当前没有原生目标。')
    if (expected && !sameNativeGoal(expected, current)) throw new Error('Codex 目标归属已改变，请核实目标后重试。')
    if (action === 'pause' && current.status !== 'active') return
    if (action === 'resume' && current.status === 'active') throw new Error('此目标已启用，请等待当前任务结束。')
    if (action === 'resume' && goalLimited(current)) throw new Error('原生目标已达到用量／预算限制；不能自动解除限制。')
    if (action === 'resume' && current.status === 'complete') throw new Error('此目标已完成；请显式设置新目标。')
    if (action === 'budget' && budget !== null && (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 1)) throw new Error('预算需为正整数或 none。')
    if (action === 'clear') return this.clearGoal(current, origin)
    const mutation: GoalMutation = action === 'budget' ? { tokenBudget: budget } : { status: action === 'resume' ? 'active' : 'paused' }
    const result = await this.writeGoal(current, mutation, origin)
    if (origin !== 'user') return
    if (action === 'resume' && this.deps.canEditGoal?.() === false && !this.deps.state().hostGoal) {
      const latest = await this.getGoal()
      if (latest?.status === 'active' && sameNativeGoal(result, latest) && !this.deps.state().hostGoal) await this.writeGoal(latest, { status: 'paused' }, 'automatic')
      throw new Error('DSH 已接管，原生目标恢复已失效。')
    }
    this.assertIndependent()
  }
}
