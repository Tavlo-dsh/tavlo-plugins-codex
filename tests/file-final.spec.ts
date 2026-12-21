import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppServer, ServerHandlers } from '../src/app-server.ts'
import { CodexSession } from '../src/codex-session.ts'
import { createCodexTool } from '../src/codex-tool.ts'
import { codexCommand } from '../src/commands.ts'
import { initialNativeState, nativeStateProjection } from '../src/native-state.ts'
import type { NativeItem } from '../src/protocol.ts'

const THREAD = 'patch-fixture-thread', TURN = 'patch-fixture-turn', MODEL = 'patch-fixture-model'
const LIMIT = 65_536, PAGE = 32_000
const PRIVATE = 'SYNTHETIC_FILE_FINAL_PRIVATE_'
const edit = (diff: string, fields: Partial<NativeItem> = {}): NativeItem => ({
  type: 'fileChange', id: 'edit', status: 'inProgress',
  changes: [{ path: 'demo.txt', kind: { type: 'add' }, diff, _meta: `${PRIVATE}CHANGE_SIBLING` }], ...fields,
})
const run = (fields: Partial<NativeItem> = {}): NativeItem => ({
  type: 'commandExecution', id: 'command', command: 'inert fixture', status: 'inProgress', exitCode: null, ...fields,
})
const noSecrets = (value: unknown, surface: string) => {
  expect.soft(JSON.stringify(value)?.includes(PRIVATE) ?? false, surface).toBe(false)
}

// Only the wire peer is simulated. No process, files, account or network are used.
class FakeServer implements AppServer {
  readonly methods: string[] = []
  constructor(private readonly handlers: ServerHandlers) {}
  async request(method: string): Promise<unknown> {
    this.methods.push(method)
    switch (method) {
      case 'initialize': return { userAgent: 'fixture' }
      case 'account/read': return { account: { type: 'chatgpt' } }
      case 'windowsSandbox/readiness': return { status: 'ready' }
      case 'thread/start': return { thread: { id: THREAD }, model: MODEL, reasoningEffort: 'medium' }
      case 'thread/goal/get': return { goal: null }
      case 'thread/list': return { data: [], nextCursor: null }
      case 'model/list': return { data: [{ model: MODEL, inputModalities: ['text'] }], nextCursor: null }
      case 'turn/start': return { turn: { id: TURN, status: 'inProgress', itemsView: 'notLoaded', items: [] } }
      default: throw new Error(`Unexpected fixture request: ${method}`)
    }
  }
  notify(): void {}
  respond(): never { throw new Error('unexpected request response') }
  reject(): never { throw new Error('unexpected request rejection') }
  async close(): Promise<void> {}
  emit(method: string, params: Record<string, unknown>): void {
    this.handlers.notification({ method, params: { threadId: THREAD, turnId: TURN, ...params } })
  }
  item(stage: 'started' | 'completed', item: NativeItem): void { this.emit(`item/${stage}`, { item }) }
  finish(): void { this.emit('turn/completed', { turn: { id: TURN, status: 'completed', itemsView: 'notLoaded', items: [] } }) }
}

