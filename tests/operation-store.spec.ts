import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { openOperationStore, operationLimits, type OperationScope, type OperationStore } from '../src/operation-store.ts'

const owner = { sessionId: 'session:/one', createdAt: 12, provider: 'codex' } as const
const cwd = '/project'
const threadId = 'thread'
const turnId = 'exact-turn'
const start = (id = 'm', seq = 42) => ({ kind: 'start', threadId, inputs: [{ id, seq }] } as const)
const steer = (text: string, createMessageId: () => string, expectedTurnId = turnId) =>
  ({ kind: 'steer', text, createMessageId, threadId, expectedTurnId, commandId: 'cmd' } as const)

type RecordValue = Record<string, unknown>
interface Spec { tables: { operations: { valueSchema: { parse(value: unknown): RecordValue } } } }

// Reopen only from the JSON string. A write can fail after replacing the document
// but before changing the table's live objects (even with a generic I/O error).
class MemoryStorage {
  disk = '[]'
  writes = 0
  puts = 0
  closes = 0
  fail?: 'before' | 'after'
  beforeWrite?: () => Promise<void>
  beforeTransform?: (value: RecordValue) => RecordValue
  async open(spec: Spec) {
    expect(spec).toEqual({ name: 'tavlo_codex_operations', layout: 'single', version: 1, tables: { operations: { valueSchema: expect.anything() } } })
    const schema = spec.tables.operations.valueSchema
    const rows = new Map<string, RecordValue>(JSON.parse(this.disk))
    for (const [key, value] of rows) rows.set(key, schema.parse(value))
    const write = async (key: string, value: RecordValue) => {
      await this.beforeWrite?.()
      if (this.fail === 'before') throw new Error('backend unavailable')
      this.disk = JSON.stringify([...new Map(rows).set(key, value)])
      this.writes++
      if (this.fail === 'after') throw new Error('write acknowledgement lost')
      rows.set(key, value)
    }
    const table = {
      get size() { return rows.size },
      entries: () => rows.entries(), get: (key: string) => rows.get(key),
      put: async (key: string, value: RecordValue) => { this.puts++; await write(key, value) },
      update: async (key: string, transform: (value: RecordValue) => RecordValue) => {
        const current = rows.get(key)
        if (!current) throw new Error('missing-key')
        const next = transform(this.beforeTransform?.(current) ?? current)
        await write(key, next)
        return next
      },
    }
    return {
      table: (name: string) => { expect(name).toBe('operations'); return table },
      close: async () => { rows.clear(); this.closes++ },
    }
  }
}

const scopeFor = (store: OperationStore) => store.scope(owner, cwd)
async function fixture() {
  const service = new MemoryStorage()
  const store = await openOperationStore(service)
  const scope = scopeFor(store)
  await scope.bindExisting({ threadId })
  return { service, store, scope }
}
async function dispatch(scope: OperationScope, id = 'm') {
  const { operation } = await scope.admit(start(id))
  expect(await scope.claim(operation.operationId)).toBe(true)
  return operation.operationId
}

