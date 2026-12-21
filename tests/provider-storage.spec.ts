import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId, type FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { CommandId, type CommandDefinition } from '@deepseek-ai/dsh-commands'
import { createUserMessage, fileHandleText, LlmAdapter, LlmRuntime, type ContentBlock, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, SessionId, SessionLogOffset, SessionSeq, type SessionEvent, type SessionEventInput, type SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { RpcError, type AppServer, type ServerHandlers } from '../src/app-server.ts'
import { MIRROR_TOOL_NAME } from '../src/constants.ts'
import TavloCodex, { type Config } from '../src/index.ts'
import { ModelCatalog } from '../src/models.ts'
import { initialNativeState, STATE_RECORD } from '../src/native-state.ts'

const owner = { sessionId: SessionId('provider-storage-owner'), cwd: '/provider-storage-fixture', createdAt: 1234 }
const nativeThread = 'synthetic-thread'
const operationsDomain = 'tavlo_codex_operations', viewsDomain = 'tavlo_codex_views'
const contexts = new Set<Context>()
const hostToolName = 'fixture_host_tool_not_for_codex'
const syntheticHostPath = 'C:\fixture-not-a-real-attachment\example.txt'
const syntheticProcessPath = '/provider-storage-fixture/attachments/example.txt'
const file = { type: 'file', attachment: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'example.txt', bytes: 12 } } as const
const body = { type: 'text', text: 'synthetic fixture body' } as const
const turn = (status: 'inProgress' | 'completed') => ({ id: 'synthetic-turn', status, items: [], itemsView: 'full', error: null })
const ready = (id: unknown) => ({ cwd: owner.cwd, runtimeWorkspaceRoots: [owner.cwd],
  thread: { id, cwd: owner.cwd, status: { type: 'idle' }, attachedToThreadId: null, parentThreadId: null,
    forkedFromId: null, environments: [], turns: [], ephemeral: false, canAcceptDirectInput: true },
})

type Row = Record<string, unknown>
type Declaration = { name: string; version: number; layout: string; tables: Record<string, { valueSchema: { parse(value: unknown): Row } }> }
class MemoryDomains {
  constructor(private readonly unavailableDomain?: string, private readonly refuseWrite?: (name: string, row: Row) => boolean) {}
  private readonly bytes = new Map<string, string>()
  private readonly active = new Set<string>()
  readonly closed = vi.fn<(name: string) => void>()
  readonly failed = vi.fn<(name: string) => void>()
  readonly writes = vi.fn<(domain: string, key: string) => void>()
  readonly open = vi.fn(async (declaration: Declaration) => {
    const { name, tables } = declaration
    if (name === this.unavailableDomain) throw new Error('Synthetic storage unavailable')
    const tableName = { [operationsDomain]: 'operations', [viewsDomain]: 'views' }[name]
    if (tableName === undefined || this.active.has(name) || declaration.version !== 1 || declaration.layout !== 'single'
      || Object.keys(tables).length !== 1 || !tables[tableName]) throw new Error('Unexpected test storage declaration or duplicate open')
    const schema = tables[tableName]!.valueSchema
    const rows = new Map<string, Row>(this.entries(name).map(([key, row]) => [key, schema.parse(row)]))
    this.active.add(name)
    const put = async (key: string, value: Row) => {
      if (!this.active.has(name)) throw new Error('Write after storage close')
      if (this.refuseWrite?.(name, value)) { this.failed(name); throw new Error('Synthetic storage write rejected') }
      const next = schema.parse(value)
      rows.set(key, structuredClone(next))
      this.bytes.set(name, JSON.stringify([...rows]))
      this.writes(name, key)
    }
    return {
      table: (requested: string) => {
        if (requested !== tableName) throw new Error(`Unexpected test table ${requested}`)
        return {
          get size() { return rows.size }, entries: () => rows.entries(), get: (key: string) => rows.get(key), put,
          update: async (key: string, transform: (current: Row) => Row) => {
            const prior = rows.get(key)
            if (!prior) throw new Error('Update without an existing row')
            const next = transform(structuredClone(prior))
            await put(key, next)
            return next
          },
        }
      },
      close: async () => { this.active.delete(name); rows.clear(); this.closed(name) },
    }
  })
  entries(name: string): [string, Row][] { return JSON.parse(this.bytes.get(name) ?? '[]') }
}

