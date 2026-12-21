import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppServer, ServerHandlers } from '../src/app-server.ts'
import { CodexSession, type StepRequest } from '../src/codex-session.ts'
import { initialNativeState } from '../src/native-state.ts'
import type { NativeItem } from '../src/protocol.ts'

const THREAD = 'fixture-thread', TURN = 'fixture-turn', MODEL = 'fixture-model', CWD = 'C:/fixture'
const PREFIX = 'TAVLO_SYNTHETIC_RESTRICTED_'
const restricted = (label: string) => `${PREFIX}${label}`
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const attachment = { attachmentId: AttachmentId('fixture-only'), mediaType: 'image/png' as const, bytes: Buffer.from(PNG, 'base64').length, width: 1, height: 1 }
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

// All flagged payloads below are synthetic negative fixtures, not claims about which
// fields a live Codex server emits. Nothing executes commands, opens files or joins a service.
class FixtureServer implements AppServer {
  readonly interrupts: Record<string, unknown>[] = []
  constructor(private readonly handlers: ServerHandlers) {}
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': return { userAgent: 'fixture' }
      case 'account/read': return { account: { type: 'chatgpt' } }
      case 'windowsSandbox/readiness': return { status: 'ready' }
      case 'thread/start': return { thread: { id: THREAD }, model: MODEL, reasoningEffort: 'medium' }
      case 'thread/goal/get': return { goal: null }
      case 'thread/list': return { data: [], nextCursor: null }
      case 'model/list': return { data: [{ model: MODEL, inputModalities: ['text'] }], nextCursor: null }
      case 'turn/start': return { turn: { id: TURN, status: 'inProgress', items: [], itemsView: 'notLoaded' } }
      case 'turn/interrupt': this.interrupts.push(params); return {}
      default: throw new Error(`Unexpected fixture request: ${method} (${String(params.threadId)})`)
    }
  }
  notify(): void {}
  respond(): never { throw new Error('fixture has no pending requests') }
  reject(): never { throw new Error('fixture has no pending requests') }
  async close(): Promise<void> {}
  emit(method: string, params: Record<string, unknown>): void {
    this.handlers.notification({ method, params: { threadId: THREAD, turnId: TURN, ...params } })
  }
  item(phase: 'started' | 'completed', item: NativeItem): void { this.emit(`item/${phase}`, { item }) }
  finish(itemsView = 'notLoaded', items: NativeItem[] = []): void {
    this.emit('turn/completed', { turn: { id: TURN, status: 'completed', itemsView, items, error: null } })
  }
}

const sessions: CodexSession[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  try {
    for (const session of sessions.splice(0)) await session.dispose()
    await tick()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

async function fixture() {
  let server: FixtureServer | undefined
  const published: string[] = []
  const warnings: string[] = []
  const save = vi.fn(async () => attachment)
  const session = new CodexSession({
    dshSessionId: 'fixture-owner', cwd: CWD, provider: 'codex', nativeState: initialNativeState(),
    after: Promise.resolve(), sentMessageIds: new Set(), cancelGraceMs: 100,
    startServer: handlers => { server = new FixtureServer(handlers); return server },
    imageStore: () => ({ maxBytes: 1024, save }), policy: () => ({}),
    readImage: async () => { throw new Error('fixture has no input image') },
    publishNativeState: state => { published.push(JSON.stringify(state)) },
    onModels: vi.fn(), onContextWindow: vi.fn(), warn: message => { warnings.push(message) },
    askQuestion: async () => { throw new Error('fixture has no questions') },
  })
  sessions.push(session)
  const step = async (prompt?: string) => {
    const user = prompt === undefined ? undefined : createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })
    const request: StepRequest = { model: 'default', messages: user ? [{ ...user, role: 'user' }] : [], currentTurnMessageIds: new Set(user ? [user.id] : []) }
    const result: StreamChunk[] = []
    for await (const chunk of session.stream(request)) result.push(chunk)
    return result
  }
  const chunks = step('start fixture turn')
  void chunks.catch(() => undefined) // A failed startup assertion must not leave an unhandled stream rejection.
  await tick()
  expect(session.checkpoint?.codexTurnId).toBe(TURN)
  if (!server) throw new Error('fixture did not open')
  return { session, server, published, warnings, save, step, chunks }
}

