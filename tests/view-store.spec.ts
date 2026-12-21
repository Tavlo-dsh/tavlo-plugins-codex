import { describe, expect, it, vi } from 'vitest'
import { NativeProgress } from '../src/native-progress.ts'
import { initialNativeState, nativeStateSchema, type NativeState } from '../src/native-state.ts'
import { openViewStore, viewLimits } from '../src/view-store.ts'

const owner = { sessionId: 'session:/a', createdAt: 1, cwd: '/project' }
const state = (): NativeState => ({ ...initialNativeState(), dshSessionId: owner.sessionId, threadId: 'root', turnId: 't2' })
const call = (n: number) => `tavlo_${n.toString(16).padStart(64, '0')}`
const secret = 'PRIVATE-NOT-FOR-DISK'
const progress = (status: string, output = secret) => ({
  threadId: 'root', turnId: 't2', itemId: 'cmd', type: 'commandExecution', status, output, messages: [] as string[], truncated: false,
})
const goal = { threadId: 'root', objective: 'test', status: 'paused', tokenBudget: 500, tokensUsed: 12,
  timeUsedSeconds: 1, createdAt: 10, updatedAt: 20 } as const

type Row = Record<string, unknown>
interface Spec { tables: { views: { valueSchema: { parse(value: unknown): Row } } } }
// Reopen from the serialized medium; table references never survive close().
class Storage {
  disk = new Map<string, string>()
  closes = 0
  writes = 0
  beforeWrite?: () => Promise<void>
  fail?: 'before' | 'after' | 'silent'
  async open(spec: Spec) {
    expect(spec).toEqual({ name: 'tavlo_codex_views', layout: 'single', version: 1, tables: { views: { valueSchema: expect.anything() } } })
    const schema = spec.tables.views.valueSchema
    const rows = new Map([...this.disk].map(([key, json]) => [key, schema.parse(JSON.parse(json))]))
    const write = async (key: string, row: Row) => {
      await this.beforeWrite?.()
      if (this.fail === 'before') throw new Error('offline')
      if (this.fail === 'silent') return
      this.disk.set(key, JSON.stringify(schema.parse(row)))
      this.writes++
      if (this.fail === 'after') throw new Error('lost acknowledgement')
      rows.set(key, schema.parse(JSON.parse(this.disk.get(key)!)))
    }
    const table = {
      get size() { return rows.size }, entries: () => rows.entries(), get: (key: string) => rows.get(key), put: write,
      update: async (key: string, transform: (row: Row) => Row) => {
        const next = transform(rows.get(key)!)
        await write(key, next)
        return next
      },
    }
    return { table: (name: string) => { expect(name).toBe('views'); return table }, close: async () => { this.closes++; rows.clear() } }
  }
}

async function roundTrip(value: NativeState) {
  const storage = new Storage(), store = await openViewStore(storage)
  await store.put(owner, value)
  await store.close()
  const reopened = await openViewStore(storage), saved = reopened.get(owner)!
  await reopened.close()
  expect(nativeStateSchema.parse(saved)).toEqual(saved)
  return { saved, json: [...storage.disk.values()][0]! }
}

