/** A lossy display snapshot. Never a replay source, dispatch permit or live control handle. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { restricted, TOOL_TYPES } from './events.ts'
import { goalSchema, initialNativeState, nativeStateSchema, usageSchema, type NativeState } from './native-state.ts'

export const viewLimits = Object.freeze({
  owners: 256, writes: 64, rowBytes: 256 * 1024, agents: 256, tools: 128,
  outputBytes: 8 * 1024, totalOutputBytes: 64 * 1024,
})
const capacity = 'Codex 视图存储已达安全容量。'
const unavailable = 'Codex 视图存储不可用。'
function check(condition: unknown, message = 'Codex 视图归属或内容不匹配。'): asserts condition {
  if (!condition) throw new Error(message)
}
const id = z.string().min(1).max(256).refine(s => s.trim() === s && !s.includes('\0') && Buffer.byteLength(s) <= 256)
const ownerSchema = z.strictObject({
  sessionId: id, createdAt: z.int().nonnegative(), cwd: z.string().min(1).max(4096).refine(s => !!s.trim() && !s.includes('\0')),
})
export type ViewOwner = z.infer<typeof ownerSchema>
export interface ViewStore {
  get(owner: ViewOwner): NativeState | undefined
  put(owner: ViewOwner, state: NativeState): Promise<void>
  close(): Promise<void>
}
const ownerKey = (owner: ViewOwner) => JSON.stringify([owner.sessionId, owner.createdAt])
const publicCall = /^tavlo_[a-f0-9]{64}$/
const agentStatus = z.enum(['completed', 'failed', 'errored', 'shutdown', 'notFound', 'interrupted', 'systemError', 'idle', 'notLoaded', 'connectionLost'])
const toolStatus = z.enum(['completed', 'failed', 'interrupted', 'declined', 'conflict', 'unknown'])
const agent = z.strictObject({ threadId: id, parentThreadId: id, status: agentStatus })
const tool = z.strictObject({
  key: z.string().min(1).max(2048), threadId: id, turnId: id, itemId: id, type: z.string().refine(type => TOOL_TYPES.has(type)),
  status: toolStatus, truncated: z.boolean(), publicAggregate: z.literal(true).optional(), output: z.string().max(viewLimits.outputBytes).optional(),
})
const native = nativeStateSchema.shape
const counts = usageSchema.pick({ inputTokens: true, outputTokens: true, totalTokens: true, cacheReadTokens: true, cacheWriteTokens: true, reasoningTokens: true })
const usage = native.usage.pick({ baseline: true, contextWindow: true, awaitingRequest: true }).extend({
  consumed: counts, turnConsumed: counts, nativeTotal: counts.optional(), last: counts.optional(), turnId: id.optional(), model: id.optional(),
  lastTurn: native.usage.shape.lastTurn.unwrap().pick({ outputTokens: true, durationMs: true }).extend({ turnId: id }).optional(),
})
// Enumerate allowed fields even when the live schema currently has nothing else.
// Input projection strips transient data. A persisted row must already be canonical.
const projection = z.strictObject({
  version: z.literal(1), owner: ownerSchema, threadId: id.optional(), turnId: id.optional(), usage,
  compaction: z.enum(['idle', 'completed', 'failed']),
  mode: native.mode.unwrap().pick({ selected: true, explicit: true, capability: true }),
  speed: native.speed.unwrap().pick({ selected: true, capability: true }).extend({ effectiveTier: id.nullable().optional() }),
  name: native.name.unwrap().pick({ pinned: true }).extend({ title: z.string().max(4096).optional(), nativeTitle: z.string().max(4096).optional() }),
  goal: goalSchema.pick({ threadId: true, objective: true, status: true, tokenBudget: true, tokensUsed: true,
    timeUsedSeconds: true, createdAt: true, updatedAt: true }).nullable(),
  hostGoal: native.hostGoal.unwrap().unwrap().pick({ revision: true, nativeCreatedAt: true, hostCreatedAt: true, round: true,
    admittedRevision: true }).extend({ id, objective: z.string().min(1).max(4000) }).nullable(),
  goalControl: native.goalControl.unwrap().pick({ capability: true, continuation: true }),
  plan: z.object({ final: z.literal(true), turnId: id.optional(), text: z.string().max(viewLimits.rowBytes),
    steps: z.array(z.object({ step: z.string().max(viewLimits.rowBytes), status: z.enum(['pending', 'inProgress', 'completed']) })).max(1024),
  }).optional(),
  agents: z.array(agent).max(viewLimits.agents), tools: z.array(tool).max(viewLimits.tools),
}).refine(row => {
  const root = row.threadId
  if (!root) return !row.turnId && !row.goal && !row.hostGoal && !row.plan && !row.agents.length && !row.tools.length &&
    row.compaction === 'idle' && isDeepStrictEqual(row.usage, initialNativeState().usage)
  if (row.goal && row.goal.threadId !== root) return false
  const parents = new Map(row.agents.map(a => [a.threadId, a.parentThreadId]))
  if (parents.size !== row.agents.length || parents.has(root)) return false
  const owned = new Set([root])
  for (const child of parents.keys()) {
    const path = new Set<string>()
    let current = child
    while (!owned.has(current)) {
      const parent = parents.get(current)
      if (!parent || path.has(current) || current === '__proto__') return false
      path.add(current)
      current = parent
    }
    for (const thread of path) owned.add(thread)
  }
  const keys = new Set<string>()
  let total = 0
  for (const item of row.tools) {
    if (keys.has(item.key) || !owned.has(item.threadId)) return false
    keys.add(item.key)
    const mirrored = publicCall.test(item.key) && item.threadId === root
    if (!mirrored && item.key !== JSON.stringify([item.threadId, item.turnId, item.itemId])) return false
    if ((item.output !== undefined) !== (item.publicAggregate === true)) return false
    if (item.output !== undefined) {
      if (!mirrored || item.type !== 'commandExecution' || !['completed', 'failed'].includes(item.status)) return false
      const bytes = Buffer.byteLength(item.output)
      total += bytes
      if (bytes > viewLimits.outputBytes || total > viewLimits.totalOutputBytes) return false
    }
  }
  return true
})
type Row = z.infer<typeof projection>
const rowSchema = z.custom<Row>(value => {
  const parsed = projection.safeParse(value)
  return parsed.success && isDeepStrictEqual(parsed.data, value) && Buffer.byteLength(JSON.stringify(parsed.data)) <= viewLimits.rowBytes
})

function tail(text: string, limit: number): string {
  if (!limit) return ''
  const bytes = Buffer.from(text.slice(-limit))
  let start = Math.max(0, bytes.length - limit)
  while ((bytes[start]! & 0xc0) === 0x80) start++
  return bytes.toString('utf8', start)
}
function progress(state: NativeState) {
  const entries = Object.entries(state.tools)
  check(entries.length <= viewLimits.tools, capacity)
  let remaining = viewLimits.totalOutputBytes
  // Charge newer rows first but retain insertion order for progress and eviction.
  return entries.reverse().map(([key, item]) => {
    const { threadId, turnId, itemId, type } = item
    const status = toolStatus.safeParse(item.status).data ?? 'unknown'
    const visible = item.publicAggregate === true && type === 'commandExecution' && threadId === state.threadId && publicCall.test(key)
      && (status === 'completed' || status === 'failed') && !restricted(item) && !item.messages.some(message => message.includes('受限'))
    const output = visible ? tail(item.output, Math.min(remaining, viewLimits.outputBytes)) : undefined
    if (output !== undefined) remaining -= Buffer.byteLength(output)
    return { key, threadId, turnId, itemId, type, status, output, publicAggregate: visible ? true : undefined,
      truncated: item.truncated || (!!item.output && item.output !== output) }
  }).reverse()
}
function snapshot(owner: ViewOwner, state: NativeState): Row {
  check(state.threadId === undefined ? state.dshSessionId === undefined : state.dshSessionId === owner.sessionId)
  const agents = Object.entries(state.agents)
  check(agents.length <= viewLimits.agents, capacity)
  const compacting = state.compaction.status === 'running' || state.compaction.status === 'requested'
  const parsed = projection.safeParse({
    owner, version: state.version, threadId: state.threadId, turnId: state.turnId,
    usage: compacting ? { ...state.usage, last: undefined, awaitingRequest: true } : state.usage,
    compaction: compacting ? 'idle' : state.compaction.status,
    mode: state.mode, speed: state.speed, name: state.name, goal: state.goal, hostGoal: state.hostGoal, goalControl: state.goalControl,
    plan: state.plan.final ? state.plan : undefined,
    agents: agents.map(([threadId, child]) => {
      check(threadId === child.threadId)
      return { threadId, parentThreadId: child.parentThreadId, status: agentStatus.safeParse(child.status).data ?? 'connectionLost' }
    }),
    tools: progress(state),
  })
  check(parsed.success)
  // JSON escaping can make the bounded UTF-8 tail larger on disk. Sacrifice
  // older excerpts, never the status or a setting, and signal every omission.
  const json = JSON.stringify(parsed.data)
  let excess = Buffer.byteLength(json) - viewLimits.rowBytes
  if (excess > 0) {
    for (const item of parsed.data.tools) {
      if (!item.output) continue
      const before = Buffer.byteLength(JSON.stringify(item))
      delete item.output
      delete item.publicAggregate
      item.truncated = true
      excess -= before - Buffer.byteLength(JSON.stringify(item))
      if (excess <= 0) break
    }
    check(excess <= 0, capacity)
    return JSON.parse(JSON.stringify(parsed.data))
  }
  // Omit optional undefined fields before comparing a live table with its JSON image.
  return JSON.parse(json)
}
function restore({ owner, compaction, agents, tools, ...fields }: Row): NativeState {
  return nativeStateSchema.parse({ ...fields, dshSessionId: fields.threadId ? owner.sessionId : undefined, compaction: { status: compaction },
    agents: Object.fromEntries(agents.map(child => [child.threadId, child])),
    tools: Object.fromEntries(tools.map(({ key, output, ...item }) => [key, { ...item, messages: [], output: output ?? '' }])),
  })
}

const spec = { name: 'tavlo_codex_views', version: 1, layout: 'single', tables: { views: { valueSchema: rowSchema } } } as const
interface Storage { open(declaration: typeof spec): Promise<unknown> }
interface Domain { table(name: 'views'): unknown; close(): Promise<void> }
interface Table {
  readonly size: number
  entries(): IterableIterator<[string, Row]>
  get(key: string): Row | undefined
  put(key: string, value: Row): Promise<void>
  update(key: string, change: (current: Row) => Row): Promise<Row>
}
function methods<T>(value: unknown, ...names: (keyof T & string)[]): value is T {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && names.every(name => typeof Reflect.get(value, name) === 'function')
}
export async function openViewStore(storage: unknown): Promise<ViewStore> {
  check(methods<Storage>(storage, 'open'), unavailable)
  const domain = await storage.open(spec)
  check(methods<Pick<Domain, 'close'>>(domain, 'close'), unavailable)
  try {
    check(methods<Domain>(domain, 'table', 'close'), unavailable)
    const table = domain.table('views')
    check(methods<Table>(table, 'get', 'put', 'update', 'entries'), unavailable)
    return new Writer(domain, table)
  } catch (error) {
    await domain.close()
    throw error
  }
}

function threads(row: Row) { return row.threadId ? [row.threadId, ...row.agents.map(a => a.threadId)] : [] }
function checkContinuity(previous: Row, next: Row): void {
  check(!previous.threadId || previous.threadId === next.threadId)
  const parents = new Map(previous.agents.map(a => [a.threadId, a.parentThreadId]))
  for (const child of next.agents) check(!parents.has(child.threadId) || parents.get(child.threadId) === child.parentThreadId)
  const history = new Map(previous.tools.map(item => [item.key, item]))
  for (const item of next.tools) {
    const prior = history.get(item.key)
    check(!prior || (prior.threadId === item.threadId && prior.turnId === item.turnId && prior.itemId === item.itemId && prior.type === item.type))
  }
}
class Writer implements ViewStore {
  private tail = Promise.resolve()
  private closing?: Promise<void>
  private sealed = false
  private pending = 0
  private readonly owners = new Map<string, string>()
  constructor(private readonly domain: Domain, private readonly table: Table) {
    check(Number.isSafeInteger(table.size) && table.size >= 0 && table.size <= viewLimits.owners, capacity)
    for (const [key, row] of table.entries()) {
      check(rowSchema.safeParse(row).success && key === ownerKey(row.owner))
      for (const thread of threads(row)) {
        check(!this.owners.has(thread))
        this.owners.set(thread, key)
      }
    }
  }
  close(): Promise<void> {
    return this.closing ??= this.tail.then(() => this.domain.close())
  }
  private read(owner: ViewOwner): Row | undefined {
    check(!this.sealed, unavailable)
    const row = this.table.get(ownerKey(owner))
    if (row === undefined) return undefined
    check(rowSchema.safeParse(row).success && isDeepStrictEqual(row.owner, owner))
    return row
  }
  get(owner: ViewOwner): NativeState | undefined {
    check(!this.closing, unavailable)
    const row = this.read(ownerSchema.parse(owner))
    return row && restore(row)
  }
  async put(owner: ViewOwner, state: NativeState): Promise<void> {
    check(!this.closing && !this.sealed, unavailable)
    check(this.pending < viewLimits.writes, capacity)
    // Project synchronously: the queue never holds the caller's live state or raw outputs.
    const next = snapshot(ownerSchema.parse(owner), state)
    this.pending++
    const run = this.tail.then(() => this.write(next))
    this.tail = run.then(() => {}, () => {})
    try { await run } finally { this.pending-- }
  }
  private async write(next: Row): Promise<void> {
    const key = ownerKey(next.owner), previous = this.read(next.owner)
    check(previous || this.table.size < viewLimits.owners, capacity)
    if (isDeepStrictEqual(previous, next)) return
    if (previous) checkContinuity(previous, next)
    for (const thread of threads(next)) check(!this.owners.has(thread) || this.owners.get(thread) === key)
    try {
      if (!previous) await this.table.put(key, next)
      else await this.table.update(key, current => {
        check(isDeepStrictEqual(current, previous))
        return next
      })
      check(isDeepStrictEqual(this.table.get(key), next), unavailable)
    } catch (error) {
      // A backend rejection may occur after replacing the medium. Reopen before retrying.
      this.sealed = true
      throw error
    }
    if (previous) for (const thread of threads(previous)) this.owners.delete(thread)
    for (const thread of threads(next)) this.owners.set(thread, key)
  }
}
