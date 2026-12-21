import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AppServer, ServerHandlers } from '../src/app-server.ts'
import { CodexSession, type StepRequest } from '../src/codex-session.ts'
import { codexCommand } from '../src/commands.ts'
import { initialNativeState, type NativeState } from '../src/native-state.ts'
import { nativeReplayState } from '../src/request-input.ts'

const parent = 'native-parent', child = 'native-child'
const parentOwner = 'dsh-parent', childOwner = 'dsh-branch'
const early = 'selected-turn', late = 'later-turn'
const privateText = 'PARENT_LATER_ASSISTANT_MESSAGE'
const parentGoal = {
  threadId: parent, objective: 'PARENT_LATER_GOAL', status: 'paused',
  tokenBudget: 100, tokensUsed: 4, timeUsedSeconds: 1, createdAt: 1, updatedAt: 2,
} satisfies NonNullable<NativeState['goal']>

const reply = { role: 'assistant', content: [], source: {
  provider: 'codex', replayState: nativeReplayState(parent, parentOwner, early),
} } as unknown as RequestMessage

function request(messages: RequestMessage[] = [], input?: string): StepRequest {
  const currentTurnMessageIds = new Set<string>()
  if (input) {
    currentTurnMessageIds.add(input)
    messages = [...messages, { id: input, role: 'user', content: [{ type: 'text', text: input }],
      source: { kind: 'user' } } as unknown as RequestMessage]
  }
  return { model: 'default', messages, currentTurnMessageIds }
}
async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
const observe = (f: ReturnType<typeof fixture>, input: StepRequest) => collect(f.session.stream(input)).then(
  chunks => ({ accepted: true as const, chunks }),
  (error: unknown) => ({ accepted: false as const, error }),
)

function historyTurn(id: string, status: 'completed' | 'inProgress' = 'completed') {
  return { id, status, error: null, startedAt: 1, completedAt: status === 'completed' ? 2 : null,
    durationMs: status === 'completed' ? 1_000 : null, itemsView: 'full', clientTurnId: null, rootTurnId: null, metadata: null,
    items: [{ id: `message-${id}`, type: 'agentMessage', text: id === late ? privateText : 'SELECTED_ASSISTANT_MESSAGE', phase: 'final_answer' }] }
}
type ForkCase = { id: string; forkedFromId: string | null; history: readonly ReturnType<typeof historyTurn>[] }
const validFork: ForkCase = { id: child, forkedFromId: parent, history: [historyTurn(early)] }