interface NativeCall { method: string; params: Record<string, unknown>; operationsAtSend: [string, Row][]; flushesAtSend: number; peer: NativePeer }
interface NativePeer { calls: NativeCall[]; flushed(): number; storage?: MemoryDomains; rejectFast: boolean; close(): void }
vi.mock('../src/app-server.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/app-server.ts')>(),
  AppServerClient: class implements AppServer {
    constructor(private readonly peer: NativePeer, private readonly handlers: ServerHandlers) {}
    async request(method: string, params: Record<string, unknown>) {
      const { peer } = this
      peer.calls.push({ method, params: structuredClone(params), operationsAtSend: peer.storage?.entries(operationsDomain) ?? [],
        flushesAtSend: peer.flushed(), peer })
      switch (method) {
        case 'initialize': return { userAgent: 'fixture' }
        case 'model/list': return { data: [], nextCursor: null }
        case 'account/read': case 'windowsSandbox/readiness': return {}
        case 'thread/settings/update':
          if (peer.rejectFast && params.serviceTier === 'fast') throw new RpcError(-32601, 'Synthetic Fast rejection')
          return {}
        case 'thread/start': return ready(nativeThread)
        case 'thread/resume': return ready(params.threadId)
        case 'thread/goal/get': return { goal: null }
        case 'thread/list': return { data: [], nextCursor: null }
        case 'turn/start': {
          setImmediate(() => this.handlers.notification({ method: 'turn/completed', params: { threadId: params.threadId, turn: turn('completed') } }))
          return { turn: turn('inProgress') }
        }
        default: throw new Error(`Unexpected synthetic Codex request: ${method}`)
      }
    }
    notify() {}
    respond() { throw new Error('Unexpected synthetic Codex response') }
    reject() { throw new Error('Unexpected synthetic Codex rejection') }
    async close() { this.peer.close() }
  },
}))
vi.mock('../src/executable.ts', () => ({
  locateCodexHere: () => ({ path: '/not-a-real-codex-executable', kind: 'native', source: 'config' }),
}))
// The stream carrier has its own tests. Isolate it without replacing the legacy
// fold, either storage writer, the registry, the command handler, or CodexSession.
vi.mock('../src/view-stream.ts', () => ({
  ViewStream: class {
    register() {}
    publish() {}
    close() {}
    async *watch() { throw new Error('Stream carrier is outside this fixture') }
  },
  viewBinding: (service: object) => ({ service, serviceKey: 'tavloCodex', namespace: 'tavloCodex' }),
}))

class TestSessionData extends SessionDataService {
  protected async createData(): Promise<never> { throw new Error('Use only in-memory session fixtures') }
  async open(): Promise<never> { throw new Error('No real stored sessions') }
}
class OtherAdapter extends LlmAdapter {
  override providerInfo(provider: string) { return { id: provider, name: 'Other fixture' } }
  override async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
  override async *stream() { yield { type: 'text-delta', index: 0, text: 'other provider result' } as const }
}

function legacySeed(threadId?: string): SessionEvent[] {
  const state = initialNativeState()
  state.usage.consumed.totalTokens = 987
  state.speed = { selected: 'standard', capability: 'supported', effectiveTier: null }
  if (threadId) Object.assign(state, { threadId, dshSessionId: owner.sessionId })
  // The host's typed append surface does not expose legacy plugin records.
  return JSON.parse(JSON.stringify([{ type: STATE_RECORD, seq: SessionSeq(0), time: owner.createdAt, ignorable: true, data: state }]))
}

afterEach(async () => {
  try { for (const ctx of contexts) await ctx.fiber.dispose() }
  finally { contexts.clear(); vi.restoreAllMocks() }
})

