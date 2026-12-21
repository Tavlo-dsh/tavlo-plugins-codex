/** Read-only, on-demand evidence from the exact live Session, never the derived request history. */
import { isDeepStrictEqual } from 'node:util'
import { assembleAssistantStream, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { PROVIDER } from './constants.ts'
import { matchInputContent, type InputContentProjection } from './content-evidence.ts'

type Reply = { threadId: string; turnId?: string }
type UserEvent = SessionEvent<'user/message'>
interface InterruptedTurn {
  readonly previousTurnId?: string
  readonly seq: number
  readonly inputs: readonly { readonly id: string; readonly seq: number }[]
  readonly threadId?: string
  readonly turnId?: string
}
interface History {
  header: Session['header']
  cut: number
  end: number
  turn?: { number: number; start: number; interrupted?: boolean; reply?: Reply; completed?: boolean; previousTurnId?: string }
  lastLedgerTurn?: string
  latestStart?: number
  own?: Reply
  parent?: Reply & { owner: string; completed: boolean }
  interruptions: InterruptedTurn[]
  requireExisting: boolean
  seen: Set<string>
  users: Map<string, UserEvent>
}

export interface SessionEvidence {
  readonly own?: Readonly<Reply>
  /** Constraints on existing receipts, never a completed reply or a usable fork boundary. */
  readonly interruptions: readonly InterruptedTurn[]
  readonly fork?: { readonly threadId: string; readonly lastTurnId: string; readonly inheritedEventCount: number }
  readonly parentSessionId?: string
  readonly requireExisting: boolean
  readonly openTurnStartSeq: number | null
  readonly latestStart?: number
  readonly currentTurnMessageIds: ReadonlySet<string>
  /** Re-check immediately after async work; any new event requires a fresh read. */
  assertCurrent(): void
}

// An immutable Session prefix can only grow. Do not share a cursor across equal IDs,
// publish a partial scan, copy message bodies, or keep closed turns' event references.
const prefixes = new WeakMap<Session, History>()
const checked = new WeakMap<SessionEvidence, History>()
const pageSize = 256, maxPages = 256, maxUsers = 65_536, readBudgetMs = 10_000
const conflict = 'Codex 会话历史缺失或冲突，不能安全恢复，请核查原会话。'
const invalidFork = '无法核实 Codex 分支来源或切点对应的原生完成轮，已阻止分支。'
const stale = 'Codex 会话、日志或当前轮已变化，请重新核查。'
const invalidInput = '无法核实 Codex 本轮输入的消息号、来源或内容，已阻止提交。'
const capacity = 'Codex 会话证据超出安全读取范围，请先核查原会话。'
function requireProof(condition: unknown, message = conflict): asserts condition {
  if (!condition) throw new Error(message)
}
function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function interruptedInputs(users: Map<string, UserEvent>): InterruptedTurn['inputs'] {
  const inputs = []
  for (const [id, { data, seq }] of users) {
    const kind: string = data.source.kind, first = data.content[0]
    if (kind !== 'user' && kind !== 'schedule' && kind !== 'goal' ||
        kind === 'schedule' && first?.type === 'text' && first.text.startsWith('[SCHEDULE CHANGE]')) continue
    requireProof(data.role === 'user')
    inputs.push(Object.freeze({ id, seq }))
  }
  requireProof(inputs.length > 0)
  return Object.freeze(inputs)
}

function observeReply(history: History, event: SessionEvent<'assistant/message'>, inherited: boolean): void {
  const { message, stream, interrupted, turn } = event.data
  const { source } = message
  if (source.provider !== PROVIDER || 'purpose' in source && source.purpose !== undefined) return
  requireProof(source.kind === 'model' && message.role === 'assistant' && event.surfaceOp === 'append' && history.turn && history.turn.number === turn)
  const replay = source.replayState
  const last = stream.at(-1)
  const finish = last?.type === 'chunk' && last.chunk.type === 'finish' ? last.chunk : undefined
  const earlierFinish = stream.some((item, index) => index < stream.length - 1 && item.type === 'chunk' && item.chunk.type === 'finish')
  if (interrupted === true) {
    // The host may abort before the first finish, or just after receiving one.
    // Neither case completes this host turn. Never discard contradictory raw metadata.
    const error = inherited ? invalidFork : conflict
    requireProof(!history.turn.completed, error)
    requireProof(!earlierFinish && (replay === undefined ? !finish : !!finish && isDeepStrictEqual(finish.replayState, replay)), error)
    try {
      requireProof(message.content.length && isDeepStrictEqual(assembleAssistantStream(stream).interruptedBlocks(), message.content), error)
    } catch { throw new Error(error) }
    history.turn = { ...history.turn, interrupted: true }
    if (!inherited) {
      requireProof(history.turn.start >= history.cut)
      history.requireExisting = true
      if (replay === undefined) {
        history.interruptions.push(Object.freeze({ seq: event.seq, inputs: interruptedInputs(history.users),
          threadId: history.own?.threadId, turnId: history.turn.reply?.turnId, previousTurnId: history.turn.previousTurnId }))
        history.own = undefined
      }
    }
    // fold already invalidated any older inherited stop. Do not charge the child for parent receipts.
    if (replay === undefined) return
  }
  requireProof(record(replay) && record(replay.response))
  const { codexSessionId: threadId, dshSessionId: owner, codexTurnId: turnId, operationLedgerVersion, codexTurnCompleted } = replay.response
  requireProof(id(threadId) && id(owner) && (turnId === undefined || id(turnId)))
  requireProof(operationLedgerVersion === undefined || operationLedgerVersion === 1)
  requireProof(codexTurnCompleted === undefined || codexTurnCompleted === true && operationLedgerVersion === 1 && turnId !== undefined)
  const reply = { threadId, ...(turnId === undefined ? {} : { turnId }) }
  if (!inherited) {
    requireProof(owner === history.header.id && (!history.own || history.own.threadId === threadId) && history.parent?.threadId !== threadId)
    requireProof(finish?.replayState === undefined || isDeepStrictEqual(finish.replayState, replay))
    requireProof(!codexTurnCompleted || finish?.reason.kind === 'stop')
    if (interrupted === true) {
      requireProof(turnId && (!history.turn.reply?.turnId || history.turn.reply.turnId === turnId))
      history.interruptions.push(Object.freeze({ seq: event.seq, inputs: interruptedInputs(history.users), threadId, turnId, previousTurnId: history.turn.previousTurnId }))
      history.own = undefined
      return
    }
    history.turn = { ...history.turn, reply, completed: history.turn.completed || codexTurnCompleted === true }
    if (operationLedgerVersion === 1 && turnId) history.lastLedgerTurn = turnId
    history.own = reply
    history.requireExisting ||= operationLedgerVersion === 1
    return
  }
  requireProof(owner !== history.header.id && (!history.parent || history.parent.owner === owner && history.parent.threadId === threadId))
  // A mirror tool step has a turn ID too. Only the selected native stop can
  // authorize a fork. A legacy empty idle stop is not evidence of completion.
  const completed = !interrupted && finish?.reason.kind === 'stop' && isDeepStrictEqual(finish.replayState, replay)
    && !earlierFinish
    && !message.content.some(block => block.type === 'tool-call')
    && (operationLedgerVersion === 1 ? codexTurnCompleted === true : message.content.some(block => block.type === 'text' && !!block.text.trim()))
  history.parent = { ...reply, owner, completed }
}

function fold(history: History, event: SessionEvent): void {
  const inherited = event.seq < history.cut
  if (history.turn?.interrupted) {
    requireProof(event.type !== 'assistant/message' && event.type !== 'assistant/attempt' && event.type !== 'user/message' &&
      event.type !== 'step/start' && event.type !== 'tool/call' && event.type !== 'tool/result' &&
      (event.type !== 'turn/end' || event.data.reason.kind === 'aborted' || event.data.reason.kind === 'interrupted'),
    history.turn.start < history.cut ? invalidFork : conflict)
  }
  if (event.type === 'session/end-seed' && event.data.inherited) {
    requireProof(history.header.isSeeded && event.seq <= history.cut)
    // A fork of a fork must prove its immediate parent's own reply, not a grandparent's.
    if (inherited) history.parent = undefined
    return
  }
  if (inherited && history.parent?.completed && (
    event.type === 'turn/start' || event.type === 'step/start' || event.type === 'user/message' || event.type === 'assistant/message' ||
    event.type === 'assistant/attempt' || event.type === 'tool/call' || event.type === 'tool/result' ||
    event.type === 'turn/end' && event.data.reason.kind !== 'completed'
  )) history.parent.completed = false
  switch (event.type) {
    case 'turn/start':
      requireProof(!history.turn && Number.isSafeInteger(event.data.turn))
      history.turn = { number: event.data.turn, start: event.seq, previousTurnId: history.lastLedgerTurn }
      history.latestStart = event.seq
      break
    case 'turn/end':
      requireProof(history.turn && history.turn.number === event.data.turn)
      history.turn = undefined
      history.users.clear()
      break
    case 'assistant/message': observeReply(history, event, inherited); break
    case 'user/message': {
      const key = event.data.id
      requireProof(id(key) && !history.seen.has(key), invalidInput)
      requireProof(history.seen.size < maxUsers, capacity)
      history.seen.add(key)
      if (!inherited && history.turn && history.turn.start >= history.cut && event.surfaceOp === 'append') history.users.set(key, event)
      break
    }
  }
}

/** Pass () => ctx.agents.turnBoundaryOf(session).openTurnStartSeq for input and steer checks. */
export async function readSessionEvidence(
  session: Session, current: () => boolean, openTurnStartSeq?: () => number | null,
): Promise<SessionEvidence> {
  requireProof(current(), stale)
  const { id: sessionId, header, seq: end, inheritedEventCount: cut } = session
  const { createdAt, cwd, parentSession, isSeeded } = header
  const boundary = openTurnStartSeq?.()
  const assertCurrent = (): void => {
    requireProof(current() && session.header === header && session.id === sessionId && header.id === sessionId &&
      header.createdAt === createdAt && header.cwd === cwd && header.isSeeded === isSeeded && header.parentSession === parentSession &&
      session.inheritedEventCount === cut && session.seq === end && openTurnStartSeq?.() === boundary, stale)
  }
  assertCurrent()
  requireProof(id(header.id) && Number.isSafeInteger(createdAt) && createdAt >= 0 && Number.isSafeInteger(end) &&
    Number.isSafeInteger(cut) && cut >= 0 && cut <= end && header.isSeeded === (cut > 0))
  const prior = prefixes.get(session)
  requireProof(!prior || prior.header === header && prior.cut === cut && prior.end <= end, stale)
  const from = prior?.end ?? 0
  requireProof(end - from <= pageSize * maxPages, capacity)
  const history: History = prior && from === end ? prior : {
    requireExisting: false, ...prior, header, cut, end, seen: new Set(prior?.seen), users: new Map(prior?.users),
    interruptions: [...(prior?.interruptions ?? [])],
  }
  if (from < end) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Codex 会话证据读取超时，已阻止提交。')), readBudgetMs)
    })
    try {
      for (let start = from; start < end; start += pageSize) {
        const stop = Math.min(start + pageSize, end)
        const page = await Promise.race([readPage(session, start, stop), deadline])
        assertCurrent()
        requireProof(page.length === stop - start)
        for (let i = 0; i < page.length; i++) {
          const event = page[i]
          requireProof(event && event.seq === start + i)
          fold(history, event)
        }
      }
    } finally { clearTimeout(timer) }
  }
  const { parent, own, turn, requireExisting } = history
  requireProof(!turn?.interrupted, turn && turn.start < cut ? invalidFork : conflict)
  const start = turn?.start ?? null
  requireProof((start === null || start >= cut) && (!openTurnStartSeq || start === boundary), stale)
  let fork: SessionEvidence['fork']
  if (cut > 0) {
    requireProof(parent?.completed && parent.turnId && (parentSession === undefined || parentSession === parent.owner), invalidFork)
    fork = { threadId: parent.threadId, lastTurnId: parent.turnId, inheritedEventCount: cut }
  }
  assertCurrent()
  const evidence: SessionEvidence = {
    ...(own && { own: { ...own } }), ...(fork && { fork, parentSessionId: parent?.owner }), requireExisting,
    interruptions: Object.freeze(history.interruptions),
    latestStart: history.latestStart,
    openTurnStartSeq: start, currentTurnMessageIds: new Set(history.users.keys()), assertCurrent,
  }
  prefixes.set(session, history)
  if (openTurnStartSeq && start !== null) checked.set(evidence, history)
  return evidence
}