class FakeServer implements AppServer {
  readonly calls: { method: string; params: Record<string, unknown> }[] = []
  closed = false
  private turnCounter = 0
  constructor(private readonly handlers: ServerHandlers, private readonly fork: ForkCase) {}

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params })
    const threadId = params.threadId
    const history = threadId === child ? this.fork.history
      : threadId === parent ? [historyTurn(early), historyTurn(late)]
        : threadId === 'parent-agent' ? [historyTurn('agent-turn')] : []
    switch (method) {
      case 'initialize': return {}
      case 'account/read': return { account: null, requiresOpenaiAuth: false }
      case 'windowsSandbox/readiness': return { status: 'ready' }
      case 'model/list':
      case 'thread/list': return { data: [], nextCursor: null }
      case 'thread/start': return { thread: { id: 'native-unexpected-new-thread' } }
      case 'thread/resume': return { thread: { id: threadId, turns: params.excludeTurns ? [] : history } }
      case 'thread/fork': return { thread: { id: this.fork.id, forkedFromId: this.fork.forkedFromId,
        parentThreadId: null, turns: params.excludeTurns ? [] : this.fork.history } }
      case 'thread/read': return { thread: { id: threadId, status: { type: 'idle' },
        parentThreadId: threadId === 'parent-agent' ? parent : null,
        forkedFromId: threadId === child ? this.fork.forkedFromId : null,
        turns: params.includeTurns ? history : [] } }
      case 'thread/turns/list': {
        const turns = params.sortDirection === 'asc' ? history : history.toReversed()
        const limit = typeof params.limit === 'number' ? params.limit : turns.length
        return { data: turns.slice(0, limit).map(turn => params.itemsView === 'notLoaded'
          ? { ...turn, items: [], itemsView: 'notLoaded' } : turn),
        nextCursor: turns.length > limit ? 'older-page' : null, backwardsCursor: null }
      }
      case 'thread/goal/get': return { goal: threadId === parent ? parentGoal : null }
      case 'thread/settings/update': return {} // An unsafe execute would succeed and queue a DSH followup.
      case 'turn/start': {
        const id = `new-turn-${++this.turnCounter}`
        setImmediate(() => this.handlers.notification({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed' } } }))
        return { turn: { id } }
      }
      default: throw new Error(`Unexpected fake app-server method: ${method}`)
    }
  }
  for(method: string) { return this.calls.filter(call => call.method === method).map(call => call.params) }
  notify(): void {}
  respond(): void {}
  reject(): void {}
  async close(): Promise<void> { this.closed = true }
}

const sessions: CodexSession[] = []
afterEach(async () => { for (const session of sessions.splice(0)) await session.dispose() })
function fixture(owner: string, state: NativeState, fork = validFork) {
  let server!: FakeServer
  const published: NativeState[] = []
  const session = new CodexSession({
    dshSessionId: owner, provider: 'codex', nativeState: state, cwd: '/fixture', after: Promise.resolve(),
    sentMessageIds: new Set(), cancelGraceMs: 100,
    publishNativeState: next => published.push(structuredClone(next)),
    startServer: handlers => (server = new FakeServer(handlers, fork)),
    policy: () => ({}), readImage: async () => new Uint8Array(),
    onModels: () => {}, onContextWindow: () => {}, askQuestion: async () => undefined, warn: () => {},
  })
  sessions.push(session)
  return { session, server: () => server, published }
}

function storedParent(owner?: string): NativeState {
  return { ...initialNativeState(), threadId: parent, turnId: late, dshSessionId: owner }
}
function expectNoAdmission(f: ReturnType<typeof fixture>) {
  const calls = f.server()?.calls ?? [] // A missing owner may be rejected before opening a connection.
  expect.soft(calls.filter(({ method }) => ['thread/start', 'thread/resume', 'turn/start', 'turn/steer'].includes(method))).toEqual([])
  expect.soft(f.session.checkpoint?.dshSessionId).not.toBe(childOwner)
  expect.soft(f.published.some(state => state.dshSessionId === childOwner)).toBe(false)
}
function expectForkRequest(server: FakeServer) {
  expect(server.for('thread/fork')).toEqual([expect.objectContaining({ threadId: parent, lastTurnId: early })])
  expect(server.for('thread/fork')[0]?.deferGoalContinuation).not.toBe(true)
}

describe('Codex session fork ownership and native history boundary', () => {
  it('rejects a legacy thread without an owner instead of claiming it', async () => {
    const f = fixture(childOwner, storedParent())
    const result = await observe(f, request([], 'new branch input'))
    expect.soft(result).toMatchObject({ accepted: false })
    if (!result.accepted) expect(String(result.error)).toMatch(/归属|所有者|旧记录|核验|owner|ownership/i)
    expect.soft(f.server()?.for('thread/fork') ?? []).toEqual([])
    expect.soft(f.session.state.dshSessionId).toBeUndefined()
    expectNoAdmission(f)
  })

  it.each([
    ['returns the parent ID', { ...validFork, id: parent }],
    ['names a different source thread', { ...validFork, forkedFromId: 'different-native-parent' }],
    ['does not prove its source thread', { ...validFork, forkedFromId: null }],
    ['contains a turn after the selected assistant message', { ...validFork, history: [historyTurn(early), historyTurn(late)] }],
    ['does not prove the selected turn exists', { ...validFork, history: [] }],
    ['leaves the selected turn in progress', { ...validFork, history: [historyTurn(early, 'inProgress')] }],
  ] as const)('rejects a fork that %s before submitting or publishing it', async (_label, fork) => {
    const f = fixture(childOwner, storedParent(parentOwner), fork)
    const result = await observe(f, request([reply], 'new branch input'))
    expect.soft(result).toMatchObject({ accepted: false })
    if (!result.accepted) expect(String(result.error)).toMatch(/父|子|分[叉支]|边界|历史|回合|fork|parent|child|history|turn/i)
    expectForkRequest(f.server())
    expectNoAdmission(f)
  })

  it('admits the earlier boundary but discards the later parent plan, goal, steering and progress', async () => {
    const state: NativeState = {
      ...storedParent(parentOwner),
      mode: { selected: 'plan', explicit: true, capability: 'supported' },
      plan: { turnId: late, steps: [{ step: 'do not execute from branch', status: 'pending' }], text: 'PARENT_LATER_PLAN', final: true },
      steering: { id: 'later-steering', turnId: late, text: 'PARENT_LATER_STEERING', status: 'accepted' },
      goal: parentGoal, hostGoal: { id: 'parent-host-goal', revision: 2, objective: 'PARENT_LATER_HOST_GOAL', nativeCreatedAt: 1 },
      agents: { 'parent-agent': { threadId: 'parent-agent', parentThreadId: parent, status: 'completed' } },
      tools: { output: { threadId: parent, turnId: late, itemId: 'later-tool', type: 'commandExecution', status: 'completed',
        output: 'PARENT_LATER_OUTPUT', messages: [], truncated: false } },
      diff: { turnId: late, text: 'PARENT_LATER_DIFF', truncated: false },
    }
    const original = structuredClone(state)
    const f = fixture(childOwner, state)
    const chunks = await collect(f.session.stream(request([reply])))
    const server = f.server()
    expectForkRequest(server)
    if (server.for('thread/fork')[0]?.excludeTurns === true) {
      // 0.179.0 returns an empty inline array when excludeTurns is requested.
      const proof = server.calls.findIndex(call => call.params.threadId === child && (
        call.method === 'thread/turns/list' || (call.method === 'thread/read' && call.params.includeTurns === true)))
      expect.soft(proof).toBeGreaterThan(server.calls.findIndex(call => call.method === 'thread/fork'))
    }
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'finish', replayState: nativeReplayState(child, childOwner, early) }))
    expect.soft(f.session.state).toMatchObject({ threadId: child, turnId: early, dshSessionId: childOwner,
      plan: { final: false, text: '', steps: [] }, goal: null, hostGoal: null, agents: {}, tools: {} })
    expect.soft(f.session.state.steering).toBeUndefined()
    expect.soft(f.session.state.diff).toBeUndefined()
    expect.soft(f.published.filter(next => next.dshSessionId === childOwner).some(next => next.plan.final || next.goal || next.hostGoal)).toBe(false)
    expect.soft(JSON.stringify(chunks)).not.toContain(privateText)

    const followup = vi.fn()
    const agent = { status: 'idle', model: { current: () => ({ provider: 'codex', model: 'default' }) }, followup } as unknown as Agent
    const command = codexCommand({ state: () => f.session.state, resolve: () => f.session, rename: () => '' })
    const result = await command.handler({ agent, rawInput: 'execute', signal: new AbortController().signal,
      attachments: [] } as unknown as CommandInvocation)
    expect.soft(result).toMatchObject({ kind: 'error', text: expect.stringMatching(/plan|计划/i) })
    expect.soft(followup).not.toHaveBeenCalled()
    expect.soft(server.calls.filter(({ method }) => ['thread/resume', 'thread/settings/update', 'turn/start', 'turn/steer',
      'thread/goal/set', 'thread/goal/clear'].includes(method))).toEqual([])

    await collect(f.session.stream(request([reply], 'explicit child input')))
    expect(server.for('turn/start')).toEqual([expect.objectContaining({
      threadId: child, input: [expect.objectContaining({ type: 'text', text: 'explicit child input' })],
    })])
    expect(state).toEqual(original)
  })

  it('allows the original owner to resume and submit to the original parent thread', async () => {
    const f = fixture(parentOwner, storedParent(parentOwner))
    const chunks = await collect(f.session.stream(request([], 'explicit parent input')))
    expect(f.server().for('thread/resume')).toEqual([expect.objectContaining({ threadId: parent })])
    expect(f.server().for('thread/fork')).toEqual([])
    expect(f.server().for('turn/start')).toEqual([expect.objectContaining({
      threadId: parent, input: [expect.objectContaining({ type: 'text', text: 'explicit parent input' })],
    })])
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'finish', replayState: nativeReplayState(parent, parentOwner, 'new-turn-1') }))
  })
})
