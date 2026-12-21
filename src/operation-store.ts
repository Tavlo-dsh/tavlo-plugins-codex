/**
 * One plugin-owned storage domain, one controlled writer. A claim is a durable
 * replay barrier, not a transaction with Codex or with the DSH session log.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

// No eviction: even an old accepted message can still occur in a request.
export const operationLimits = Object.freeze({
  owners: 256, operations: 512, rowBytes: 256 * 1024, queue: 32, inputs: 128,
  admissions: 64, writes: 256,
})
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const id = z.string().min(1).max(256).refine(s => s.trim() === s && bytes(s) <= 258)
const seq = z.int().nonnegative()
const ownerSchema = z.strictObject({ sessionId: id, createdAt: seq, provider: z.literal('codex') })
const cwdSchema = z.string().min(1).max(4096).refine(s => !!s.trim())
const forkSchema = z.strictObject({ threadId: id, lastTurnId: id, inheritedEventCount: z.int().positive() })
const bindingSchema = z.strictObject({ threadId: id, fork: forkSchema.optional() })
const inputSchema = z.strictObject({ id, seq })
const hex = z.string().regex(/^[a-f0-9]{64}$/)
const keyedKinds = ['goal', 'continuation', 'childSteer', 'planExecute'] as const
const receiptSchema = z.strictObject({
  operationId: z.uuid(), kind: z.enum(['thread/start', 'thread/fork', 'start', 'steer', ...keyedKinds]),
  phase: z.enum(['queued', 'prepared', 'dispatching', 'accepted', 'unknown', 'notSent', 'cancelled']),
  inputs: z.array(inputSchema.extend({ seq: seq.nullable() })).max(operationLimits.inputs),
  threadId: id.optional(), expectedTurnId: id.optional(), turnId: id.optional(), fork: forkSchema.optional(),
  commandId: id.optional(), digest: hex.optional(), retryOf: z.uuid().optional(),
  cancelRequested: z.boolean(), interruptIssued: z.boolean(), journalStatus: z.enum(['none', 'pending', 'done']),
})
type Receipt = z.infer<typeof receiptSchema>
const createsThread = (kind: Receipt['kind']) => kind === 'thread/start' || kind === 'thread/fork'
const startsTurn = (kind: Receipt['kind']) => kind === 'start' || kind === 'continuation'
const retryable = (op: Receipt) => op.phase === 'notSent' || op.phase === 'cancelled'

const rowSchema = z.strictObject({
  version: z.literal(1), owner: ownerSchema, cwd: cwdSchema, rev: z.int().positive(),
  salt: hex, binding: bindingSchema.optional(), operations: z.array(receiptSchema).max(operationLimits.operations),
}).refine(row => {
  if (bytes(row) > operationLimits.rowBytes || row.operations.filter(op => op.phase === 'queued').length > operationLimits.queue) return false
  const seen = new Map<string, Receipt>()
  const reserved = new Set<string>()
  const interrupted = new Set<string>()
  let creation: Receipt | undefined
  for (const op of row.operations) {
    const accepted = op.phase === 'accepted', steer = op.kind === 'steer'
    const prior = op.retryOf && seen.get(op.retryOf)
    if (seen.has(op.operationId) || op.retryOf && (!prior || prior.kind !== op.kind || !retryable(prior))) return false
    if (prior && (prior.digest !== op.digest || !isDeepStrictEqual(prior.fork, op.fork) ||
      op.kind === 'start' && !isDeepStrictEqual(prior.inputs, op.inputs))) return false
    seen.set(op.operationId, op)
    if (createsThread(op.kind)) {
      if (creation && creation.operationId !== op.retryOf) return false
      creation = op
      if (accepted !== !!op.threadId || accepted && (op.threadId !== row.binding?.threadId || !isDeepStrictEqual(op.fork, row.binding?.fork))) return false
    } else if (!row.binding || op.threadId !== row.binding.threadId) return false
    if ((op.kind === 'thread/fork') !== !!op.fork || op.fork && op.fork.threadId === op.threadId) return false
    if ((accepted && (startsTurn(op.kind) || steer)) !== !!op.turnId) return false
    if (steer !== !!op.expectedTurnId || steer && accepted && op.expectedTurnId !== op.turnId) return false
    if ((steer || keyedKinds.some(kind => kind === op.kind)) !== !!op.digest) return false
    if (op.kind === 'start') {
      if (!op.inputs.length || op.inputs.some(input => input.seq === null) || new Set(op.inputs.map(input => input.id)).size !== op.inputs.length) return false
    } else if (steer ? op.inputs.length !== 1 || op.inputs[0]?.seq !== null : op.inputs.length !== 0) return false
    for (const input of op.inputs) {
      if (reserved.has(input.id)) return false
      if (!retryable(op)) reserved.add(input.id)
    }
    if (op.phase === 'queued' && op.kind !== 'start' || op.phase === 'cancelled' && !op.cancelRequested) return false
    if ((op.phase === 'queued' || op.phase === 'prepared') && op.cancelRequested) return false
    if ((accepted && steer) !== (op.journalStatus !== 'none')) return false
    if (op.interruptIssued) {
      if (!op.cancelRequested || !startsTurn(op.kind) || !op.turnId || interrupted.has(op.turnId)) return false
      interrupted.add(op.turnId)
    }
  }
  return creation ? (creation.phase === 'accepted') === !!row.binding : !!row.binding && !row.binding.fork
})
type Row = z.infer<typeof rowSchema>

const spec = {
  name: 'tavlo_codex_operations', version: 1, layout: 'single', tables: { operations: { valueSchema: rowSchema } },
} as const
interface Table {
  readonly size: number
  entries(): IterableIterator<[string, Row]>
  get(key: string): Row | undefined
  put(key: string, row: Row): Promise<void>
  update(key: string, transform: (current: Row) => Row): Promise<Row>
}
interface Domain { table(name: 'operations'): unknown; close(): Promise<void> }
interface Storage { open(declaration: typeof spec): Promise<unknown> }
function methods<T>(value: unknown, ...names: (keyof T & string)[]): value is T {
  return value !== null && (typeof value === 'object' || typeof value === 'function') &&
    names.every(name => typeof Reflect.get(value, name) === 'function')
}
function requireState(condition: unknown, message = 'Codex 操作凭证不匹配，请先核查原操作。'): asserts condition {
  if (!condition) throw new Error(message)
}
const capacity = 'Codex 操作账本已达安全容量，请先核查已有操作。'
const ownerKey = (owner: OperationOwner) => JSON.stringify([owner.sessionId, owner.createdAt, owner.provider])

export type OperationOwner = z.infer<typeof ownerSchema>
export type OperationBinding = z.infer<typeof bindingSchema>
export type Operation = Omit<Receipt, 'digest'> & { clientUserMessageId: string }
export interface OperationSnapshot { rev: number; binding?: OperationBinding; operations: Operation[]; queue: string[] }
export type OperationSpec = { retryOf?: string; commandId?: string } & (
  | { kind: 'thread/start' }
  | { kind: 'thread/fork'; fork: z.infer<typeof forkSchema> }
  | { kind: 'start'; threadId: string; inputs: readonly z.infer<typeof inputSchema>[]; queued?: boolean }
  | { kind: 'steer'; threadId: string; expectedTurnId: string; text: string; createMessageId(): string }
  | { kind: typeof keyedKinds[number]; threadId: string; key: string }
)
export interface OperationAck { threadId: string; turnId?: string; forkedFromId?: string }
export interface ClaimOptions { previousSucceeded?: boolean; signal?: AbortSignal; current?(): boolean }
export interface OperationScope {
  inspect(options?: { requireExisting?: boolean }): OperationSnapshot
  lookup(operationId: string): Operation | undefined
  /** Only for a verified, non-inherited legacy binding; never replaces a row. */
  bindExisting(binding: { threadId: string }): Promise<void>
  admit(spec: OperationSpec): Promise<{ fresh: boolean; operation: Operation }>
  claim(operationId: string, options?: ClaimOptions): Promise<boolean>
  ack(operationId: string, receipt: OperationAck): Promise<void>
  recover(operationId: string, evidence: { threadId: string; turnId: string; clientUserMessageId: string }): Promise<void>
  unknown(operationId: string): Promise<void>
  notSent(operationId: string): Promise<void>
  cancel(operationId: string): Promise<void>
  claimInterrupt(operationId: string, activeTurnId: string): Promise<boolean>
  journal(operationId: string): Promise<void>
}
export interface OperationStore {
  scope(owner: OperationOwner, cwd: string): OperationScope
  close(): Promise<void>
}

