import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { AppServerClient } from '../src/app-server.ts'
import type { AppServer, ServerHandlers } from '../src/app-server.ts'
import { CodexSession } from '../src/codex-session.ts'
import type { CodexSessionDeps, StepRequest } from '../src/codex-session.ts'
import { initialNativeState } from '../src/native-state.ts'

type Id = string | number
type Fields = Record<string, unknown>
type Frame = { id?: Id; method?: string; params?: Fields; result?: unknown; error?: unknown }
const root = { threadId: 'root', turnId: 'turn1' }
const child = { threadId: 'child', turnId: 'child-turn' }
const questionMethod = 'item/tool/requestUserInput'
const approvalMethod = 'item/commandExecution/requestApproval'
const command = { type: 'commandExecution', id: 'command', command: 'fake operation', status: 'inProgress' }
const commandDone = { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'fixture completed' }
const approval = { ...root, itemId: command.id, command: command.command, kind: 'command', availableDecisions: ['accept', 'decline', 'cancel'] }
const question = (isBlocking: boolean, identity = root) => ({
  ...identity, itemId: 'question', isBlocking, autoResolutionMs: null,
  questions: [{ id: 'choice', header: 'Fixture', question: 'Pick a route', isOther: false, isSecret: false,
    options: [{ label: 'Blue', description: 'First route' }, { label: 'Green', description: 'Second route' }] }],
})
const hostAnswer = { answers: [{ id: 'choice', selected: ['Blue'] }] }
const nativeAnswer = { answers: { choice: { answers: ['Blue'] } } }
const message = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] } as unknown as RequestMessage
const request = (first = false): StepRequest => ({ messages: first ? [message] : [], model: 'default', currentTurnMessageIds: new Set(first ? ['u1'] : []) })
const signal = () => new AbortController().signal
const until = (assertion: () => void) => vi.waitFor(assertion, { interval: 2, timeout: 500 })
const noApproval = vi.fn(async () => 'rejected' as const)
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function toolCard(chunks: StreamChunk[]): string {
  const tools = chunks.flatMap(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'codex_tool' ? [c.block.id] : [])
  expect(tools).toHaveLength(1)
  return tools[0]!
}

function visible(chunks: StreamChunk[]): string {
  return chunks.flatMap(c => c.type === 'block-end' && c.block.type === 'text' ? [c.block.text] : []).join('\n')
}

class Peer implements AppServer {
  readonly outgoing: Frame[] = []
  counter = 0
  childTurn = child.turnId
  childStatus = 'inProgress'
  constructor(readonly handlers: ServerHandlers) {}
  async request(method: string, params: Fields): Promise<unknown> {
    this.outgoing.push({ method, params })
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: root.threadId }, model: 'model', reasoningEffort: 'medium' }
    if (method === 'turn/start') return { turn: { id: `turn${++this.counter}` } }
    if (method === 'thread/read') return { thread: { id: child.threadId, parentThreadId: root.threadId, status: { type: this.childStatus === 'inProgress' ? 'active' : 'idle' } } }
    if (method === 'thread/turns/list') return { data: [{ id: this.childTurn, status: this.childStatus }], nextCursor: null }
    if (method === 'model/list' || method === 'thread/list') return { data: [], nextCursor: null }
    return {}
  }
  notify(): void {}
  respond(id: Id, result: unknown): void { this.outgoing.push({ id, result }) }
  reject(id: Id, error: string): void { this.outgoing.push({ id, error }) }
  async close(): Promise<void> {}
}