async function mount(storage?: MemoryDomains, seed: readonly SessionEvent[] = [], options: {
  provider?: string; canFlush?: boolean; rejectFast?: boolean; content?: ContentBlock[]
} = {}) {
  // Only simulated subprocesses exist. No model-cache files are read or written.
  vi.spyOn(ModelCatalog.prototype, 'restore').mockResolvedValue(undefined)
  const ctx = new Context()
  contexts.add(ctx)
  await ctx.plugin(TestSessionData)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['other'], new OtherAdapter())
  const header: SessionHeader = buildSessionHeader(owner.sessionId, owner)
  const session = Session.fromData(new ArraySessionData(checkSessionLog(owner.sessionId, header, seed, SessionLogOffset(0), 'snapshot'), ctx.sessionData),
    { mode: seed.length ? 'restore' : 'create' })
  const flush = vi.fn(async (candidate: Session): Promise<boolean> => candidate === session && options.canFlush !== false)
  const calls: NativeCall[] = []
  const selection = { provider: options.provider ?? 'codex', model: 'default' }
  const agent = { id: session.id, session, status: 'idle', model: { current: () => selection } } as unknown as Agent
  let command: CommandDefinition | undefined
  const include = vi.fn<(source: { get(name: string, scope?: object): unknown; getAll(scope?: object): readonly unknown[] }) => void>()
  let openTurnStartSeq: SessionSeq | null = null
  ctx.provide('agents', { get: (id: string) => id === session.id ? agent : undefined, turnBoundaryOf: () => ({ openTurnStartSeq }) })
  ctx.provide('commands', { register: (definition: CommandDefinition) => { command = definition; return () => { command = undefined } } })
  ctx.provide('tools', { include })
  ctx.provide('sessions', { flush, get: (id: string) => id === session.id ? session : undefined })
  const fileHostPath = vi.fn((ref: FileAttachmentRef) => ref.attachmentId === file.attachment.attachmentId ? syntheticHostPath : undefined)
  const readAttachment = vi.fn(() => { throw new Error('Fixture must never read attachment bytes') })
  ctx.provide('attachments', { fileHostPath, readImage: readAttachment, readFile: readAttachment })
  ctx.provide('fs', { processPathFromHostPath: (path: string) => path === syntheticHostPath ? syntheticProcessPath : undefined })
  const fileRequestText = vi.spyOn(ctx.llm, 'fileRequestText')
  if (storage) ctx.provide('storageDomain', storage)
  const spawn = (): NativePeer => ({ calls, storage, flushed: () => flush.mock.calls.length, rejectFast: options.rejectFast === true, close: vi.fn() })
  ctx.provide('subprocess', { spawn })
  const config: Config = { executable: '', clientName: 'fixture', inheritCredentials: false, env: {}, requestTimeoutMs: 500,
    cancelGraceMs: 100, disposeGraceMs: 100, auxiliary: { enabled: false, routes: [], discovery: false } }
  await ctx.plugin(TavloCodex, config)
  expect(ctx.get('tavloCodex')).toBeDefined()
  let commands = 0
  const invoke = (rawInput: string) => command!.handler({ agent, rawInput, commandId: CommandId(`fixture-${++commands}`), signal: new AbortController().signal, attachments: [] })
  const append = (input: SessionEventInput) => {
    const [event] = session.append([input])
    if (!event) throw new Error('Fixture append returned no event')
    if (event.type === 'turn/start') openTurnStartSeq = event.seq
    if (event.type === 'turn/end') openTurnStartSeq = null
    ctx.emit('session/event', session, event)
    return event
  }
  const input = createUserMessage({ source: { kind: 'user' }, content: options.content ?? [body] })
  const generate = async (route = selection.provider) => {
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({ provider: route, model: 'default', sessionId: session.id, messages: [input],
      tools: [{ name: hostToolName, description: 'Host-only test tool', parameters: { type: 'object' } }],
      signal: AbortSignal.timeout(1500) })) chunks.push(chunk)
    return chunks
  }
  const start = () => { append(['turn/start', { turn: 1 }]); append(['user/message', input, { surfaceOp: 'append' }]); append(['step/start', { turn: 1, step: 1 }]) }
  const dispose = async () => { await ctx.fiber.dispose(); contexts.delete(ctx) }
  return { agent, calls, dispose, fileHostPath, fileRequestText, flush, generate, include, invoke, readAttachment, session, start,
    finish: () => append(['turn/end', { turn: 1, reason: { kind: 'completed' } }]) }
}