const sessions: CodexSession[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  try {
    for (const session of sessions.splice(0)) await session.dispose()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

async function fixture() {
  let peer: FakeServer | undefined
  const receipts: { id: string; args: unknown; result: ToolExecutionResult }[] = []
  const published: string[] = [], warnings: string[] = []
  const session = new CodexSession({
    dshSessionId: 'patch-fixture-owner', cwd: 'C:/fixture', provider: 'codex', nativeState: initialNativeState(),
    after: Promise.resolve(), sentMessageIds: new Set(), cancelGraceMs: 100,
    startServer: handlers => (peer = new FakeServer(handlers)), policy: () => ({}),
    readImage: async () => { throw new Error('fixture has no input image') },
    publishNativeState: state => { published.push(JSON.stringify(state)) },
    onModels: vi.fn(), onContextWindow: vi.fn(), warn: warning => { warnings.push(warning) },
    askQuestion: async () => { throw new Error('fixture has no questions') },
  })
  sessions.push(session)
  const tool = createCodexTool({ waitForTool: exec => session.waitForTool(exec.callId, async () => {
    throw new Error('fixture has no approvals')
  }, exec.signal) })
  // Exercise the real DSH argument snapshot, output validation, rendering, meta
  // projection and final freeze. The stand-in policy environment has no wrappers.
  const pipeline = new ToolExecutionPipeline({
    tools: { checkGuards: () => undefined },
    waterfall: (...args: unknown[]) => (args.at(-1) as () => unknown)(),
    logger: { warn: (warning: string) => { warnings.push(warning) } },
    events: { dispatch: () => [(exec: ToolExecution, result: ToolExecutionResult) => {
      receipts.push({ id: exec.callId, args: exec.arguments, result })
    }] },
  } as unknown as ConstructorParameters<typeof ToolExecutionPipeline>[0], { get: name => name === tool.name ? tool : undefined })
  const slash = codexCommand({ state: () => session.state, resolve: () => session, rename: () => '' })
  const command = (rawInput: string) => slash.handler({
    rawInput, agent: { status: 'idle', model: { current: () => ({ provider: 'codex' }) } },
    signal: new AbortController().signal, attachments: [],
  } as unknown as Parameters<typeof slash.handler>[0])
  const collect = async (start = false) => {
    const user = start ? createUserMessage({ content: [{ type: 'text', text: 'start fixture' }], source: { kind: 'user' } }) : undefined
    const chunks: StreamChunk[] = []
    for await (const chunk of session.stream({ model: 'default', messages: user ? [user] : [], currentTurnMessageIds: new Set(user ? [user.id] : []) })) chunks.push(chunk)
    return chunks
  }
  const opening = collect(true)
  void opening.catch(() => undefined)
  await vi.advanceTimersByTimeAsync(0)
  expect(session.checkpoint?.codexTurnId).toBe(TURN)
  if (!peer) throw new Error('fake server not opened')
  return { session, peer, tool, pipeline, command, opening, collect, receipts, published, warnings }
}

type Fixture = Awaited<ReturnType<typeof fixture>>
const calls = (chunks: StreamChunk[]) => chunks.filter(chunk => chunk.type === 'tool-call-delta')

async function begin(f: Fixture, item: NativeItem) {
  f.peer.item('started', item)
  const chunks = await f.opening, emitted = calls(chunks)
  expect(emitted).toHaveLength(1)
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  const call = emitted[0]!
  expect(call.name).toBe(f.tool.name)
  const args: unknown = JSON.parse(call.argumentsDelta)
  const present = f.tool.presentCall?.(args)
  const pending = (async () => {
    const prepared = await f.pipeline.prepare({ callId: call.id, name: f.tool.name, arguments: args, signal: new AbortController().signal })
    const outcome = prepared.kind === 'dispatch' ? await f.pipeline.dispatch(prepared.exec) : prepared
    return f.pipeline.complete(prepared.exec, outcome)
  })()
  void pending.catch(() => undefined)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.receipts).toHaveLength(0)
  return { id: call.id, args, pending, present }
}

const hostCard = (tool: ToolDefinition, args: unknown, result: ToolExecutionResult) => tool.presentResult?.(args, result)
function body(result: { text?: unknown }): string { return typeof result.text === 'string' ? result.text : '' }
function resultText(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

async function end(f: Fixture) {
  f.peer.finish()
  const chunks = await f.collect()
  expect(calls(chunks)).toEqual([])
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  expect(f.peer.methods.filter(method => method === 'turn/start')).toHaveLength(1)
}

describe('file patch results: app-server notifications through the real plugin and DSH tool pipeline', () => {
  it('P03: settles once by callId and renders the final patch without mutating original arguments', async () => {
    const f = await fixture(), call = await begin(f, edit('+initial'))
    expect(call.present).toMatchObject({ card: 'diff', diffs: [{ newText: '+initial' }] })
    f.peer.emit('item/fileChange/patchUpdated', { itemId: 'edit', changes: edit('+middle').changes })
    expect(f.session.state.tools[call.id]?.patch).toBe('demo.txt\n+middle')
    f.peer.item('completed', edit('+final', { status: 'completed' }))
    f.peer.emit('turn/diff/updated', { diff: '+final' })
    const settled = await call.pending, receipt = f.receipts[0]!
    expect(settled.isError).toBe(false)
    expect(f.receipts).toHaveLength(1)
    expect(receipt.id).toBe(call.id)
    expect(Object.isFrozen(receipt.args)).toBe(true)
    expect(Object.isFrozen(receipt.result)).toBe(true)
    expect(receipt.args).toMatchObject({ input: { changes: [{ diff: '+initial' }] } })
    expect.soft(hostCard(f.tool, receipt.args, settled)).toMatchObject({ card: 'diff', diffs: [{ path: 'demo.txt', oldText: null, newText: '+final' }] })
    expect.soft(JSON.stringify(settled.meta ?? null)).toContain('+final')
    expect.soft(JSON.stringify(settled)).not.toMatch(/\+initial|\+middle/)
    expect(f.session.state.tools[call.id]).toMatchObject({ patch: 'demo.txt\n+final', status: 'completed' })
    expect(f.session.state.diff?.text).toBe('+final')
    const progress = await f.command(`progress ${call.id}`)
    expect(progress.kind).toBe('success')
    expect(body(progress)).toContain('+final')
    expect(body(progress)).not.toMatch(/\+initial|\+middle/)
    f.peer.item('completed', edit('+final', { status: 'completed' }))
    await end(f)
    expect(f.receipts).toHaveLength(1)
    expect(Object.keys(f.session.state.tools)).toEqual([call.id])
    noSecrets([f.receipts, f.published, f.warnings, progress], 'mirror, frozen result, progress and warning sinks')
  })

  it('keeps the original below-limit fixture intact when the preview fits', async () => {
    const f = await fixture(), call = await begin(f, edit('+initial only'))
    const final = 'BEGIN_FINAL\n' + 'A'.repeat(32_000) + '\nMIDDLE_FINAL\n' + 'B'.repeat(33_000) + '\nEND_FINAL\n'
    expect(final.length).toBeLessThan(LIMIT)
    f.peer.item('completed', edit(final, { status: 'completed' }))
    const settled = await call.pending
    await end(f)
    const card = hostCard(f.tool, call.args, settled)
    expect(card?.card === 'diff' && card.diffs[0]?.newText).toBe(final)
    expect(f.session.state.tools[call.id]?.truncated).toBe(false)
  })

  it('P05: only the read-only patch command retrieves the complete final patch in bounded pages', async () => {
    const f = await fixture(), call = await begin(f, edit('+initial only'))
    const final = 'BEGIN_FINAL\n' + 'A'.repeat(32_000) + '\nMIDDLE_FINAL\n' + 'B'.repeat(38_000) + '\nEND_FINAL\n'
    expect(final.length).toBeGreaterThan(LIMIT)
    f.peer.item('completed', edit(final, { status: 'completed' }))
    const settled = await call.pending
    expect(settled.isError).toBe(false)
    await end(f)
    const progress = await f.command(`progress ${call.id}`), row = f.session.state.tools[call.id]
    expect(row?.patch?.length ?? 0).toBeGreaterThan(0)
    expect(row?.patch?.length).toBeLessThanOrEqual(LIMIT)
    expect.soft(row?.truncated).toBe(true)
    expect.soft(/截断|truncat/i.test(body(progress)), 'progress marks truncation').toBe(true)
    expect.soft(body(progress).includes(call.id), 'progress shows the original call ID').toBe(true)
    expect.soft(body(progress).includes(`/codex patch ${call.id}`), 'progress gives the original-patch command').toBe(true)
    const card = hostCard(f.tool, call.args, settled)
    const displayed = card?.card === 'diff' ? card.diffs[0]?.newText ?? '' : ''
    expect.soft(displayed.startsWith('BEGIN_FINAL\n')).toBe(true)
    expect.soft(displayed.length).toBeLessThanOrEqual(LIMIT)
    expect.soft(/截断|truncat/i.test(JSON.stringify({ card, meta: settled.meta, content: settled.content })), 'result marks truncation').toBe(true)
    expect.soft(JSON.stringify(settled.meta ?? null).length).toBeLessThanOrEqual(LIMIT + 1024)
    expect.soft(resultText(settled).length).toBeLessThanOrEqual(LIMIT + 1024)
    expect.soft(JSON.stringify(settled).includes(JSON.stringify(final).slice(1, -1)), 'frozen result must not fan out the unbounded final patch').toBe(false)
    expect.soft(JSON.stringify(settled).includes('+initial only'), 'frozen result must not use the opening patch').toBe(false)
    const methods = [...f.peer.methods]
    for (const [page, marker] of [[1, 'BEGIN_FINAL'], [2, 'MIDDLE_FINAL'], [3, 'END_FINAL']] as const) {
      const reply = await f.command(`patch ${call.id} ${page}`), text = body(reply)
      expect.soft(reply.kind, `patch page ${page}`).toBe('success')
      expect.soft(text.includes(marker), `patch page ${page} uses final patch`).toBe(true)
      expect.soft(text.length, `patch page ${page} including heading`).toBeLessThanOrEqual(PAGE + 1024)
      expect.soft(text.includes('+initial only'), `patch page ${page} must not use the opening patch`).toBe(false)
      noSecrets(reply, `patch page ${page}`)
    }
    const unknown = await f.command('patch tavlo_unknown_fixture 1')
    expect.soft(body(unknown)).toMatch(/无法|未找到|不可查|未记录|不存在|unavailable|not found|unknown/i)
    expect(f.peer.methods).toEqual(methods)
  })

  it('keeps a frozen result immutable and reports contradictory terminal evidence against its original call', async () => {
    const f = await fixture(), call = await begin(f, edit('+opening'))
    f.peer.item('completed', edit('+first-evidence', { status: 'completed' }))
    const settled = await call.pending
    const frozen = JSON.stringify(settled)
    await end(f)
    f.peer.item('completed', edit('+contradictory-evidence', { status: 'completed' }))
    expect(f.receipts).toHaveLength(1)
    expect(JSON.stringify(f.receipts[0]?.result)).toBe(frozen)
    expect(f.session.state.tools[call.id]?.status).toBe('conflict')
    const progress = await f.command(`progress ${call.id}`)
    expect(body(progress)).toContain(call.id)
    expect(body(progress)).toMatch(/结果冲突|结果未知|conflict|unknown/i)
    const raw = await f.command(`patch ${call.id} 1`)
    expect.soft(body(raw)).toMatch(/冲突|无法|不可查|unavailable|conflict/i)
    expect.soft(body(raw)).not.toMatch(/first-evidence|contradictory-evidence/)
  })

  it('P06: terminal aggregation replaces deltas, retains the tail, and succeeds at exit zero', async () => {
    const f = await fixture(), call = await begin(f, run())
    expect(call.present).toMatchObject({ card: 'terminal' })
    f.peer.emit('item/commandExecution/outputDelta', { itemId: 'command', delta: 'temporary' })
    f.peer.item('completed', run({ status: 'completed', aggregatedOutput: 'a'.repeat(66_000) + 'END', exitCode: 0 }))
    const settled = await call.pending, terminal = hostCard(f.tool, call.args, settled)
    expect(settled.isError).toBe(false)
    expect(terminal?.card).toBe('terminal')
    const output = terminal?.card === 'terminal' ? terminal.output ?? '' : ''
    expect(output).toMatch(/^\[Earlier output truncated\]|^.*截断/)
    expect(output.length).toBeLessThanOrEqual(LIMIT)
    expect(output.endsWith('END')).toBe(true)
    expect(output).not.toContain('temporary')
    const progress = f.session.state.tools[call.id]
    expect(progress).toMatchObject({ status: 'completed', truncated: true })
    expect(progress?.output.length).toBeLessThanOrEqual(LIMIT)
    expect(progress?.output.endsWith('END')).toBe(true)
    expect(progress?.output).not.toContain('temporary')
    await end(f)
  })

  it('B09: exposes turn-level patch provenance without synthesizing a tool call', async () => {
    const f = await fixture(), diff = 'ONLY_TURN_DIFF\n'
    f.peer.emit('turn/diff/updated', { diff })
    f.peer.finish()
    expect(calls(await f.opening)).toEqual([])
    expect(f.receipts).toEqual([])
    expect(f.session.state.tools).toEqual({})
    expect(f.session.state.diff).toMatchObject({ turnId: TURN, text: diff, truncated: false })
    const progress = await f.command('progress')
    expect(progress.kind).toBe('success')
    expect.soft(body(progress)).toContain('ONLY_TURN_DIFF')
    expect.soft(body(progress)).toMatch(/回合(?:级|.{0,80})[\s\S]{0,32}(?:差异|补丁)|turn(?:\/diff|.{0,40}diff)/i)
    const view = nativeStateProjection.wire.view(f.session.state)
    expect.soft(JSON.stringify(view)).toContain('ONLY_TURN_DIFF')
  })

  it.each(['restricted', 'failed'])('does not expose sensitive fields or final patch data in %s results', async mode => {
    const f = await fixture(), call = await begin(f, edit('public opening\n'))
    const final = mode === 'restricted'
      ? edit(`${PRIVATE}BODY`, { status: 'completed', result: { isSecret: true, payload: `${PRIVATE}RESULT` } })
      : { id: 'edit', type: 'fileChange', status: 'failed', error: { message: `${PRIVATE}ERROR` }, params: { key: `${PRIVATE}ENVELOPE` } }
    f.peer.item('completed', final)
    f.peer.emit('turn/diff/updated', { diff: `${PRIVATE}TURN_DIFF`, moderation: { display: { mode: 'hide' } } })
    const settled = await call.pending
    expect(settled.isError).toBe(mode === 'failed')
    expect(resultText(settled)).toMatch(/失败|未展示|failed|hidden/i)
    const finalCard = hostCard(f.tool, call.args, settled)
    expect.soft(finalCard?.card).not.toBe('diff')
    const progress = await f.command(`progress ${call.id}`), raw = await f.command(`patch ${call.id} 1`)
    noSecrets([call.present, f.receipts, finalCard, progress, raw, f.session.state, f.published, f.warnings,
      nativeStateProjection.wire.view(f.session.state)], 'public or persisted display surfaces')
    expect.soft(body(raw)).toMatch(/无法|受限|未找到|不可查|未记录|不存在|unavailable|not found|unknown/i)
    await end(f)
  })
})