describe('the view domain is a bounded display snapshot, not a command log', () => {
  it('whitelists settings, usage, confirmed plan, goals and relationships recursively', async () => {
    const value = state()
    value.usage.consumed.totalTokens = 123
    value.usage.lastTurn = { turnId: 't1', outputTokens: 15, durationMs: 500 }
    Object.assign(value.usage.consumed, { raw: secret })
    value.name = { title: 'title', nativeTitle: 'n', pinned: true, error: secret }
    value.mode = { selected: 'plan', explicit: true, capability: 'supported', error: secret }
    value.speed = { selected: 'fast', effectiveTier: 'priority', capability: 'supported', error: secret }
    value.goal = { ...goal }
    value.hostGoal = { id: 'goal', revision: 2, objective: goal.objective, nativeCreatedAt: 10, hostCreatedAt: 8, round: 1, admittedRevision: 1 }
    value.goalControl.error = secret
    value.plan = { final: true, text: 'confirmed', steps: [{ step: 'test', status: 'pending' }], turnId: 't2', explanation: secret }
    Object.assign(value.plan.steps[0]!, { extra: secret })
    value.agents.child = { threadId: 'child', parentThreadId: 'root', activeTurnId: 'old', status: 'running', interruptRequested: true,
      task: secret, message: secret, path: secret, operation: secret }
    value.agents.grandchild = { threadId: 'grandchild', parentThreadId: 'child', status: 'completed' }
    value.tools[JSON.stringify(['child', 't2', 'cmd'])] = { ...progress('completed'), threadId: 'child', messages: [secret], patch: secret }
    value.tools[call(1)] = { ...progress('completed'), type: 'fileChange', patch: secret }
    value.diff = { turnId: 't2', text: secret, truncated: false }
    value.steering = { id: secret, turnId: 't2', text: secret, status: 'submitting' }
    value.sentInputIds = [secret]
    value.diagnostics = [{ kind: 'error', id: 'auth', severity: 'error', message: secret, details: secret }]
    const { saved, json } = await roundTrip(value)
    expect(json).not.toContain(secret)
    expect(json).not.toMatch(/"(sentInputIds|steering|diagnostics|diff|patch|messages|task|error|activeTurnId|interruptRequested)":/)
    expect(saved).toMatchObject({ threadId: 'root', turnId: 't2', dshSessionId: owner.sessionId, goal, hostGoal: value.hostGoal,
      usage: { consumed: { totalTokens: 123 }, lastTurn: value.usage.lastTurn }, mode: { selected: 'plan', explicit: true },
      speed: { selected: 'fast', effectiveTier: 'priority' }, name: { title: 'title', nativeTitle: 'n', pinned: true },
      plan: { final: true, text: 'confirmed', steps: [{ step: 'test', status: 'pending' }] },
      agents: { child: { status: 'connectionLost', parentThreadId: 'root' }, grandchild: value.agents.grandchild },
      tools: { [call(1)]: { status: 'completed', messages: [], output: '' } }, diagnostics: [], sentInputIds: [] })
    expect(value.agents.child.activeTurnId).toBe('old')
  })

  it('does not turn unfinished progress, compaction or a draft into confirmed results', async () => {
    const value = state()
    value.plan = { final: false, steps: [{ step: secret, status: 'inProgress' }], text: secret }
    value.usage.last = value.usage.consumed
    value.compaction = { status: 'running', itemId: secret }
    const statuses = ['waiting', 'inProgress', 'interruptRequested', 'unknown', 'connectionLost', 'conflict', 'declined', 'interrupted']
    statuses.forEach((status, n) => { value.tools[call(n)] = { ...progress(status), itemId: String(n) } })
    const { saved, json } = await roundTrip(value)
    expect(json).not.toContain(secret)
    expect(saved.plan).toEqual(initialNativeState().plan)
    expect(saved.compaction.status).toBe('idle')
    expect(saved.usage.awaitingRequest).toBe(true)
    expect(saved.usage.last).toBeUndefined()
    expect(statuses.map((_, n) => saved.tools[call(n)]?.status)).toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'conflict', 'declined', 'interrupted'])
  })

  it('restores only explicitly public final root aggregate command output by exact call id', async () => {
    const value = state(), aggregate = { publicAggregate: true as const }
    value.tools[call(1)] = { ...progress('completed', 'first'), ...aggregate, turnId: 't1' }
    value.tools[call(2)] = { ...progress('failed', 'second'), ...aggregate }
    const excluded = [progress('completed'), { ...progress('inProgress'), ...aggregate }, { ...progress('conflict'), ...aggregate },
      { ...progress('completed'), ...aggregate, type: 'mcpToolCall' }, { ...progress('completed'), ...aggregate, messages: ['受限内容未展示。'] },
      { ...progress('completed'), ...aggregate, isSecret: true }, { ...progress('completed'), ...aggregate, moderation: { display: { mode: 'hide' } } }]
    excluded.forEach((row, n) => { value.tools[call(n + 3)] = { ...row, itemId: `excluded${n}` } })
    const { saved, json } = await roundTrip(value)
    expect(json).not.toContain(secret)
    expect(saved.tools[call(1)]).toMatchObject({ turnId: 't1', itemId: 'cmd', output: 'first' })
    expect(saved.tools[call(2)]).toMatchObject({ turnId: 't2', itemId: 'cmd', output: 'second' })
    expect((await roundTrip(saved)).saved.tools).toEqual(saved.tools)
  })

  it('caps command output by UTF-8 bytes, newest first, without broken Unicode', async () => {
    const value = state()
    for (let i = 0; i < 10; i++) {
      const row = { ...progress('completed', '😀'.repeat(3000) + `终${i}`), publicAggregate: true as const, itemId: String(i) }
      value.tools[call(i)] = row
    }
    const { saved } = await roundTrip(value)
    expect(saved.tools[call(0)]?.output).toBe('')
    expect(saved.tools[call(9)]?.output.endsWith('终9')).toBe(true)
    let total = 0
    for (const row of Object.values(saved.tools)) {
      total += Buffer.byteLength(row.output)
      expect(Buffer.byteLength(row.output)).toBeLessThanOrEqual(8192)
      expect(row.output).not.toContain('�')
      expect(row.truncated).toBe(true)
    }
    expect(total).toBeLessThanOrEqual(65536)
    expect(total).toBeGreaterThan(65000)
  })

  it('never persists provisional streams; trusted enrichment is removable on later restriction or conflict', async () => {
    const storage = new Storage(), store = await openViewStore(storage), value = state()
    const live = new NativeProgress(() => value, patch => { Object.assign(value, patch) })
    const params = { threadId: 'root', turnId: 't2' }
    const item = { type: 'commandExecution', id: 'cmd', status: 'completed', exitCode: 0 }
    live.notification({ method: 'item/commandExecution/outputDelta', params: { ...params, itemId: 'cmd', delta: secret } }, call(1))
    live.notification({ method: 'item/completed', params: { ...params, item } }, call(1))
    expect(value.tools[call(1)]?.output).toBe(secret)
    await store.put(owner, value)
    expect([...storage.disk.values()].join()).not.toContain(secret)
    live.notification({ method: 'item/completed', params: { ...params, item: { ...item, aggregatedOutput: 'verified' } } }, call(1), true)
    live.notification({ method: 'item/completed', params: { ...params, item: { ...item, id: 'second', aggregatedOutput: 'other' } } }, call(2))
    await store.put(owner, value)
    expect(store.get(owner)?.tools[call(1)]?.output).toBe('verified')
    live.restrict(call(1))
    live.mark(call(2), 'conflict', secret)
    await store.put(owner, value)
    await store.close()
    expect([...storage.disk.values()].join()).not.toMatch(/verified|other|PRIVATE-NOT-FOR-DISK/)
    const reopened = await openViewStore(storage)
    expect(reopened.get(owner)?.tools[call(2)]).toMatchObject({ status: 'conflict', output: '' })
    await reopened.close()
  })

  it('makes room for escaped JSON by dropping older output before dropping status or settings', async () => {
    const value = state()
    for (let i = 0; i < 8; i++) value.tools[call(i)] = { ...progress('completed', '\u0001'.repeat(8192)), publicAggregate: true, itemId: String(i) }
    const { saved, json } = await roundTrip(value)
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(viewLimits.rowBytes)
    expect(saved.tools[call(0)]).toMatchObject({ status: 'completed', truncated: true, output: '' })
    expect(saved.tools[call(7)]?.output).toBe(value.tools[call(7)]!.output)
  })
})