/** Pass ctx.get('storageDomain') as unknown. The plugin owns exactly this handle. */
export async function openOperationStore(storage: unknown): Promise<OperationStore> {
  const unavailable = 'Codex 操作存储不可用，不能安全提交。'
  requireState(methods<Storage>(storage, 'open'), unavailable)
  const domain = await storage.open(spec)
  requireState(methods<Pick<Domain, 'close'>>(domain, 'close'), unavailable)
  try {
    requireState(methods<Domain>(domain, 'table', 'close'), unavailable)
    const table = domain.table('operations')
    requireState(methods<Table>(table, 'get', 'put', 'update', 'entries'), unavailable)
    requireState(Number.isSafeInteger(table.size) && table.size >= 0 && table.size <= operationLimits.owners, capacity)
    for (const [key, value] of table.entries()) requireState(ownerKey(rowSchema.parse(value).owner) === key)
    return new Writer(domain, table)
  } catch (error) {
    await domain.close()
    throw error
  }
}

interface PendingClaim { reserved: boolean; cancellation?: Promise<void> }

/** Matches the domain's single write chain. Never run transport or log work here. */
class Writer implements OperationStore {
  private tail: Promise<void> = Promise.resolve()
  private closing?: Promise<void>
  private sealed = false
  private pending = 0
  private admissions = 0
  readonly claiming = new Map<string, PendingClaim>()
  constructor(private readonly domain: Domain, private readonly table: Table) {}
  get live() { return !this.sealed && !this.closing }
  scope(owner: OperationOwner, cwd: string): OperationScope {
    return new Scope(this, ownerSchema.parse(owner), cwdSchema.parse(cwd))
  }
  close(): Promise<void> {
    return this.closing ??= this.tail.then(() => this.domain.close())
  }
  read(owner: OperationOwner, cwd: string): Row | undefined {
    requireState(!this.sealed, 'Codex 操作账本已封存，请先核查持久状态。')
    const current = this.table.get(ownerKey(owner))
    if (current === undefined) return undefined
    const row = rowSchema.parse(current)
    requireState(isDeepStrictEqual(row.owner, owner) && row.cwd === cwd)
    return row
  }
  async edit<T>(owner: OperationOwner, cwd: string, change: (draft: Row) => T, admission = false): Promise<T> {
    requireState(this.live, 'Codex 操作账本已关闭或封存。')
    requireState(this.pending < operationLimits.writes && (!admission || this.admissions < operationLimits.admissions), capacity)
    this.pending++
    if (admission) this.admissions++
    // Register before the first await, including for the absent-row put.
    const run = this.tail.then(async () => {
      const key = ownerKey(owner), previous = this.read(owner, cwd)
      const draft: Row = previous ? structuredClone(previous) : {
        version: 1, owner, cwd, rev: 0, salt: randomBytes(32).toString('hex'), operations: [],
      }
      const result = change(draft)
      if (previous && isDeepStrictEqual(previous, draft)) return result
      requireState(previous || this.table.size < operationLimits.owners, capacity)
      draft.rev++
      // Account for JSON escaping and UTF-8. Leave room for every outstanding
      // turn ID, or for both copies of a newly acknowledged thread + fork cut.
      if (admission) {
        let reserve = 32
        for (const op of draft.operations) {
          if (!retryable(op) && op.phase !== 'accepted') reserve += createsThread(op.kind) ? 1280 : 320
        }
        requireState(draft.operations.length <= operationLimits.operations && bytes(draft) + reserve <= operationLimits.rowBytes, capacity)
      }
      const candidate = rowSchema.parse(draft)
      try {
        if (!previous) await this.table.put(key, candidate)
        else await this.table.update(key, current => {
          // Compare the whole preimage, including owner, revision, operation
          // identity and allowed old phase. This transform must be pure.
          requireState(isDeepStrictEqual(current, previous))
          return rowSchema.parse(candidate)
        })
        requireState(isDeepStrictEqual(this.table.get(key), candidate))
      } catch (error) {
        // Even a generic rejection may follow a successful file replacement.
        this.sealed = true
        throw error
      }
      return result
    })
    this.tail = run.then(() => {}, () => {})
    try { return await run } finally {
      this.pending--
      if (admission) this.admissions--
    }
  }
}