describe('the TavloCodex entry mounted in an isolated Cordis context', () => {
  it('reads an old native-state record without migrating it or launching a conversation', async () => {
    const storage = new MemoryDomains(), f = await mount(storage, legacySeed())
    expect(await f.invoke('usage')).toMatchObject({ kind: 'success', text: expect.stringContaining('987 tokens') })
    expect(await f.invoke('fast status')).toMatchObject({ kind: 'success', text: expect.stringContaining('会话关闭') })
    expect(storage.writes).not.toHaveBeenCalled()
    expect(f.calls.filter(call => call.method.startsWith('thread/'))).toEqual([])
  })

  it('uses a proven old binding to resume the original native thread without appending another legacy record', async () => {
    const storage = new MemoryDomains(), seed = legacySeed(nativeThread), f = await mount(storage, seed)
    expect(await f.invoke('fast status')).toMatchObject({ kind: 'success', text: expect.stringContaining('会话关闭') })
    expect(storage.writes).not.toHaveBeenCalled()
    expect(await f.invoke('fast on')).toMatchObject({ kind: 'success' })
    const resume = f.calls.find(call => call.method === 'thread/resume')
    expect(resume?.params).toMatchObject({ threadId: nativeThread, cwd: owner.cwd, excludeTurns: true })
    expect(resume?.operationsAtSend[0]?.[1]).toMatchObject({ binding: { threadId: nativeThread }, operations: [] })
    expect(f.calls.some(call => call.method === 'thread/start')).toBe(false)
    expect((await f.session.readEvents()).filter(event => event.type.startsWith('plugin:tavlo-codex/'))).toEqual(seed)
  })

  it('opens both host domains, flushes the exact session and durably claims a new turn before dispatch', async () => {
    const storage = new MemoryDomains(), f = await mount(storage, legacySeed())
    f.start()
    const result = (await f.generate()).at(-1)
    expect(result, JSON.stringify(result)).toMatchObject({ type: 'finish', reason: { kind: 'stop' },
      replayState: { response: { operationLedgerVersion: 1, codexTurnCompleted: true } } })
    const request = f.calls.find(call => call.method === 'turn/start')
    expect(request).toBeDefined()
    expect(f.flush).toHaveBeenCalledWith(f.session)
    expect(request?.flushesAtSend).toBeGreaterThan(0)
    expect(request?.operationsAtSend).toEqual([[JSON.stringify([owner.sessionId, owner.createdAt, 'codex']), expect.objectContaining({
      owner: { sessionId: owner.sessionId, createdAt: owner.createdAt, provider: 'codex' }, cwd: owner.cwd,
      operations: [expect.objectContaining({ kind: 'thread/start', phase: 'accepted' }), expect.objectContaining({
        kind: 'start', phase: 'dispatching', operationId: request?.params.clientUserMessageId,
      })],
    })]])
    expect(request?.params).not.toHaveProperty('tools')
    expect(request?.params).not.toHaveProperty('dynamicTools')
    expect(f.calls.find(call => call.method === 'thread/start')?.params).not.toHaveProperty('dynamicTools')
    expect(JSON.stringify(f.calls.map(call => call.params))).not.toContain(hostToolName)
    expect(storage.open.mock.calls.map(([spec]) => spec.name).sort()).toEqual([operationsDomain, viewsDomain])
    expect(storage.entries(operationsDomain)[0]?.[1]).toMatchObject({ binding: { threadId: nativeThread }, operations: [
      { kind: 'thread/start', phase: 'accepted' }, { kind: 'start', phase: 'accepted', turnId: 'synthetic-turn' },
    ] })
    expect(JSON.stringify(storage.entries(operationsDomain))).not.toContain('synthetic fixture body')
    f.finish()
    expect(await f.invoke('fast on')).toMatchObject({ kind: 'success' })
    expect(await f.invoke('fast status')).toMatchObject({ text: expect.stringContaining('会话开启') })
    expect((await f.session.readEvents()).filter(event => event.type.startsWith('plugin:tavlo-codex/'))).toEqual(legacySeed())
    const seed = JSON.parse(JSON.stringify(await f.session.readEvents())) as SessionEvent[]
    expect(request?.peer.close).not.toHaveBeenCalled()
    await f.dispose()
    expect(storage.closed.mock.calls.map(([name]) => name).sort()).toEqual([operationsDomain, viewsDomain])
    expect(request?.peer.close).toHaveBeenCalled()
    expect(storage.entries(viewsDomain)[0]?.[1]).toMatchObject({ owner, threadId: nativeThread, speed: { selected: 'fast' } })

    const reopened = await mount(storage, seed)
    expect(reopened.session).not.toBe(f.session)
    expect(reopened.session.header).toMatchObject({ id: owner.sessionId, createdAt: owner.createdAt, cwd: owner.cwd })
    const priorWrites = storage.writes.mock.calls.length
    expect(await reopened.invoke('fast status')).toMatchObject({ text: expect.stringContaining('会话开启') })
    const receipt = await reopened.invoke('operations')
    expect(receipt).toMatchObject({ kind: 'success', text: expect.stringContaining(`${request?.params.clientUserMessageId} · start · accepted`) })
    expect(storage.writes).toHaveBeenCalledTimes(priorWrites)
    expect(reopened.calls.filter(call => call.method.startsWith('thread/'))).toEqual([])
    expect(await reopened.invoke('fast off')).toMatchObject({ kind: 'success' })
    expect(reopened.calls.find(call => call.method === 'thread/resume')?.params).toMatchObject({ threadId: nativeThread, excludeTurns: true })
    expect(reopened.calls.some(call => call.method === 'thread/start' || call.method === 'turn/start')).toBe(false)
  })

  it('does not submit the user turn when the host flush cannot confirm the input', async () => {
    const storage = new MemoryDomains(), f = await mount(storage, [], { canFlush: false })
    f.start()
    const result = (await f.generate()).at(-1)
    expect(result).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(f.flush).toHaveBeenCalledWith(f.session)
    expect(f.calls.some(call => call.method === 'turn/start')).toBe(false)
    expect(storage.entries(operationsDomain)[0]?.[1].operations).toEqual([expect.objectContaining({ kind: 'thread/start', phase: 'accepted' })])
  })

  it('accepts a committed body with the exact host-projected file handle without reading attachment bytes', async () => {
    const storage = new MemoryDomains(), f = await mount(storage, [], { content: [body, file] })
    f.start()
    const result = (await f.generate()).at(-1)
    expect(result, JSON.stringify(result)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(f.fileHostPath).toHaveBeenCalledWith(file.attachment)
    expect(f.fileRequestText).toHaveBeenCalledWith(file.attachment)
    const request = f.calls.find(call => call.method === 'turn/start')
    expect(request?.params.input).toEqual([
      { type: 'text', text: body.text, text_elements: [] },
      { type: 'text', text: fileHandleText(file.attachment, syntheticProcessPath), text_elements: [] },
    ])
    expect(f.readAttachment).not.toHaveBeenCalled()
  })

  it('does not treat a host-projected file handle alone as usable turn input', async () => {
    const storage = new MemoryDomains(), f = await mount(storage, [], { content: [file] })
    f.start()
    expect((await f.generate()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(f.fileHostPath).toHaveBeenCalledWith(file.attachment)
    expect(f.calls.some(call => call.method === 'turn/start')).toBe(false)
    expect(f.readAttachment).not.toHaveBeenCalled()
    expect(storage.entries(operationsDomain).map(([, row]) => row.operations).flat()).not.toContainEqual(expect.objectContaining({ kind: 'start' }))
  })

  it.each(['missing service', operationsDomain, viewsDomain])('blocks native dispatch on unavailable %s but leaves reads and other providers usable', async unavailable => {
    const storage = unavailable === 'missing service' ? undefined : new MemoryDomains(unavailable)
    const f = await mount(storage, legacySeed())
    expect(await f.invoke('usage')).toMatchObject({ kind: 'success', text: expect.stringContaining('987 tokens') })
    expect(await f.invoke('fast on')).toMatchObject({ kind: 'error', text: expect.stringMatching(/存储|账本/) })
    f.start()
    expect((await f.generate()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(f.calls.filter(call => /^(thread|turn)\//.test(call.method))).toEqual([])
    expect(f.flush).not.toHaveBeenCalled()
    expect(await f.generate('other')).toEqual(expect.arrayContaining([{ type: 'text-delta', index: 0, text: 'other provider result' }]))
  })

  it('prevents a user turn when the operation domain rejects the dispatch record', async () => {
    const storage = new MemoryDomains(undefined, (name, row) => name === operationsDomain && Array.isArray(row.operations) &&
      row.operations.some(op => op.kind === 'start' && op.phase === 'dispatching'))
    const f = await mount(storage)
    f.start()
    expect((await f.generate()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(storage.failed).toHaveBeenCalledWith(operationsDomain)
    expect(f.flush).toHaveBeenCalledWith(f.session)
    expect(f.calls.some(call => call.method === 'turn/start')).toBe(false)
    expect(storage.entries(operationsDomain)[0]?.[1]).toMatchObject({ binding: { threadId: nativeThread }, operations: [
      expect.objectContaining({ kind: 'thread/start', phase: 'accepted' }), expect.objectContaining({ kind: 'start', phase: 'prepared' }),
    ] })
  })

  it('reports a native Fast rejection instead of changing the selection or claiming success', async () => {
    const storage = new MemoryDomains(), f = await mount(storage, legacySeed(nativeThread), { rejectFast: true })
    expect(await f.invoke('fast on')).toMatchObject({ kind: 'error', text: expect.stringContaining('Synthetic Fast rejection') })
    expect(f.calls.filter(call => call.method === 'thread/settings/update').map(call => call.params)).toEqual([
      expect.objectContaining({ threadId: nativeThread, serviceTier: 'fast' }),
    ])
    expect(await f.invoke('fast status')).toMatchObject({ kind: 'success', text: expect.stringContaining('会话关闭') })
    await f.dispose()
    expect(storage.entries(viewsDomain)[0]?.[1]).toMatchObject({ speed: { selected: 'standard' } })
  })

  it('does not write for a different route and only exposes the mirror tool to the exact Codex agent', async () => {
    const storage = new MemoryDomains(), other = await mount(storage, [], { provider: 'other' })
    const otherTools = other.include.mock.calls[0]?.[0]
    expect(otherTools?.get(MIRROR_TOOL_NAME, other.agent)).toBeUndefined()
    expect(otherTools?.getAll(other.agent)).toEqual([])
    expect(await other.invoke('fast on')).toMatchObject({ kind: 'error', text: expect.stringContaining('选择 Codex') })
    expect(await other.generate()).toEqual(expect.arrayContaining([{ type: 'text-delta', index: 0, text: 'other provider result' }]))
    other.start()
    expect((await other.generate('codex')).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(storage.writes).not.toHaveBeenCalled()
    expect(other.flush).not.toHaveBeenCalled()
    expect(other.calls.some(call => /^(thread|turn)\//.test(call.method))).toBe(false)

    const own = await mount(new MemoryDomains()), ownTools = own.include.mock.calls[0]?.[0]
    expect(ownTools?.get(MIRROR_TOOL_NAME, own.agent)).toMatchObject({ name: MIRROR_TOOL_NAME })
    expect(ownTools?.getAll(own.agent)).toEqual([expect.objectContaining({ name: MIRROR_TOOL_NAME })])
    expect(ownTools?.getAll({ id: own.agent.id })).toEqual([])
  })
})