async function readPage(session: Session, start: number, stop: number): Promise<readonly SessionEvent[]> {
  try { return await session.readEvents(SessionLogOffset(start), SessionLogOffset(stop)) }
  catch { throw new Error('Codex 会话历史读取失败，不能安全恢复，请核查原会话。') }
}

function currentHistory(evidence: SessionEvidence): History {
  evidence.assertCurrent()
  const history = checked.get(evidence)
  requireProof(history, '无法核实 Codex 当前轮边界，已阻止提交。')
  return history
}

/** Verify the selected, authorized request tail against original committed messages. */
export function verifiedInputs(
  evidence: SessionEvidence, messages: readonly RequestMessage[], ids: readonly string[],
  projection?: InputContentProjection,
): { id: string; seq: number }[] {
  const { users } = currentHistory(evidence)
  const selected = new Set(ids)
  requireProof(selected.size > 0 && selected.size <= users.size, invalidInput)
  const ordered = [...selected]
  const result = new Map<string, number>()
  const lastReply = messages.findLastIndex(message => message.role === 'assistant' || message.role === 'tool')
  let previous = -1
  for (const [index, message] of messages.entries()) {
    if (index > lastReply && message.role === 'user') requireProof(id(message.id), invalidInput)
    if (!message.id || !selected.has(message.id)) continue
    const event = users.get(message.id)
    const kind: string | undefined = message.source?.kind
    requireProof(event && index > lastReply && message.role === 'user' && event.data.role === 'user' &&
      (kind === 'user' || kind === 'schedule' || kind === 'goal') && isDeepStrictEqual(message.source, event.data.source) &&
      matchInputContent(event.data.content, message.content, projection) === 'payload', invalidInput)
    const first = message.content[0]
    requireProof(!(kind === 'schedule' && first?.type === 'text' && first.text.startsWith('[SCHEDULE CHANGE]')), invalidInput)
    if (result.has(message.id)) continue
    requireProof(message.id === ordered[result.size] && event.seq > previous, invalidInput)
    previous = event.seq
    result.set(message.id, event.seq)
  }
  requireProof(result.size === selected.size, invalidInput)
  return Array.from(result, ([id, seq]) => ({ id, seq }))
}

/** False means absent throughout the checked log, never an old or conflicting journal entry. */
export function hasSteerMessage(evidence: SessionEvidence, messageId: string, text: string): boolean {
  const { seen, users } = currentHistory(evidence)
  requireProof(id(messageId) && typeof text === 'string' && !!text.trim(), invalidInput)
  if (!seen.has(messageId)) return false
  const message = users.get(messageId)?.data
  requireProof(message?.role === 'user' && isDeepStrictEqual(message.source, { kind: 'user' }) &&
    isDeepStrictEqual(message.content, [{ type: 'text', text }]), invalidInput)
  return true
}