function fixture(options: { wire?: boolean; child?: boolean; isCurrent?: CodexSessionDeps['isCurrent'] } = {}) {
  let peer!: Peer
  const frames: Frame[] = []
  const stdin = new PassThrough(), stdout = new PassThrough()
  const exit = Promise.withResolvers<{ exitCode: number }>()
  const ask = vi.fn<CodexSessionDeps['askQuestion']>(async () => undefined)
  let policy: Fields = { sandboxPolicy: { type: 'workspaceWrite' } }
  const nativeState = initialNativeState()
  if (options.child) nativeState.agents.child = { threadId: 'child', parentThreadId: root.threadId, activeTurnId: 'child-turn', status: 'running' }
  const inject = (frame: Frame) => stdout.write(JSON.stringify(frame) + '\n')
  const deps: CodexSessionDeps = {
    dshSessionId: 'fixture', cwd: '/fixture', provider: 'codex', sentMessageIds: new Set(), after: Promise.resolve(), cancelGraceMs: 200,
    nativeState, publishNativeState: vi.fn(),
    startServer(handlers) {
      peer = new Peer(handlers)
      if (!options.wire) return peer
      stdin.on('data', raw => {
        const frame = JSON.parse(raw.toString()) as Frame
        frames.push(frame)
        if (frame.id !== undefined && frame.method !== undefined) {
          const { id, method, params } = frame
          void peer.request(method, params ?? {}).then(result => inject({ id, result }))
        }
      })
      const child = { stdin, stdout, done: exit.promise, terminate: () => exit.resolve({ exitCode: 0 }) }
      return new AppServerClient(child as unknown as SubprocessHandle, handlers, 800, () => {})
    },
    policy: () => policy, readImage: async () => new Uint8Array(), onModels: vi.fn(), onContextWindow: vi.fn(),
    askQuestion: ask, warn: vi.fn(), isCurrent: options.isCurrent,
  }
  const session = new CodexSession(deps)
  sessions.push(session)
  function emit(method: string, params: Fields) {
    if (params.threadId === child.threadId && (method === 'turn/started' || method === 'turn/completed')) {
      const turn = params.turn as { id: string; status: string }
      peer.childTurn = turn.id
      peer.childStatus = turn.status
    }
    if (options.wire) inject({ method, params })
    else peer.handlers.notification({ method, params })
  }
  return {
    session, ask, emit,
    shrink: () => { policy = { sandboxPolicy: { type: 'readOnly', networkAccess: false } } },
    replies: (id: Id) => (options.wire ? frames : peer.outgoing).filter(frame => frame.id === id && frame.method === undefined),
    send(id: Id, method: string, params: Fields) {
      if (options.wire) inject({ id, method, params })
      else peer.handlers.request({ id, method, params })
    },
    resolved(id: Id, threadId = root.threadId) { emit('serverRequest/resolved', { requestId: id, threadId }) },
    item(phase: 'started' | 'completed', item: Fields) { emit(`item/${phase}`, { ...root, item }) },
    finish(status = 'completed') {
      if (options.child && peer.childStatus === 'inProgress') {
        emit('turn/completed', { threadId: child.threadId, turn: { id: peer.childTurn, status } })
      }
      emit('turn/completed', { threadId: root.threadId, turn: { id: root.turnId, status } })
    },
    step: () => collect(session.stream(request())),
    async begin() {
      const chunks = collect(session.stream(request(true)))
      void chunks.catch(() => {})
      await until(() => expect(session.checkpoint?.codexTurnId).toBe(root.turnId))
      return { chunks }
    },
  }
}

const sessions: CodexSession[] = []
afterEach(async () => { for (const session of sessions.splice(0)) await session.dispose() })

function refused(replies: Frame[], id: Id): void {
  expect(replies).toHaveLength(1)
  const reply = replies[0]!
  expect(reply.id).toBe(id)
  if (Object.hasOwn(reply, 'error')) expect(reply.error).toBeTruthy()
  else expect(reply.result).toEqual(expect.objectContaining({ decision: expect.stringMatching(/^(?:cancel|decline)$/) }))
}