type Fixture = Awaited<ReturnType<typeof fixture>>
function expectHidden(surface: string, value: unknown): void {
  // Record only whether a marker escaped, not its value in assertion output.
  expect.soft(JSON.stringify(value)?.includes(PREFIX) ?? false, surface).toBe(false)
}
function projections(f: Fixture): void {
  expectHidden('current native progress projection', f.session.state)
  expectHidden('every native state publication, including interim snapshots', f.published)
  expectHidden('warning log sink', f.warnings)
}
async function mirror(f: Fixture, chunks = f.chunks) {
  const emitted = await chunks
  const calls = emitted.filter(chunk => chunk.type === 'tool-call-delta')
  expect(calls).toHaveLength(1)
  expect(calls[0]!.name).toBe('codex_tool')
  expect(emitted.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  const args = JSON.parse(calls[0]!.argumentsDelta) as unknown
  const outcome = f.session.waitForTool(calls[0]!.id, async () => { throw new Error('fixture has no approvals') }, new AbortController().signal)
  void outcome.catch(() => undefined)
  return { id: calls[0]!.id, emitted, args, outcome }
}
async function finish(f: Fixture): Promise<void> {
  f.server.finish()
  expect((await f.step()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  projections(f)
}

const command = (fields: Partial<NativeItem> = {}): NativeItem => ({
  type: 'commandExecution', id: 'command', command: 'fixture command', cwd: CWD, status: 'inProgress',
  aggregatedOutput: null, exitCode: null, ...fields,
})
const diff = (value: string) => [{ path: `${value}.txt`, diff: `@@ -1 +1 @@\n-old\n+${value}`, kind: { type: 'update' } }]
const image = (fields: Partial<NativeItem> = {}): NativeItem => ({ type: 'imageGeneration', id: 'image', status: 'inProgress', ...fields })

async function startMirror(f: Fixture, item: NativeItem, chunks = f.chunks) {
  f.server.item('started', item)
  return mirror(f, chunks)
}

async function expectRestrictedResult(call: Awaited<ReturnType<typeof mirror>>, surface: string) {
  const outcome = await call.outcome
  expect.soft(outcome.isError, 'redaction must preserve trusted successful terminal metadata').toBe(false)
  expectHidden(surface, outcome)
  expect.soft(outcome.images?.length ?? 0, `${surface}: references to restricted images`).toBe(0)
}

describe('explicit secret labels through the public CodexSession boundary', () => {
  it('keeps a secret command hidden through later unmarked stdout and completion', async () => {
    const f = await fixture()
    f.server.item('started', command({ isSecret: true, command: restricted('COMMAND_ARGUMENT') }))
    const call = await mirror(f)
    expectHidden('command arguments and finalized mirror block', call.emitted)
    f.server.emit('item/commandExecution/outputDelta', { itemId: 'command', delta: restricted('COMMAND_DELTA') })
    await tick(101) // Exercise the deferred progress publication before a final frame can replace it.
    projections(f)
    f.server.item('completed', command({ status: 'completed', exitCode: 0, aggregatedOutput: restricted('COMMAND_FINAL') }))
    const outcome = await call.outcome
    expect(outcome.isError).toBe(false)
    expectHidden('ToolResults returned for the previously marked command', outcome)
    await finish(f)
  })

  it('does not let aggregated command output override a secret result envelope', async () => {
    const f = await fixture()
    f.server.item('started', command())
    const call = await mirror(f)
    f.server.item('completed', command({ status: 'completed', exitCode: 0, aggregatedOutput: restricted('OVERRIDE'), result: { isSecret: true } }))
    const outcome = await call.outcome
    expect(outcome.isError).toBe(false)
    expectHidden('ToolResults command override after result.isSecret', outcome)
    await finish(f)
  })

  it('keeps a marked file path and patch out of the card and all progress publications', async () => {
    const f = await fixture()
    const item: NativeItem = { type: 'fileChange', id: 'edit', status: 'inProgress', changes: diff(restricted('FILE_START')) }
    f.server.item('started', { ...item, isSecret: true })
    const call = await mirror(f)
    expectHidden('file mirror title, path, diffs and raw input', call.emitted)
    f.server.emit('item/fileChange/outputDelta', { itemId: item.id, delta: restricted('FILE_DELTA') })
    f.server.emit('item/fileChange/patchUpdated', { itemId: item.id, changes: diff(restricted('FILE_PATCH_UPDATE')) })
    await tick(101)
    projections(f)
    f.server.item('completed', { ...item, status: 'completed', changes: diff(restricted('FILE_FINAL')) })
    expectHidden('ToolResults file change result', await call.outcome)
    await finish(f)
  })

  it('keeps an explicitly secret MCP tool hidden in mirror titles, progress notices and terminal output', async () => {
    const f = await fixture()
    const item: NativeItem = { type: 'mcpToolCall', id: 'mcp', status: 'inProgress', server: restricted('MCP_SERVER'), tool: restricted('MCP_NAME'), arguments: { input: restricted('MCP_ARGUMENT') } }
    f.server.item('started', { ...item, isSecret: true })
    const call = await mirror(f)
    expectHidden('MCP mirror title and raw input', call.emitted)
    f.server.emit('item/mcpToolCall/progress', { itemId: item.id, message: restricted('MCP_PROGRESS') })
    await tick(101)
    projections(f)
    f.server.item('completed', { ...item, status: 'completed', result: { content: [{ type: 'text', text: restricted('MCP_CONTENT') }], structuredContent: { answer: restricted('MCP_STRUCTURED') } } })
    expectHidden('ToolResults MCP text and structured summary', await call.outcome)
    await finish(f)
  })

  it('keeps a marked dynamic tool result hidden when completion omits the marker', async () => {
    const f = await fixture()
    const item: NativeItem = { type: 'dynamicToolCall', id: 'dynamic', status: 'inProgress', tool: restricted('DYNAMIC_NAME'), arguments: { input: restricted('DYNAMIC_ARGUMENT') } }
    f.server.item('started', { ...item, isSecret: true })
    const call = await mirror(f)
    expectHidden('dynamic tool mirror arguments', call.emitted)
    f.server.item('completed', { ...item, status: 'completed', success: true, contentItems: [{ type: 'inputText', text: restricted('DYNAMIC_CONTENT') }] })
    expectHidden('ToolResults dynamic text', await call.outcome)
    await finish(f)
  })

  it('does not pass an explicitly secret inline image to the attachment store', async () => {
    const f = await fixture()
    f.server.item('completed', { type: 'imageGeneration', id: 'image', status: 'completed', isSecret: true, revisedPrompt: restricted('IMAGE_PROMPT'), result: PNG })
    const call = await mirror(f)
    expectHidden('image mirror arguments', call.emitted)
    const outcome = await call.outcome
    expect.soft(f.save, 'bytes of a marked image must never reach the attachment store').not.toHaveBeenCalled()
    expect.soft(outcome.images ?? [], 'mirror output must contain no reference to a marked image').toEqual([])
    expectHidden('ToolResults image result', outcome)
    await finish(f)
  })

  it('suppresses marked assistant messages and reasoning summaries without dropping an ordinary same-turn reply', async () => {
    const f = await fixture()
    f.server.item('started', { type: 'agentMessage', id: 'message', isSecret: true })
    f.server.emit('item/agentMessage/delta', { itemId: 'message', delta: restricted('MESSAGE_DELTA') })
    f.server.item('completed', { type: 'agentMessage', id: 'message', text: restricted('MESSAGE_FINAL') })
    f.server.item('completed', { type: 'agentMessage', id: 'only-completed', text: restricted('MESSAGE_MARKED_FINAL'), isSecret: true })
    f.server.emit('item/reasoning/summaryTextDelta', { itemId: 'reasoning', delta: restricted('SUMMARY_DELTA'), isSecret: true })
    f.server.item('completed', { type: 'reasoning', id: 'reasoning', summary: [restricted('SUMMARY_FINAL')] })
    f.server.emit('item/agentMessage/delta', { itemId: 'visible', delta: 'ordinary reply' })
    f.server.item('completed', { type: 'agentMessage', id: 'visible', text: 'ordinary reply' })
    f.server.finish('full', [{ type: 'agentMessage', id: 'snapshot', text: restricted('SNAPSHOT_MESSAGE'), isSecret: true }])
    const chunks = await f.chunks
    expectHidden('all stream chunks for assistant messages and reasoning', chunks)
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('').includes('ordinary reply')).toBe(true)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    projections(f)
  })

  it('does not treat a summary-view snapshot as a completed tool or message', async () => {
    const f = await fixture()
    f.server.finish('summary', [
      command({ status: 'completed', exitCode: 0, isSecret: true, aggregatedOutput: restricted('SUMMARY_SNAPSHOT_TOOL') }),
      { type: 'agentMessage', id: 'summary', isSecret: true, text: restricted('SUMMARY_SNAPSHOT_MESSAGE') },
    ])
    const chunks = await f.chunks
    expectHidden('non-authoritative turn summary', chunks)
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta')).toHaveLength(0)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    projections(f)
  })

  it.each(['after turn completion', 'during cancellation'])('honors an outer secret flag on a registered late command %s', async timing => {
    const f = await fixture()
    const call = await startMirror(f, command())
    if (timing === 'during cancellation') {
      f.session.abandonTurn()
      await tick()
      expect(f.server.interrupts).toEqual([{ threadId: THREAD, turnId: TURN }])
      await expect(call.outcome).rejects.toThrow()
    } else {
      await finish(f)
      expect(f.session.state.tools[call.id]?.status).toBe('waiting')
    }
    f.server.emit('item/completed', {
      isSecret: true,
      item: command({ status: 'completed', exitCode: 0, aggregatedOutput: restricted('LATE_COMMAND_FINAL') }),
    })
    if (timing === 'during cancellation') {
      f.server.emit('turn/completed', { turn: { id: TURN, status: 'interrupted', itemsView: 'notLoaded', items: [], error: null } })
    } else {
      await expectRestrictedResult(call, 'ToolResults for a late completion with a restricted notification envelope')
    }
    expect.soft(f.session.state.tools[call.id]?.status, 'registered completion should preserve safe terminal metadata').toBe('completed')
    projections(f)
  })

  it('keeps a command restricted when the first delta carries the only secret flag', async () => {
    const f = await fixture()
    f.server.emit('item/commandExecution/outputDelta', { itemId: 'command', isSecret: true, delta: restricted('FIRST_DELTA') })
    await tick(101)
    projections(f)
    f.server.item('completed', command({ command: restricted('COMMAND_AFTER_DELTA'), status: 'completed', exitCode: 0, aggregatedOutput: restricted('FINAL_AFTER_DELTA') }))
    const call = await mirror(f)
    expectHidden('first tool card after a marked initial delta', call.emitted)
    await expectRestrictedResult(call, 'ToolResults after a marked initial delta')
    await finish(f)
  })

  it('redacts only the marked command and image in an otherwise ordinary full turn snapshot', async () => {
    const f = await fixture()
    const cmd = await startMirror(f, command())
    const pic = await startMirror(f, image(), f.step())
    const ordinary = await startMirror(f, command({ id: 'ordinary' }), f.step())
    f.server.finish('full', [
      command({ status: 'completed', isSecret: true, exitCode: 0, aggregatedOutput: restricted('FULL_COMMAND') }),
      image({ status: 'completed', isSecret: true, result: PNG }),
      command({ id: 'ordinary', status: 'completed', exitCode: 0, aggregatedOutput: 'unrelated complete output' }),
    ])
    await expectRestrictedResult(cmd, 'ToolResults for marked command in a mixed full snapshot')
    await expectRestrictedResult(pic, 'ToolResults for marked image in a mixed full snapshot')
    expect.soft(f.save.mock.calls.length, 'mixed snapshot must not save its restricted image').toBe(0)
    expect(await ordinary.outcome).toMatchObject({ isError: false, text: 'unrelated complete output' })
    expect(f.session.state.tools[ordinary.id]).toMatchObject({ status: 'completed', output: 'unrelated complete output' })
    expect((await f.step()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    projections(f)
  })

  it.each([
    { envelope: 'notification params', repeated: false },
    { envelope: 'turn object', repeated: false },
    { envelope: 'notification params', repeated: true },
    { envelope: 'turn object', repeated: true },
  ])('honors a full snapshot marked on the $envelope (repeated: $repeated) without tainting unrelated results', async ({ envelope, repeated }) => {
    const f = await fixture()
    const ordinary = await startMirror(f, command({ id: 'ordinary' }))
    const cmd = await startMirror(f, command(), f.step())
    const pic = await startMirror(f, image(), f.step())
    if (repeated) await finish(f)
    f.server.emit('turn/completed', {
      ...(envelope === 'notification params' ? { isSecret: true } : {}),
      turn: { id: TURN, status: 'completed', itemsView: 'full', error: null,
        ...(envelope === 'turn object' ? { isSecret: true } : {}),
        items: [
          command({ status: 'completed', exitCode: 0, aggregatedOutput: restricted('OUTER_FULL_COMMAND') }),
          image({ status: 'completed', result: PNG }),
          { type: 'agentMessage', id: 'message', text: restricted('OUTER_FULL_MESSAGE') },
        ],
      },
    })
    await expectRestrictedResult(cmd, 'ToolResults for command in a restricted full snapshot')
    await expectRestrictedResult(pic, 'ToolResults for image in a restricted full snapshot')
    expect.soft(f.save.mock.calls.length, 'images inside a restricted snapshot must not be saved').toBe(0)
    // This unrelated pending call was not part of the marked snapshot, so only
    // its own later evidence may settle (or mark) it.
    expect(f.session.state.tools[ordinary.id]?.status).toBe('waiting')
    f.server.item('completed', command({ id: 'ordinary', status: 'completed', exitCode: 0, aggregatedOutput: 'unrelated late output' }))
    expect(await ordinary.outcome).toMatchObject({ isError: false, text: 'unrelated late output' })
    expect(f.session.state.tools[ordinary.id]).toMatchObject({ status: 'completed', output: 'unrelated late output' })
    const chunks = await f.step()
    expectHidden('stream after a restricted full turn snapshot', chunks)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    projections(f)
  })

  it('retains unmarked command output and saves a valid unmarked image', async () => {
    const f = await fixture()
    // This string looks sensitive but is synthetic, and the event carries no sensitivity label.
    const ordinary = 'password=plain-fixture', cmd = `echo ${ordinary}`
    f.server.item('started', command({ command: cmd, isSecret: false }))
    const call = await mirror(f)
    expect(call.args).toMatchObject({ command: cmd })
    f.server.emit('item/commandExecution/outputDelta', { itemId: 'command', delta: ordinary })
    await tick(101)
    expect(f.published.some(state => state.includes(ordinary)), 'ordinary progress must reach the publication sink').toBe(true)
    f.server.item('completed', command({ command: cmd, status: 'completed', exitCode: 0, aggregatedOutput: ordinary }))
    expect(await call.outcome).toMatchObject({ isError: false, text: ordinary })
    const imageStep = f.step()
    f.server.item('completed', { type: 'imageGeneration', id: 'image', status: 'completed', result: PNG })
    const imageCall = await mirror(f, imageStep)
    expect(await imageCall.outcome).toMatchObject({ isError: false, images: [attachment] })
    expect(f.save).toHaveBeenCalledExactlyOnceWith({ data: Buffer.from(PNG, 'base64'), mediaType: 'image/png', name: expect.any(String) })
    await finish(f)
  })
})