describe('operation domain and session ownership', () => {
  it('requires the public service and a complete handle; releases unusable handles', async () => {
    const close = vi.fn(async () => {})
    await expect(openOperationStore(undefined)).rejects.toThrow()
    await expect(openOperationStore({ open: async () => ({ close, table: () => ({ get() {}, put() {} }) }) })).rejects.toThrow()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('admits the first thread only once across same-owner scopes and binds only after acknowledgement', async () => {
    const service = new MemoryStorage(), store = await openOperationStore(service)
    const a = scopeFor(store), b = scopeFor(store)
    expect(a.inspect()).toMatchObject({ rev: 0, operations: [], queue: [] })
    expect(() => a.inspect({ requireExisting: true })).toThrow()
    await expect(a.admit(start())).rejects.toThrow()
    const [first, second] = await Promise.all([a.admit({ kind: 'thread/start' }), b.admit({ kind: 'thread/start' })])
    expect(first.fresh).toBe(true)
    expect(second).toEqual({ fresh: false, operation: first.operation })
    const id = first.operation.operationId
    expect(service.puts).toBe(1)
    expect(service.writes).toBe(1)
    expect(await b.claim(id)).toBe(false)
    expect(await Promise.all([a.claim(id), a.claim(id)])).toEqual([true, false])
    expect(a.inspect().binding).toBeUndefined()
    await expect(b.bindExisting({ threadId })).rejects.toThrow()
    await a.ack(id, { threadId })
    expect(b.inspect().binding).toEqual({ threadId })
    expect((await b.admit({ kind: 'thread/start' })).fresh).toBe(false)
    await expect(a.bindExisting({ threadId: 'other' })).rejects.toThrow()
    await expect(a.admit({ ...start(), threadId: 'other' })).rejects.toThrow()
    expect(store.scope({ ...owner, createdAt: 13 }, cwd).lookup(id)).toBeUndefined()
    expect(() => store.scope(owner, '/elsewhere').inspect()).toThrow()
    expect(() => store.scope({ ...owner, createdAt: NaN }, cwd)).toThrow()
  })

  it('never uses an unconfirmed branch as a new root; persists the exact checked boundary', async () => {
    const service = new MemoryStorage(), store = await openOperationStore(service)
    const scope = scopeFor(store), fork = { threadId: 'parent', lastTurnId: 'cut', inheritedEventCount: 17 }
    const branch = { kind: 'thread/fork', fork } as const
    const { operation } = await scope.admit(branch)
    expect(await scope.claim(operation.operationId)).toBe(true)
    await expect(scope.ack(operation.operationId, { threadId: fork.threadId, forkedFromId: fork.threadId })).rejects.toThrow()
    await expect(scope.ack(operation.operationId, { threadId, forkedFromId: 'wrong' })).rejects.toThrow()
    expect(scope.lookup(operation.operationId)?.phase).toBe('unknown')
    expect(scope.inspect().binding).toBeUndefined()
    await expect(scope.admit({ kind: 'thread/start' })).rejects.toThrow()
    await expect(scope.admit({ ...branch, fork: { ...fork, lastTurnId: 'other' } })).rejects.toThrow()
    await scope.ack(operation.operationId, { threadId, forkedFromId: fork.threadId })
    await store.close()
    const reopened = scopeFor(await openOperationStore(service))
    expect(reopened.inspect().binding).toEqual({ threadId, fork })
    expect((await reopened.admit(branch)).fresh).toBe(false)
  })

  it('never turns a lost thread-creation receipt into a fresh root or an adopted legacy thread', async () => {
    const service = new MemoryStorage(), store = await openOperationStore(service)
    const scope = scopeFor(store)
    const { operation } = await scope.admit({ kind: 'thread/start' })
    expect(await scope.claim(operation.operationId)).toBe(true)
    await store.close()
    const restored = scopeFor(await openOperationStore(service))
    const duplicate = await restored.admit({ kind: 'thread/start' })
    expect(duplicate).toMatchObject({ fresh: false, operation: { operationId: operation.operationId, phase: 'unknown' } })
    await expect(restored.bindExisting({ threadId })).rejects.toThrow()
    await expect(restored.admit(start())).rejects.toThrow()
    expect(service.writes).toBe(2)
  })

  it('compares revision and the immutable operation at the actual update slot', async () => {
    for (const field of ['rev', 'owner', 'operations']) {
      const { scope, service } = await fixture()
      const { operation } = await scope.admit(start())
      const before = service.disk
      service.beforeTransform = value => ({ ...value, [field]: field === 'rev' ? 99 : field === 'owner' ? { ...owner, createdAt: 0 } : [] })
      await expect(scope.claim(operation.operationId)).rejects.toThrow()
      expect(service.disk).toBe(before)
    }
  })

  it('does not reinterpret an incompatible, corrupted or misplaced row as absent', async () => {
    const { store, service } = await fixture()
    await store.close()
    const [[key, row]] = JSON.parse(service.disk)
    for (const entry of [[key, { ...row, version: 2 }], [key, { ...row, unexpected: true }], ['other-key', row]]) {
      service.disk = JSON.stringify([entry])
      await expect(openOperationStore(service)).rejects.toThrow()
    }
  })
})

describe('one controlled writer; no retry on ambiguous delivery', () => {
  it('preserves ordered committed references, rejects overlaps and never lends storage objects to the caller', async () => {
    const { scope, service } = await fixture()
    const inputs = [{ id: 'one', seq: 2 }, { id: 'one', seq: 2 }, { id: 'two', seq: 5 }]
    const admission = scope.admit({ kind: 'start', threadId, inputs })
    inputs[0]!.id = 'changed'
    const { operation } = await admission
    const pair = [{ id: 'one', seq: 2 }, { id: 'two', seq: 5 }]
    expect(operation.inputs).toEqual(pair)
    expect(operation.clientUserMessageId).toEqual(operation.operationId)
    const read = scope.inspect()
    Object.assign(read.operations[0]!, { phase: 'accepted' })
    Object.assign(operation.inputs[0]!, { id: 'tampered' })
    const duplicate = await scope.admit({ kind: 'start', threadId, inputs: pair })
    expect(duplicate).toMatchObject({ fresh: false, operation: { phase: 'prepared', inputs: pair } })
    for (const bad of [[], [{ id: '', seq: 7 }], [pair[0]!, { id: 'one', seq: 10 }], [pair[1]!], [...pair].reverse(), [...pair, { id: 'x', seq: 6 }]]) {
      await expect(scope.admit({ kind: 'start', threadId, inputs: bad })).rejects.toThrow()
    }
    expect(service.writes).toBe(2)
  })

  it('reserves a steering message ID only once, never stores text or publishes matching material and keeps pending journal evidence', async () => {
    const { service, store, scope } = await fixture()
    const text = 'PRIVATE_输入\nIMAGE_BASE64_SECRET', nextId = vi.fn(() => 'host-message')
    const spec = steer(text, nextId)
    const [a, b] = await Promise.all([scope.admit(spec), scope.admit({ ...spec, commandId: 'again' })])
    expect(b).toEqual({ fresh: false, operation: a.operation })
    expect(nextId).toHaveBeenCalledTimes(1)
    const id = a.operation.operationId
    expect(a.operation.inputs).toEqual([{ id: 'host-message', seq: null }])
    expect(await scope.claim(id)).toBe(true)
    await scope.cancel(id)
    await expect(scope.ack(id, { threadId, turnId: 'other' })).rejects.toThrow()
    expect(scope.lookup(id)?.phase).toBe('unknown')
    await scope.ack(id, { threadId, turnId })
    expect(scope.lookup(id)).toMatchObject({ phase: 'accepted', cancelRequested: true, journalStatus: 'pending' })
    expect(await scope.claimInterrupt(id, turnId)).toBe(false)
    expect(service.disk).not.toContain(text.slice(0, 8))
    expect(JSON.stringify(scope.inspect())).not.toMatch(/digest|salt|secret|PRIVATE/i)
    await store.close()
    const reopened = scopeFor(await openOperationStore(service))
    expect((await reopened.admit({ ...spec, commandId: 'third' })).operation.operationId).toBe(id)
    await reopened.journal(id)
    expect(reopened.lookup(id)?.journalStatus).toBe('done')
    expect((await reopened.admit(spec)).fresh).toBe(false)
    expect(nextId).toHaveBeenCalledTimes(1)
    expect((await reopened.admit(steer(text, () => 'different', 'next-turn'))).fresh).toBe(true)
    await expect(reopened.admit(start('host-message'))).rejects.toThrow()
  })

  it('keeps unknown and unclaimed work on cold reopen, resolves only a matching positive observation', async () => {
    const { scope, store, service } = await fixture()
    const id = await dispatch(scope)
    const queued = (await scope.admit({ ...start('later'), queued: true })).operation.operationId
    const pending = (await scope.admit(start('prepared'))).operation.operationId
    await store.close()
    const restored = scopeFor(await openOperationStore(service))
    expect(restored.lookup(id)?.phase).toBe('unknown')
    expect(restored.inspect().queue).toEqual([queued])
    for (const op of [id, queued, pending]) expect(await restored.claim(op, { previousSucceeded: true })).toBe(false)
    await expect(restored.notSent(id)).rejects.toThrow()
    await expect(restored.ack(id, { threadId, turnId })).rejects.toThrow()
    const positive = { threadId, turnId, clientUserMessageId: id }
    for (const bad of [{ threadId: 'other' }, { turnId: '' }, { clientUserMessageId: 'other' }]) {
      await expect(restored.recover(id, { ...positive, ...bad })).rejects.toThrow()
    }
    expect(restored.lookup(id)?.phase).toBe('unknown')
    expect((await restored.admit(start())).fresh).toBe(false)
    await restored.recover(id, positive)
    expect(restored.lookup(id)).toMatchObject({ phase: 'accepted', turnId })
    await expect(restored.unknown(id)).rejects.toThrow()
    expect((await restored.admit(start())).fresh).toBe(false)
  })

  it('advances FIFO only on a good boundary and allows explicit retry only after proven non-delivery', async () => {
    const { scope } = await fixture()
    const head = (await scope.admit({ ...start('head'), queued: true })).operation.operationId
    const tail = (await scope.admit({ ...start('tail'), queued: true })).operation.operationId
    expect(await scope.claim(head)).toBe(false)
    expect(await scope.claim(tail, { previousSucceeded: true })).toBe(false)
    expect(scope.inspect().queue).toEqual([head, tail])
    await scope.cancel(head)
    expect(scope.lookup(head)?.phase).toBe('cancelled')
    expect(scope.inspect().queue).toEqual([tail])
    expect(await scope.claim(tail, { previousSucceeded: true })).toBe(true)
    await scope.notSent(tail)
    expect(scope.inspect().queue).toEqual([])
    expect((await scope.admit(start('tail'))).fresh).toBe(false)
    const retry = await scope.admit({ ...start('tail'), retryOf: tail })
    expect(retry.fresh).toBe(true)
    expect(retry.operation.operationId).not.toBe(tail)
    expect(await scope.claim(retry.operation.operationId)).toBe(true)
    await scope.unknown(retry.operation.operationId)
    await expect(scope.admit({ ...start('tail'), retryOf: retry.operation.operationId })).rejects.toThrow()
    await expect(scope.notSent(retry.operation.operationId)).rejects.toThrow()
    expect((await scope.admit(start('independent'))).fresh).toBe(true)
  })

  it.each(['ack', 'recover'])('keeps accepted turns in confirmation order across %s, retry and reopen without moving the queue', async method => {
    const { scope, store, service } = await fixture()
    const first = await dispatch(scope, 'first')
    await scope.ack(first, { threadId, turnId: 't1' })
    const spec = { ...start('later'), queued: true }
    const prior = (await scope.admit(spec)).operation.operationId
    await scope.cancel(prior)
    const queued = (await scope.admit({ ...spec, retryOf: prior })).operation.operationId
    const tail = []
    for (const key of ['next', 'last']) tail.push((await scope.admit({ ...start(key), queued: true })).operation.operationId)
    await scope.cancel(first)
    expect(await scope.claimInterrupt(first, 't1')).toBe(true)
    const continuation = (await scope.admit({ kind: 'continuation', threadId, key: `${first}:t1` })).operation.operationId
    expect(await scope.claim(continuation)).toBe(true)
    await scope.ack(continuation, { threadId, turnId: 't2' })
    expect(scope.inspect().queue).toEqual([queued, ...tail])
    expect(await scope.claim(queued, { previousSucceeded: true })).toBe(true)
    if (method === 'ack') await scope.ack(queued, { threadId, turnId: 't3' })
    else {
      await scope.unknown(queued)
      await scope.recover(queued, { threadId, turnId: 't3', clientUserMessageId: queued })
    }
    await store.close()
    const restored = scopeFor(await openOperationStore(service))
    const snapshot = restored.inspect()
    expect(snapshot.operations.filter(op => op.phase === 'accepted').map(op => op.turnId)).toEqual(['t1', 't2', 't3'])
    expect(snapshot.queue).toEqual(tail)
    expect(await restored.admit(spec)).toMatchObject({ fresh: false, operation: { operationId: queued, retryOf: prior } })
    await expect(restored.admit({ ...spec, retryOf: prior })).rejects.toThrow()
  })

  it('distinguishes target and permission boundaries and issues one interruption across joined submissions', async () => {
    const { scope } = await fixture()
    const first = await dispatch(scope, 'first'), joined = await dispatch(scope, 'joined')
    await scope.cancel(first)
    expect(await scope.claimInterrupt(first, turnId)).toBe(false)
    await scope.ack(first, { threadId, turnId })
    await scope.ack(joined, { threadId, turnId })
    await scope.cancel(joined)
    expect(await scope.claimInterrupt(first, 'different')).toBe(false)
    expect(await Promise.all([scope.claimInterrupt(first, turnId), scope.claimInterrupt(joined, turnId)])).toEqual([true, false])
    const key = `${first}:${turnId}`
    for (const kind of ['goal', 'continuation'] as const) {
      const spec = { kind, threadId, key }
      const { operation } = await scope.admit(spec)
      expect(await scope.claim(operation.operationId)).toBe(true)
      await scope.ack(operation.operationId, kind === 'goal' ? { threadId } : { threadId, turnId: 'next' })
      expect((await scope.admit(spec)).fresh).toBe(false)
    }
  })

  it.each(['childSteer', 'planExecute'] as const)('keeps %s private, root-bound and separate from turns and journaling', async kind => {
    const { scope, service, store } = await fixture()
    const key = JSON.stringify(['PRIVATE_child', 'PRIVATE_turn', 'PRIVATE_command'])
    const spec = { kind, threadId, key }
    await expect(scope.admit({ ...spec, threadId: 'PRIVATE_child' })).rejects.toThrow()
    const [first, duplicate] = await Promise.all([scope.admit(spec), scope.admit(spec)])
    const id = first.operation.operationId
    expect(duplicate).toEqual({ fresh: false, operation: first.operation })
    expect(await scope.claim(id)).toBe(true)
    await scope.cancel(id)
    await expect(scope.ack(id, { threadId: 'PRIVATE_child' })).rejects.toThrow()
    expect(scope.lookup(id)?.phase).toBe('unknown')
    await expect(scope.recover(id, { threadId, turnId, clientUserMessageId: id })).rejects.toThrow()
    await scope.ack(id, { threadId })
    expect(scope.lookup(id)).toMatchObject({ kind, threadId, phase: 'accepted', inputs: [], journalStatus: 'none' })
    expect(scope.lookup(id)).not.toHaveProperty('turnId')
    expect(await scope.claimInterrupt(id, turnId)).toBe(false)
    await expect(scope.journal(id)).rejects.toThrow()
    await store.close()
    const restored = scopeFor(await openOperationStore(service))
    expect(await restored.admit(spec)).toMatchObject({ fresh: false, operation: { operationId: id } })
    expect((await restored.admit({ ...spec, key: 'PRIVATE_other' })).fresh).toBe(true)
    expect((await restored.admit({ ...spec, kind: kind === 'childSteer' ? 'planExecute' : 'childSteer' })).fresh).toBe(true)
    expect(service.disk).not.toContain('PRIVATE_')
    expect(JSON.stringify(restored.inspect())).not.toMatch(/PRIVATE_|digest|salt/)
  })
})

describe('write barriers, shutdown and resource bounds', () => {
  it('commits a queued withdrawal before cancel resolves, even while the claim write is stalled', async () => {
    const { service, store, scope } = await fixture()
    const id = (await scope.admit({ ...start(), queued: true })).operation.operationId
    const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    service.beforeWrite = () => { entered.resolve(); return wait.promise }
    const before = service.writes
    const claim = scope.claim(id, { previousSucceeded: true })
    await entered.promise
    const withdrawal = scopeFor(store).cancel(id).then(() => scope.lookup(id))
    wait.resolve()
    const [receipt, permit] = await Promise.all([withdrawal, claim])
    expect(receipt).toMatchObject({ phase: 'cancelled', cancelRequested: true })
    expect(permit).toBe(false)
    await expect(scope.notSent(id)).rejects.toThrow()
    expect(service.writes).toBe(before + 2)
    await store.close()
    const restored = scopeFor(await openOperationStore(service))
    expect(restored.lookup(id)).toEqual(receipt)
    expect(restored.inspect().queue).toEqual([])
  })

  it('does not revoke an already issued permit when cancel races a duplicate claim', async () => {
    const { scope, store } = await fixture()
    const id = (await scope.admit({ ...start(), queued: true })).operation.operationId
    expect(await scope.claim(id, { previousSucceeded: true })).toBe(true)
    const duplicate = scope.claim(id, { previousSucceeded: true })
    await scopeFor(store).cancel(id)
    expect(await duplicate).toBe(false)
    expect(scope.lookup(id)).toMatchObject({ phase: 'dispatching', cancelRequested: true })
    await scope.ack(id, { threadId, turnId })
    await expect(scope.notSent(id)).rejects.toThrow()
    expect(scope.lookup(id)).toMatchObject({ phase: 'accepted', cancelRequested: true })
  })

  it('withholds a permit if the final validity check itself triggers withdrawal', async () => {
    const { scope } = await fixture()
    const id = (await scope.admit(start())).operation.operationId
    let withdrawal: Promise<void> | undefined
    const permit = await scope.claim(id, { current: () => {
      if (scope.lookup(id)?.phase === 'dispatching') withdrawal = scope.cancel(id)
      return true
    } })
    await withdrawal
    expect(permit).toBe(false)
    expect(scope.lookup(id)?.phase).toBe('cancelled')
  })

  it.each(['cancel', 'abort', 'generation', 'close'])('withholds permission if %s wins during a slow claim', async reason => {
    const { service, store, scope } = await fixture()
    const id = (await scope.admit(start())).operation.operationId
    const wait = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    service.beforeWrite = () => { entered.resolve(); return wait.promise }
    const controller = new AbortController()
    let current = true
    const claim = scope.claim(id, { signal: controller.signal, current: () => current })
    await entered.promise
    expect(scope.lookup(id)?.phase).toBe('prepared')
    const cancelling = reason === 'cancel' ? scopeFor(store).cancel(id) : undefined
    if (reason === 'abort') controller.abort()
    if (reason === 'generation') current = false
    if (reason === 'close') void store.close()
    expect(service.closes).toBe(0)
    wait.resolve()
    expect(await claim).toBe(false)
    await cancelling
    await Promise.all([store.close(), store.close()])
    expect(service.closes).toBe(1)
    await expect(scope.admit(start('after-close'))).rejects.toThrow()
  })

  it.each(['before', 'after'] as const)('seals the whole domain on %s-write failure, including queued writes', async fail => {
    const { scope, store, service } = await fixture()
    const id = await dispatch(scope)
    const other = store.scope({ ...owner, createdAt: 17 }, cwd)
    service.fail = fail
    const before = service.writes
    const results = await Promise.allSettled([scope.ack(id, { threadId, turnId }), other.admit({ kind: 'thread/start' })])
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(service.writes).toBe(before + Number(fail === 'after'))
    service.fail = undefined
    await expect(other.bindExisting({ threadId })).rejects.toThrow()
    expect(() => scope.inspect()).toThrow()
    await store.close()
    const restored = scopeFor(await openOperationStore(service))
    expect(restored.lookup(id)?.phase).toBe(fail === 'after' ? 'accepted' : 'unknown')
    expect((await restored.admit(start())).fresh).toBe(false)
  })

  it('limits queued references and concurrent admissions without sacrificing an existing receipt', async () => {
    const { scope } = await fixture()
    const id = await dispatch(scope)
    for (let i = 0; i < operationLimits.queue; i++) await scope.admit({ ...start(`q${i}`), queued: true })
    await expect(scope.admit({ ...start('overflow'), queued: true })).rejects.toThrow()
    const flood = Promise.allSettled(Array.from({ length: operationLimits.admissions + 1 }, (_, i) => scope.admit(start(`p${i}`))))
    await scope.ack(id, { threadId, turnId })
    expect((await flood).filter(r => r.status === 'rejected')).toHaveLength(1)
    expect(scope.lookup(id)?.phase).toBe('accepted')
    expect(scope.inspect().queue).toHaveLength(operationLimits.queue)
  })

  it('bounds owner rows without rejecting existing-owner updates', async () => {
    const { scope, store } = await fixture()
    for (let i = 1; i < operationLimits.owners; i++) {
      await store.scope({ ...owner, sessionId: `session-${i}` }, cwd).bindExisting({ threadId: `thread-${i}` })
    }
    await expect(store.scope({ ...owner, sessionId: 'overflow' }, cwd).bindExisting({ threadId })).rejects.toThrow(/容量/)
    expect((await scope.admit(start())).fresh).toBe(true)
  })

  it('keeps all settled replay barriers at the exact receipt-count boundary', async () => {
    const { scope, store, service } = await fixture()
    const id = await dispatch(scope)
    await scope.ack(id, { threadId, turnId })
    await store.close()
    const [[key, row]] = JSON.parse(service.disk)
    const first = row.operations[0]
    for (let i = 1; i < operationLimits.operations; i++) {
      row.operations.push({ ...first, inputs: [{ id: `m-${i}`, seq: i + 42 }], operationId: randomUUID(), turnId: `t-${i}` })
    }
    row.rev += (operationLimits.operations - 1) * 3
    service.disk = JSON.stringify([[key, row]])
    const restored = scopeFor(await openOperationStore(service))
    await expect(restored.admit(start('overflow'))).rejects.toThrow(/容量/)
    expect((await restored.admit(start())).operation.operationId).toBe(id)
    expect(restored.inspect().operations).toHaveLength(operationLimits.operations)
  })

  it('bounds serialized UTF-8 bytes, reserves room for late receipts and never evicts unknown items', async () => {
    const { scope, service } = await fixture()
    const id = await dispatch(scope)
    await scope.unknown(id)
    let admitted = 0
    for (; admitted < operationLimits.operations; admitted++) {
      const inputs = Array.from({ length: 64 }, (_, seq) => ({ id: `${admitted}:${seq}:${'汉'.repeat(72)}`, seq }))
      try { await scope.admit({ kind: 'start', threadId, inputs }) } catch { break }
    }
    expect(admitted).toBeGreaterThan(0)
    expect(admitted).toBeLessThan(operationLimits.operations - 1)
    expect(scope.lookup(id)?.phase).toBe('unknown')
    await scope.recover(id, { threadId, turnId: 't'.repeat(200), clientUserMessageId: id })
    expect(Buffer.byteLength(JSON.stringify(JSON.parse(service.disk)[0][1]))).toBeLessThanOrEqual(operationLimits.rowBytes)
    expect((await scope.admit(start())).fresh).toBe(false)
  })
})