describe('single view writer', () => {
  it('rejects invalid handles, mismatched record keys and unrecognized persisted fields', async () => {
    const close = vi.fn(async () => {})
    await expect(openViewStore(undefined)).rejects.toThrow()
    await expect(openViewStore({ open: async () => ({ close, table: () => ({}) }) })).rejects.toThrow()
    expect(close).toHaveBeenCalledOnce()
    const storage = new Storage(), store = await openViewStore(storage)
    await store.put(owner, state())
    await store.close()
    const [key, json] = [...storage.disk][0]!
    storage.disk = new Map([['invalid', json]])
    await expect(openViewStore(storage)).rejects.toThrow()
    expect(storage.closes).toBe(2)
    storage.disk = new Map([[key, JSON.stringify({ ...JSON.parse(json), output: secret })]])
    await expect(openViewStore(storage)).rejects.toThrow()
  })

  it('isolates session creation times and rejects thread swaps, bad identities, broken ownership graphs and foreign progress', async () => {
    const storage = new Storage(), store = await openViewStore(storage)
    const next = { ...owner, createdAt: 2 }, moved = { ...owner, cwd: '/elsewhere' }
    await store.put(owner, initialNativeState())
    await store.put(owner, state())
    expect(store.get(next)).toBeUndefined()
    expect(() => store.get(moved)).toThrow()
    expect(() => store.get({ ...owner, createdAt: NaN })).toThrow()
    await expect(store.put(moved, state())).rejects.toThrow()
    await expect(store.put(next, state())).rejects.toThrow()
    const bad: Partial<NativeState>[] = [{ dshSessionId: 'other' }, { threadId: 'new' }, { threadId: '' }, { dshSessionId: undefined },
      { goal: { ...goal, threadId: 'other' } }, { agents: { c: { threadId: 'c', parentThreadId: 'c', status: 'running' } } },
      { agents: { c: { threadId: 'x', parentThreadId: 'root', status: 'completed' } } },
      { tools: { [call(1)]: { ...progress('failed'), threadId: 'other' } } }]
    for (const patch of bad) await expect(store.put(owner, { ...state(), ...patch })).rejects.toThrow()
    await expect(store.put(owner, initialNativeState())).rejects.toThrow()
    expect(storage.writes).toBe(2)
    await store.put(next, { ...state(), threadId: 'new' })
    expect(store.get(owner)?.threadId).toBe('root')
    await store.close()
  })

  it('rejects reassignment of an existing call or descendant, and rejects disk output without its public marker', async () => {
    const storage = new Storage(), store = await openViewStore(storage), value = state()
    value.tools[call(1)] = { ...progress('completed', 'visible'), publicAggregate: true }
    value.agents.c = { threadId: 'c', parentThreadId: 'root', status: 'running' }
    value.agents.d = { threadId: 'd', parentThreadId: 'c', status: 'running' }
    await store.put(owner, value)
    await expect(store.put(owner, { ...value, tools: { [call(1)]: { ...value.tools[call(1)]!, turnId: 't3' } } })).rejects.toThrow()
    value.agents.d.parentThreadId = 'root'
    await expect(store.put(owner, value)).rejects.toThrow()
    await expect(store.put({ ...owner, createdAt: 2 }, { ...state(), threadId: 'd' })).rejects.toThrow()
    await store.close()
    const [key, json] = [...storage.disk][0]!
    const row = JSON.parse(json)
    delete row.tools[0].publicAggregate
    storage.disk.set(key, JSON.stringify(row))
    await expect(openViewStore(storage)).rejects.toThrow()
  })

  it('captures queued snapshots immediately, serializes updates, and drains on idempotent close', async () => {
    const storage = new Storage(), store = await openViewStore(storage), value = state()
    const gate = Promise.withResolvers<void>()
    storage.beforeWrite = () => gate.promise
    const first = store.put(owner, value)
    value.name.title = 'second'
    const second = store.put(owner, value)
    value.name.title = 'third'
    expect(store.get(owner)).toBeUndefined()
    const closing = store.close()
    await expect(store.put(owner, value)).rejects.toThrow()
    expect(storage.closes).toBe(0)
    gate.resolve()
    await Promise.all([first, second, closing, store.close()])
    expect(storage.writes).toBe(2)
    expect(storage.closes).toBe(1)
    const reopened = await openViewStore(storage)
    reopened.get(owner)!.name.title = 'mutated'
    expect(reopened.get(owner)?.name.title).toBe('second')
    await reopened.close()
  })

  it.each(['before', 'after', 'silent'] as const)('fails closed on %s write failure without overwriting ambiguous evidence', async fail => {
    const storage = new Storage(), store = await openViewStore(storage)
    await store.put(owner, state())
    storage.fail = fail
    const results = await Promise.allSettled(['t3', 't4'].map(turnId => store.put(owner, { ...state(), turnId })))
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(() => store.get(owner)).toThrow()
    expect(storage.writes).toBe(fail === 'after' ? 2 : 1)
    await store.close()
    const reopened = await openViewStore(storage)
    expect(reopened.get(owner)?.turnId).toBe(fail === 'after' ? 't3' : 't2')
    await reopened.close()
  })

  it('limits owner count, pending writes, progress rows and escaped snapshot bytes without evicting unrelated views', async () => {
    const storage = new Storage(), store = await openViewStore(storage)
    const queue = Array.from({ length: viewLimits.writes }, () => store.put(owner, state()))
    await expect(store.put(owner, state())).rejects.toThrow()
    await Promise.all(queue)
    expect(storage.writes).toBe(1)
    const value = state()
    value.plan = { text: '\u0001'.repeat(Math.ceil(viewLimits.rowBytes / 6)), final: true, steps: [] }
    await expect(store.put(owner, value)).rejects.toThrow()
    const tools = Object.fromEntries(Array.from({ length: viewLimits.tools + 1 }, (_, i) => [call(i), { ...progress('waiting'), itemId: String(i) }]))
    await expect(store.put(owner, { ...state(), tools })).rejects.toThrow()
    for (let i = 1; i < viewLimits.owners; i++) await store.put({ ...owner, createdAt: i + 1 }, initialNativeState())
    await expect(store.put({ ...owner, createdAt: 0 }, initialNativeState())).rejects.toThrow()
    await store.put(owner, { ...state(), turnId: 't3' })
    expect(store.get(owner)?.turnId).toBe('t3')
    await store.close()
  })
})