function committed(inputs: readonly z.infer<typeof inputSchema>[]) {
  requireState(inputs.length > 0 && inputs.length <= operationLimits.inputs)
  const unique = new Map<string, number>()
  for (const input of inputs) {
    const { id, seq } = inputSchema.parse(input)
    requireState(!unique.has(id) || unique.get(id) === seq)
    unique.set(id, seq)
  }
  return Array.from(unique, ([id, seq]) => ({ id, seq }))
}

// A random per-owner salt limits cross-row matching. The digest and salt are
// private to storage, not encryption against someone who can read the domain.
function fingerprint(row: Row, spec: Extract<OperationSpec, { text: string } | { key: string }>): string {
  const value = spec.kind === 'steer' ? spec.text : spec.key
  requireState(typeof value === 'string' && !!value.trim())
  return createHmac('sha256', row.salt).update(JSON.stringify([spec.kind, spec.threadId,
    spec.kind === 'steer' ? spec.expectedTurnId : null, value])).digest('hex')
}

function prepare(row: Row, spec: OperationSpec): { fresh: boolean; receipt: Receipt } {
  const kind = spec.kind
  let match: Receipt | undefined
  const fields: Partial<Receipt> = {}
  if (spec.kind === 'thread/start' || spec.kind === 'thread/fork') {
    if (spec.kind === 'thread/fork') fields.fork = forkSchema.parse(spec.fork)
    match = row.operations.findLast(op => createsThread(op.kind))
    requireState(match ? match.kind === kind && isDeepStrictEqual(match.fork, fields.fork) : !row.binding)
  } else {
    requireState(row.binding && spec.threadId === row.binding.threadId)
    fields.threadId = spec.threadId
    if (spec.kind === 'start') {
      const inputs = fields.inputs = committed(spec.inputs)
      const ids = new Set(inputs.map(input => input.id))
      match = row.operations.findLast(op => op.inputs.some(input => ids.has(input.id)))
      requireState(!match || match.kind === kind && isDeepStrictEqual(inputs, match.inputs), 'Codex 输入与已接纳批次重叠，请先核查原操作。')
    } else {
      if (spec.kind === 'steer') fields.expectedTurnId = id.parse(spec.expectedTurnId)
      fields.digest = fingerprint(row, spec)
      match = row.operations.findLast(op => op.kind === kind && op.digest === fields.digest)
    }
  }
  if (match && spec.retryOf === undefined) return { fresh: false, receipt: match }
  if (spec.retryOf !== undefined) {
    requireState(match && match.operationId === spec.retryOf && retryable(match))
    fields.retryOf = spec.retryOf
  }
  const queued = spec.kind === 'start' && spec.queued === true
  requireState(!queued || row.operations.filter(op => op.phase === 'queued').length < operationLimits.queue, capacity)
  if (spec.kind === 'steer') {
    const messageId = id.parse(spec.createMessageId())
    requireState(!row.operations.some(op => op.inputs.some(input => input.id === messageId)))
    fields.inputs = [{ id: messageId, seq: null }]
  }
  if (spec.commandId !== undefined) fields.commandId = id.parse(spec.commandId)
  const receipt: Receipt = {
    operationId: randomUUID(), kind, phase: queued ? 'queued' : 'prepared', inputs: [],
    cancelRequested: false, interruptIssued: false, journalStatus: 'none', ...fields,
  }
  row.operations.push(receipt)
  return { fresh: true, receipt }
}

