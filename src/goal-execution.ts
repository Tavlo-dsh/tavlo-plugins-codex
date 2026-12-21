import { goalSchema, type NativeGoal } from './native-state.ts'
import { sameNativeGoal } from './native-controls.ts'

/** A goal/set acknowledgement contains no turn ID. Only a scoped update
 * paired with an actual start proves which native turn may be interrupted. */
export class GoalExecution {
  private started?: string
  private linked?: string
  private ambiguous = false
  private wake?: () => void
  private terminal?: string
  private completedBy?: string
  acknowledged = false
  interrupted = false
  stopping = false
  constructor(readonly original: NativeGoal) {}

  get turn(): string | undefined {
    return !this.ambiguous && this.started === this.linked ? this.started : undefined
  }
  get finished(): boolean { return !!this.turn && !!this.terminal }
  get completed(): boolean { return this.finished && this.terminal === 'completed' && this.completedBy === this.turn }
  get possibleStart(): boolean { return !!this.started || this.ambiguous }

  start(id: string): void {
    if (this.turn || this.stopping) return
    if (this.started && this.started !== id) this.ambiguous = true
    this.started = id
    if (this.turn) this.wake?.()
  }
  observe(id: string, raw: unknown): void {
    const parsed = goalSchema.safeParse(raw)
    if (!parsed.success || !sameNativeGoal(this.original, parsed.data) || parsed.data.updatedAt < this.original.updatedAt) return
    if (parsed.data.status === 'complete') this.completedBy = id
    if (this.turn || this.stopping || parsed.data.status !== 'active' || parsed.data.tokenBudget !== this.original.tokenBudget) return
    if (this.linked && this.linked !== id) this.ambiguous = true
    this.linked = id
    if (this.turn) this.wake?.()
  }
  end(id: string, status: string): boolean {
    if (this.started !== id) return false
    this.terminal ??= status
    return true
  }
  wait(ms: number, signal: AbortSignal): Promise<void> {
    if (this.turn || signal.aborted) return Promise.resolve()
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        this.wake = undefined
        resolve()
      }
      const timer = setTimeout(finish, ms)
      signal.addEventListener('abort', finish, { once: true })
      this.wake = finish
    })
  }
}