describe('native request lifetime over the public Codex stream', () => {
  it.each([['with', 'A background question:'], ['without', '']])(
    'Q02: shows async questions %s message text and states that there is no answer channel', async (_variant, text) => {
      const f = fixture(), { chunks } = await f.begin()
      const item = { type: 'agentMessage', id: 'async', text, phase: null,
        moderation: null, memoryCitation: null, delivery: 'async', questions: [{ title: 'Choose a route', options: ['Blue', 'Green'] }] }
      f.item('completed', item)
      f.item('completed', item)
      f.finish()
      const output = await chunks
      const message = visible(output)
      if (text) expect(message).toContain(text)
      expect(message).toContain('Choose a route')
      expect(message.match(/Choose a route/g) ?? []).toHaveLength(1)
      expect(message).toContain('Blue')
      expect(message).toContain('Green')
      expect(message).toMatch(/(?:不能|无法|不可|不支持).{0,35}(?:回答|答复|回复)|(?:没有|无|缺少).{0,35}(?:回答|答复|回复)(?:通道|渠道|入口)/)
      expect(output.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(f.ask).not.toHaveBeenCalled()
    },
  )

  it('answers a valid correlated question once despite delivery during and after its prompt', async () => {
    const gate = Promise.withResolvers<typeof hostAnswer>()
    const f = fixture(), { chunks } = await f.begin()
    f.ask.mockReturnValueOnce(gate.promise).mockResolvedValue(hostAnswer)
    const params = question(true)
    f.send('first', questionMethod, params)
    const call = toolCard(await chunks)
    const waiting = f.session.waitForTool(call, noApproval, signal())
    void waiting.catch(() => {})
    try {
      await until(() => expect(f.ask).toHaveBeenCalledOnce())
      f.send('first', questionMethod, params)
      expect(f.replies('first')).toEqual([])
      gate.resolve(hostAnswer)
      expect(await waiting).toMatchObject({ isError: false })
      f.send('first', questionMethod, params)
      // A distinct ID taking the same flow proves replay did not wedge the question channel.
      f.send('second', questionMethod, params)
      const second = toolCard(await f.step())
      expect(second).not.toBe(call)
      expect(await f.session.waitForTool(second, noApproval, signal())).toMatchObject({ isError: false })
      expect(f.ask).toHaveBeenCalledTimes(2)
      expect(f.replies('first')).toEqual([{ id: 'first', result: nativeAnswer }])
      expect(f.replies('second')).toEqual([{ id: 'second', result: nativeAnswer }])
    } finally {
      f.finish()
      gate.resolve(hostAnswer)
    }
  })

  it.each([[root, child.threadId], [child, root.threadId]])(
    'keeps the pending %j question when another thread reports the same resolved ID', async (identity, otherThread) => {
      const gate = Promise.withResolvers<typeof hostAnswer>()
      const f = fixture({ child: true }), { chunks } = await f.begin()
      let promptSignal: AbortSignal | undefined
      f.ask.mockImplementation((_questions, abort) => { promptSignal = abort; return gate.promise })
      f.send(17, questionMethod, question(false, identity))
      const waiting = f.session.waitForTool(toolCard(await chunks), noApproval, signal())
      void waiting.catch(() => {})
      try {
        await until(() => expect(f.ask).toHaveBeenCalledOnce())
        f.resolved(17, otherThread)
        expect(promptSignal?.aborted).toBe(false)
        expect(f.replies(17)).toEqual([])
        gate.resolve(hostAnswer)
        expect(await waiting).toMatchObject({ isError: false })
        expect(f.replies(17)).toEqual([{ id: 17, result: nativeAnswer }])
      } finally {
        f.finish()
        gate.resolve(hostAnswer)
      }
    },
  )

  it('Q03: settles an open nonblocking question on native resolution without delivering a late answer', async () => {
    const gate = Promise.withResolvers<typeof hostAnswer>()
    const f = fixture(), { chunks } = await f.begin()
    let promptSignal: AbortSignal | undefined
    f.ask.mockImplementation((_questions, abort) => { promptSignal = abort; return gate.promise })
    f.send('asked', questionMethod, question(false))
    const wait = f.session.waitForTool(toolCard(await chunks), noApproval, signal())
    const settled = vi.fn()
    void wait.then(settled, error => settled({ isError: true, error }))
    try {
      await until(() => expect(f.ask).toHaveBeenCalledOnce())
      f.resolved('asked')
      await until(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining({ isError: true })))
      expect(promptSignal?.aborted).toBe(true)
    } finally {
      f.finish()
      gate.resolve(hostAnswer)
      await wait.catch(() => undefined)
    }
    expect(f.replies('asked')).toEqual([])
  })

  it('does not send a second response when the user stops an active prompt and a late approval arrives', async () => {
    const gate = Promise.withResolvers<'allowed-once'>()
    const f = fixture(), { chunks } = await f.begin()
    f.send('stopped', approvalMethod, approval)
    const ask = vi.fn(() => gate.promise)
    const waiting = f.session.waitForTool(toolCard(await chunks), ask, signal())
    void waiting.catch(() => {})
    try {
      await until(() => expect(ask).toHaveBeenCalledOnce())
      f.session.abandonTurn()
      await until(() => refused(f.replies('stopped'), 'stopped'))
      f.resolved('stopped')
      f.send('stopped', approvalMethod, approval)
      f.finish('interrupted')
      gate.resolve('allowed-once')
      const outcome = await waiting.catch(error => ({ isError: true, error }))
      expect(outcome.isError).toBe(true)
      refused(f.replies('stopped'), 'stopped')
      expect(ask).toHaveBeenCalledOnce()
    } finally {
      f.finish('interrupted')
      gate.resolve('allowed-once')
    }
  })

  it.each(['permission shrink', 'DSH Agent replacement', 'child turn replacement'] as const)(
    'refuses a delayed approval after %s', async change => {
      const gate = Promise.withResolvers<'allowed-once'>()
      let owned = true
      const f = fixture({ child: change === 'child turn replacement', isCurrent: () => owned })
      const { chunks } = await f.begin()
      const params = change === 'child turn replacement' ? { ...approval, ...child } : approval
      f.send('pending-approval', approvalMethod, params)
      const ask = vi.fn(() => gate.promise)
      const waiting = f.session.waitForTool(toolCard(await chunks), ask, signal())
      void waiting.catch(() => {})
      try {
        await until(() => expect(ask).toHaveBeenCalledOnce())
        expect(f.replies('pending-approval')).toEqual([])
        if (change === 'permission shrink') f.shrink()
        else if (change === 'DSH Agent replacement') owned = false
        else {
          f.emit('turn/completed', { threadId: child.threadId, turn: { id: child.turnId, status: 'completed' } })
          f.emit('turn/started', { threadId: child.threadId, turn: { id: 'replacement-turn', status: 'inProgress' } })
        }
        gate.resolve('allowed-once')
        expect(await waiting).toMatchObject({ isError: true })
        refused(f.replies('pending-approval'), 'pending-approval')
        expect(ask).toHaveBeenCalledOnce()
      } finally {
        f.finish()
        gate.resolve('allowed-once')
      }
    },
  )

  it.each(['completed', 'failed', 'secret'] as const)(
    'refuses the earlier, separate approval when the same native item becomes %s', async status => {
      const gate = Promise.withResolvers<'allowed-once'>()
      const f = fixture(), { chunks } = await f.begin()
      const requestId = 'approval-before-tool'
      const hidden = 'PRIVATE-FIXTURE-OUTPUT'
      f.send(requestId, approvalMethod, approval)
      const approvalCard = toolCard(await chunks)
      const ask = vi.fn(() => gate.promise)
      const waiting = f.session.waitForTool(approvalCard, ask, signal())
      void waiting.catch(() => {})
      try {
        await until(() => expect(ask).toHaveBeenCalledOnce())
        expect(f.replies(requestId)).toEqual([])
        if (status === 'secret') {
          // Changing visibility alone invalidates the authorization, even before completion.
          f.item('started', { ...command, isSecret: true, command: hidden })
        } else if (status === 'completed') {
          f.item('completed', commandDone)
        } else {
          f.item('completed', { ...command, status: 'failed', exitCode: 1, aggregatedOutput: 'fixture failed' })
        }
        const executionChunks = await f.step()
        const executionCard = toolCard(executionChunks)
        expect(executionCard).not.toBe(approvalCard)

        gate.resolve('allowed-once')
        const outcome = await waiting
        refused(f.replies(requestId), requestId)
        expect(outcome).toMatchObject({ isError: true })
        expect(ask).toHaveBeenCalledOnce()

        if (status === 'secret') {
          f.item('completed', { ...commandDone, aggregatedOutput: hidden })
        }
        const actual = await f.session.waitForTool(executionCard, noApproval, signal())
        if (status === 'secret') {
          expect(JSON.stringify(executionChunks)).not.toContain(hidden)
          expect(actual.text).not.toContain(hidden)
          expect(actual.isError).toBe(false)
          expect(actual.text).toMatch(/未展示|秘密|敏感|隐藏|脱敏|省略|隐去/)
        } else {
          expect(actual).toEqual(status === 'completed'
            ? { text: 'fixture completed', isError: false }
            : { text: 'fixture failed', isError: true })
        }
        f.finish()
        expect((await f.step()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        refused(f.replies(requestId), requestId)
      } finally {
        gate.resolve('allowed-once')
        f.finish()
      }
    },
  )

  it('settles one refusal when an unsupported method conflicts with a still-pending request ID', async () => {
    const gate = Promise.withResolvers<'allowed-once'>()
    const f = fixture(), { chunks } = await f.begin()
    const requestId = 'fixture-conflict'
    f.send(requestId, approvalMethod, approval)
    const ask = vi.fn(() => gate.promise)
    const waiting = f.session.waitForTool(toolCard(await chunks), ask, signal())
    void waiting.catch(() => {})
    try {
      await until(() => expect(ask).toHaveBeenCalledOnce())
      expect(f.replies(requestId)).toEqual([])
      f.send(requestId, 'fixture/unsupported', {})
      gate.resolve('allowed-once')
      const outcome = await waiting
      const replies = f.replies(requestId)
      expect(replies, JSON.stringify(replies)).toHaveLength(1)
      refused(replies, requestId)
      expect(outcome).toMatchObject({ isError: true })
      expect(ask).toHaveBeenCalledOnce()
    } finally {
      gate.resolve('allowed-once')
      f.finish()
    }
  })

  describe('file approval is scoped to the observed patch', () => {
    const method = 'item/fileChange/requestApproval'
    const patchMethod = 'item/fileChange/patchUpdated'
    const itemId = 'fixture-file-change'
    // Codex v2 FileUpdateChange.kind is a tagged object; a move is an update.
    const changes = [
      { path: '/fixture/new-note.txt', kind: { type: 'add' }, diff: 'new note\n' },
      { path: '/fixture/move-from.txt', kind: { type: 'update', move_path: '/fixture/move-to.txt' },
        diff: '@@ -1 +1 @@\n-before move\n+after move\n' },
    ]
    const file = { type: 'fileChange', id: itemId, changes, status: 'inProgress' }
    const params = { ...root, itemId, startedAtMs: 123, reason: 'Apply fixture patch', grantRoot: null }

    it.each(['no item event', 'patch notification only'] as const)('denies %s without opening an approval card', async evidence => {
      const f = fixture(), { chunks } = await f.begin()
      if (evidence === 'patch notification only') f.emit(patchMethod, { ...root, itemId, changes })
      f.send('unproven', method, params)
      f.send('unproven', method, params)
      const beforeTurnEnd = f.replies('unproven')
      f.finish()
      const output = await chunks
      expect(output.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(output.some(c => c.type === 'block-end' && c.block.type === 'tool-call')).toBe(false)
      refused(beforeTurnEnd, 'unproven')
      refused(f.replies('unproven'), 'unproven')
    })

    it('does not offer a session-root grant even with a valid started file item', async () => {
      const f = fixture(), { chunks } = await f.begin()
      f.item('started', file)
      const card = toolCard(await chunks)
      const grant = { ...params, grantRoot: '/fixture' }
      f.send('root-grant', method, grant)
      const ask = vi.fn(async () => 'allowed-once' as const)
      const waiting = f.session.waitForTool(card, ask, signal())
      void waiting.catch(() => {})
      try {
        await until(() => expect(f.replies('root-grant')).toHaveLength(1))
        refused(f.replies('root-grant'), 'root-grant')
        expect(ask).not.toHaveBeenCalled()
        f.send('root-grant', method, grant)
        f.item('completed', { ...file, status: 'declined' })
        await waiting
        f.finish()
        expect((await f.step()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        refused(f.replies('root-grant'), 'root-grant')
      } finally { f.finish() }
    })

    it('permits a single approval after showing all named files including both sides of a move', async () => {
      const f = fixture(), { chunks } = await f.begin()
      const gate = Promise.withResolvers<'allowed-once'>()
      f.item('started', file)
      const card = toolCard(await chunks)
      f.send('exact-patch', method, params)
      const ask = vi.fn((_request: { reason: string }) => gate.promise)
      const waiting = f.session.waitForTool(card, ask, signal())
      void waiting.catch(() => {})
      try {
        await until(() => expect(ask).toHaveBeenCalledOnce())
        const reason = ask.mock.calls[0]![0].reason
        expect(f.replies('exact-patch')).toEqual([])
        for (const name of ['new-note.txt', 'move-from.txt', 'move-to.txt']) expect(reason).toContain(name)
        f.send('exact-patch', method, params)
        gate.resolve('allowed-once')
        await until(() => expect(f.replies('exact-patch')).toEqual([{ id: 'exact-patch', result: { decision: 'accept' } }]))
        f.send('exact-patch', method, params)
        f.item('completed', { ...file, status: 'completed' })
        expect(await waiting).toMatchObject({ isError: false })
        f.finish()
        expect((await f.step()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        expect(ask).toHaveBeenCalledOnce()
        expect(f.replies('exact-patch')).toEqual([{ id: 'exact-patch', result: { decision: 'accept' } }])
      } finally {
        gate.resolve('allowed-once')
        f.finish()
      }
    })

    it.each(['target path', 'same path with different diff', 'completion'] as const)('denies a late approval after %s changes the approved item', async change => {
      const f = fixture(), { chunks } = await f.begin()
      const gate = Promise.withResolvers<'allowed-once'>()
      f.item('started', file)
      const card = toolCard(await chunks)
      f.send('pending-file', method, params)
      const ask = vi.fn(() => gate.promise)
      const waiting = f.session.waitForTool(card, ask, signal())
      void waiting.catch(() => {})
      try {
        await until(() => expect(ask).toHaveBeenCalledOnce())
        expect(f.replies('pending-file')).toEqual([])
        if (change === 'completion') f.item('completed', { ...file, status: 'completed' })
        else {
          const edited = changes.map((entry, index) => index !== 0 ? entry : change === 'target path'
            ? { ...entry, path: '/fixture/replacement-note.txt' }
            : { ...entry, diff: 'replacement note\n' })
          f.emit(patchMethod, { ...root, itemId, changes: edited })
        }
        gate.resolve('allowed-once')
        await until(() => expect(f.replies('pending-file')).toHaveLength(1))
        refused(f.replies('pending-file'), 'pending-file')
        f.send('pending-file', method, params)
        if (change !== 'completion') f.item('completed', { ...file, status: 'declined' })
        expect(await waiting).toMatchObject({ isError: change !== 'completion' })
        f.finish()
        expect((await f.step()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        refused(f.replies('pending-file'), 'pending-file')
        expect(ask).toHaveBeenCalledOnce()
      } finally {
        gate.resolve('allowed-once')
        f.finish()
      }
    })
  })

  it('Q04: receives a real command result before the unrelated nonblocking question is answered', async () => {
    const gate = Promise.withResolvers<typeof hostAnswer>()
    const f = fixture(), { chunks } = await f.begin()
    f.ask.mockReturnValue(gate.promise)
    f.item('started', command)
    const call = toolCard(await chunks)
    f.send('unrelated', questionMethod, question(false))
    const wait = f.session.waitForTool(call, noApproval, signal())
    const observed = vi.fn()
    void wait.then(observed, error => observed({ error }))
    try {
      f.item('completed', commandDone)
      await until(() => expect(observed).toHaveBeenCalledWith({ text: 'fixture completed', isError: false }))
      expect(f.ask).not.toHaveBeenCalled()
    } finally {
      f.resolved('unrelated')
      gate.resolve(hostAnswer)
      f.finish()
      await wait.catch(() => undefined)
    }
    expect(f.replies('unrelated')).toEqual([])
  })

  it.each([['Q05', false, 9], ['W03', true, 'q1']] as const)(
    '%s: a resolved unconsumed request cannot cause an empty reply at turn end', async (_name, wire, id) => {
      const f = fixture({ wire }), { chunks } = await f.begin()
      f.item('started', command)
      const call = toolCard(await chunks)
      f.item('completed', commandDone)
      f.send(id, questionMethod, question(false))
      f.resolved(id)
      f.finish()
      expect(await f.session.waitForTool(call, noApproval, signal())).toEqual({ text: 'fixture completed', isError: false })
      // The genuine result and terminal notification are processing barriers, not sleeps.
      let final = await f.step()
      if (final.some(c => c.type === 'block-end' && c.block.type === 'tool-call')) {
        expect(await f.session.waitForTool(toolCard(final), noApproval, signal())).toMatchObject({ isError: true })
        final = await f.step()
      }
      expect(final.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(f.ask).not.toHaveBeenCalled()
      expect(f.replies(id)).toEqual([])
    },
  )
})