class Scope implements OperationScope {
  // Never reconstructed from inspect/lookup. Another instance with the same
  // durable identity may observe a receipt, but does not inherit its permit.
  private readonly own = new Set<string>()
  constructor(private readonly writer: Writer, private readonly owner: OperationOwner, private readonly cwd: string) {}

  private summary({ digest: _, ...op }: Receipt): Operation {
    if (op.phase === 'dispatching' && !this.own.has(op.operationId)) op.phase = 'unknown'
    return { ...op, clientUserMessageId: op.operationId }
  }
  inspect(options?: { requireExisting?: boolean }): OperationSnapshot {
    requireState(this.writer.live)
    const row = this.writer.read(this.owner, this.cwd)
    requireState(row || !options?.requireExisting, 'Codex 历史已有归属，但找不到操作账本。')
    const operations = row?.operations.map(op => this.summary(op)) ?? []
    return { rev: row?.rev ?? 0, binding: row?.binding, operations, queue: operations.filter(op => op.phase === 'queued').map(op => op.operationId) }
  }
  lookup(operationId: string) { return this.inspect().operations.find(op => op.operationId === operationId) }
  bindExisting({ threadId }: { threadId: string }): Promise<void> {
    return this.writer.edit(this.owner, this.cwd, row => {
      requireState(row.rev === 0 || row.binding?.threadId === threadId && !row.binding.fork)
      row.binding = { threadId: id.parse(threadId) }
    }, true)
  }
  async admit(input: OperationSpec) {
    // Capture caller-owned references before enqueueing. Text never enters the row.
    const spec = { ...input }
    if (spec.kind === 'start') spec.inputs = committed(spec.inputs)
    if (spec.kind === 'thread/fork') spec.fork = forkSchema.parse(spec.fork)
    const { fresh, receipt } = await this.writer.edit(this.owner, this.cwd, row => prepare(row, spec), true)
    if (fresh) this.own.add(receipt.operationId)
    return { fresh, operation: this.summary(receipt) }
  }
  private change<T>(operationId: string, change: (op: Receipt, row: Row) => T) {
    return this.writer.edit(this.owner, this.cwd, row => {
      const op = row.operations.find(item => item.operationId === operationId)
      requireState(op)
      return change(op, row)
    })
  }
  private claimKey(operationId: string) { return JSON.stringify([ownerKey(this.owner), this.cwd, operationId]) }
  async claim(operationId: string, options: ClaimOptions = {}): Promise<boolean> {
    const key = this.claimKey(operationId)
    if (!this.own.has(operationId) || this.writer.claiming.has(key)) return false
    const slot: PendingClaim = { reserved: false }
    const valid = () => this.writer.live && !slot.cancellation && !options.signal?.aborted
    const current = () => valid() && (!options.current || options.current() && valid())
    this.writer.claiming.set(key, slot)
    try {
      const claimed = await this.change(operationId, (op, row) => {
        if (!current() || op.cancelRequested) return false
        if (op.phase === 'queued') {
          if (!options.previousSucceeded || row.operations.find(item => item.phase === 'queued') !== op) return false
        } else if (op.phase !== 'prepared') return false
        op.phase = 'dispatching'
        slot.reserved = true
        return true
      })
      if (claimed && current()) return true
      // Join the withdrawal rather than overwriting its terminal receipt.
      if (slot.cancellation) await slot.cancellation
      else if (claimed && this.writer.live) await this.notSent(operationId)
      return false
    } finally { this.writer.claiming.delete(key) }
  }
  private async confirm(operationId: string, proof: OperationAck, recovery?: { clientUserMessageId: string }) {
    const { threadId, turnId, forkedFromId } = proof
    const accepted = await this.change(operationId, (op, row) => {
      requireState(op.phase === 'dispatching' || op.phase === 'unknown')
      if (recovery) requireState(recovery.clientUserMessageId === operationId && (startsTurn(op.kind) || op.kind === 'steer'))
      else requireState(this.own.has(operationId))
      const creating = createsThread(op.kind), needsTurn = startsTurn(op.kind) || op.kind === 'steer'
      const threadMatches = creating
        ? !row.binding && id.safeParse(threadId).success && threadId !== op.fork?.threadId && forkedFromId === op.fork?.threadId
        : op.threadId === threadId
      if (!threadMatches || needsTurn && (!id.safeParse(turnId).success || op.expectedTurnId && turnId !== op.expectedTurnId)) {
        op.phase = 'unknown'
        return false
      }
      if (creating) {
        op.threadId = threadId
        row.binding = op.fork ? { threadId, fork: op.fork } : { threadId }
      }
      if (needsTurn) op.turnId = turnId
      op.phase = 'accepted'
      // A queued input can predate a continuation but start a later turn.
      // Only move the confirmed leaf; retry ancestors and FIFO stay ordered.
      if (startsTurn(op.kind) && row.operations.at(-1) !== op) {
        row.operations.splice(row.operations.indexOf(op), 1)
        row.operations.push(op)
      }
      if (op.kind === 'steer') op.journalStatus = 'pending'
      return true
    })
    requireState(accepted, 'Codex 回执与原操作不符，结果未知，请先核查。')
  }
  ack(operationId: string, receipt: OperationAck) { return this.confirm(operationId, receipt) }
  recover(operationId: string, evidence: { threadId: string; turnId: string; clientUserMessageId: string }) {
    return this.confirm(operationId, evidence, { clientUserMessageId: evidence.clientUserMessageId })
  }
  unknown(operationId: string) {
    return this.change(operationId, op => {
      requireState(op.phase === 'dispatching' || op.phase === 'unknown')
      op.phase = 'unknown'
    })
  }
  notSent(operationId: string) {
    return this.change(operationId, op => {
      requireState(this.own.has(operationId) && (op.phase === 'dispatching' || op.phase === 'prepared' || op.phase === 'queued'))
      op.phase = 'notSent'
    })
  }
  cancel(operationId: string) {
    const slot = this.writer.claiming.get(this.claimKey(operationId))
    if (slot?.cancellation) return slot.cancellation
    const cancellation = this.change(operationId, op => {
      op.cancelRequested = true
      // A duplicate claim also has a slot, but never owns the earlier permit.
      if (op.phase === 'prepared' || op.phase === 'queued' || op.phase === 'dispatching' && slot?.reserved) op.phase = 'cancelled'
    })
    if (slot) slot.cancellation = cancellation
    return cancellation
  }
  async claimInterrupt(operationId: string, activeTurnId: string) {
    const claimed = await this.change(operationId, (op, row) => {
      if (!startsTurn(op.kind) || !op.cancelRequested || op.phase !== 'accepted' || op.turnId !== activeTurnId) return false
      if (row.operations.some(item => item.turnId === activeTurnId && item.interruptIssued)) return false
      op.interruptIssued = true
      return true
    })
    return claimed && this.writer.live
  }
  journal(operationId: string) {
    return this.change(operationId, op => {
      requireState(op.phase === 'accepted' && op.kind === 'steer')
      op.journalStatus = 'done'
    })
  }
}
