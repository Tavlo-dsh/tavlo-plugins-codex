/**
 * Reads what Codex still needs from a DSH model request. Codex keeps its own
 * conversation, so only new user input and the native session id matter here.
 * Selection rules follow dsh-ccgui, which proved them against DSH's turn model.
 * @module tavlo-plugins-codex/request-input
 */

import { isDeepStrictEqual } from 'node:util'
import type { ReplayEnvelope, RequestMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-goal'
import type { HostGoalRound } from './host-goal.ts'

/** Reference to an image in DSH's attachment store. */
export interface ImageRef {
  readonly attachmentId: string
  readonly mediaType: string
  /** Exact encoded byte length, required by the attachment store for integrity checks. */
  readonly bytes: number
  /** Intrinsic image width in pixels. */
  readonly width: number
  /** Intrinsic image height in pixels. */
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

/** One block of user input, before images are read. */
export type InputBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly ref: ImageRef }

type OmittedInputKind = 'audio' | 'file' | 'image' | 'other'

/** User input Codex has not received yet. */
export interface UserInput {
  readonly ids: readonly string[]
  readonly blocks: readonly InputBlock[]
  /** Kinds not sent to Codex; the stream reports them without exposing attachment details. */
  readonly omitted?: readonly OmittedInputKind[]
  readonly goalRound?: HostGoalRound
}

/**
 * Sources forwarded directly. Host-authorized goal rounds are checked separately;
 * other user-role reminders must not start native turns on their own.
 */
const FORWARDED_KINDS: ReadonlySet<string> = new Set(['user', 'schedule'])

/** DSH's note about a schedule edit: same source kind as a real reminder, needs no action. */
const SCHEDULE_NOTICE_PREFIX = '[SCHEDULE CHANGE]'

function messagesAfterLastReply(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  const lastReply = messages.findLastIndex((message) => message.role === 'assistant' || message.role === 'tool')
  return messages.slice(lastReply + 1)
}

function imageRefOf(attachment: unknown): ImageRef | undefined {
  if (typeof attachment !== 'object' || attachment === null) return undefined
  const { attachmentId, mediaType, bytes, width, height } = attachment as Record<string, unknown>
  if (
    typeof attachmentId !== 'string' ||
    typeof mediaType !== 'string' ||
    !Number.isSafeInteger(bytes) ||
    (bytes as number) < 0 ||
    !Number.isSafeInteger(width) ||
    (width as number) <= 0 ||
    !Number.isSafeInteger(height) ||
    (height as number) <= 0
  ) {
    return undefined
  }
  // Keep the host-created reference object intact. The attachment service verifies
  // every metadata field against the stored bytes, so rebuilding it from only the
  // id and media type makes an otherwise valid image fail as corrupt.
  return attachment as ImageRef
}

function omittedKind(type: string): OmittedInputKind {
  return type === 'audio' || type === 'file' || type === 'image' ? type : 'other'
}

function inputBlocks(message: RequestMessage, omitted: Set<OmittedInputKind>): InputBlock[] {
  return message.content.flatMap((block): InputBlock[] => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }]
    if (block.type === 'image') {
      const ref = imageRefOf(block.attachment)
      if (ref !== undefined) return [{ type: 'image', ref }]
    }
    omitted.add(omittedKind(block.type))
    return []
  })
}

function isScheduleNotice(message: RequestMessage): boolean {
  const [first] = message.content
  return first?.type === 'text' && first.text.startsWith(SCHEDULE_NOTICE_PREFIX)
}

function isInputSource(message: RequestMessage): boolean {
  // Producers extend this union; compare it as a plain string.
  const kind: string | undefined = message.source?.kind
  if (kind === 'schedule' && isScheduleNotice(message)) return false
  return kind === undefined || kind === 'goal' || FORWARDED_KINDS.has(kind)
}

/**
 * Collect the user input still owed to Codex: messages after the last assistant or
 * tool message, from the current turn, not sent yet. A tail ending in a tool result
 * yields nothing, which is how a continuation step is told apart from a new prompt.
 * @param messages - the derived request history.
 * @param seen - ids already sent.
 * @param currentTurn - ids of the user messages in the open DSH turn.
 * @param acceptsGoal - validates the current host-owned goal revision and admitted round.
 * @throws If a candidate lacks durable identity or distinct representations conflict.
 */
export function unseenUserInput(
  messages: readonly RequestMessage[],
  seen: ReadonlySet<string>,
  currentTurn: ReadonlySet<string>,
  acceptsGoal: (round: HostGoalRound) => boolean = () => false,
): UserInput {
  const candidates = new Map<string, RequestMessage>()
  for (const message of messagesAfterLastReply(messages)) {
    if (message.role !== 'user') continue
    const id = message.id
    if (typeof id !== 'string' || id.trim().length === 0) {
      if (isInputSource(message)) throw new Error('Codex 无法提交缺少持久消息编号的输入；请通过当前会话发送。')
      continue
    }
    if (seen.has(id) || !currentTurn.has(id)) continue
    const previous = candidates.get(id)
    if (!previous) candidates.set(id, message)
    else if (!isDeepStrictEqual(previous.source, message.source) || !isDeepStrictEqual(previous.content, message.content)) {
      throw new Error('Codex 无法提交输入：相同消息编号对应不同内容或来源；请先核查本轮消息。')
    }
  }

  const ids: string[] = []
  const blocks: InputBlock[] = []
  const omitted = new Set<OmittedInputKind>()
  let goalRound: HostGoalRound | undefined
  for (const [id, message] of candidates) {
    if (!isInputSource(message)) continue
    const source = message.source
    if (!source) throw new Error('Codex 无法提交来源不明的输入；请先核查本轮消息。')
    if (source.kind === 'goal') {
      const round = { id: source.goalId, revision: source.revision, round: source.round }
      if (!acceptsGoal(round)) continue
      goalRound ??= round
    }
    ids.push(id)
    for (const block of inputBlocks(message, omitted)) blocks.push(block)
  }
  return {
    ids,
    blocks,
    ...(omitted.size === 0 ? {} : { omitted: [...omitted] }),
    ...(goalRound === undefined ? {} : { goalRound }),
  }
}

/** What `finish.replayState` carries. */
interface NativeSession {
  readonly codexSessionId: string
  readonly dshSessionId: string
  readonly codexTurnId?: string
}

/** Envelope tying a DSH session to its Codex session. */
export function nativeReplayState(codexSessionId: string, dshSessionId: string, codexTurnId?: string,
  verified?: { operationLedgerVersion: 1; codexTurnCompleted?: true }): ReplayEnvelope {
  const response: NativeSession = { codexSessionId, dshSessionId, ...(codexTurnId === undefined ? {} : { codexTurnId }), ...verified }
  return { response }
}

function parseNative(replayState: unknown): NativeSession | undefined {
  if (typeof replayState !== 'object' || replayState === null) return undefined
  const { response } = replayState as { response?: unknown }
  if (typeof response !== 'object' || response === null) return undefined
  const { codexSessionId, dshSessionId, codexTurnId } = response as Record<string, unknown>
  return typeof codexSessionId === 'string' && codexSessionId.length > 0 && typeof dshSessionId === 'string'
    ? { codexSessionId, dshSessionId, ...(typeof codexTurnId === 'string' ? { codexTurnId } : {}) }
    : undefined
}

/**
 * Find the Codex session to resume, from the latest assistant message. The owner check
 * keeps a fork (which inherits its parent's messages under a new id) from writing into
 * the parent's Codex session; the provider check skips other routes' replay state.
 */
export function readNativeSession(
  messages: readonly RequestMessage[],
  dshSessionId: string,
  provider: string,
): string | undefined {
  const latest = messages.findLast((message) => message.role === 'assistant')
  if (latest === undefined || latest.role !== 'assistant') return undefined
  const source: unknown = latest.source
  if (typeof source !== 'object' || source === null) return undefined
  const { provider: owner, replayState } = source as { provider?: unknown; replayState?: unknown }
  if (owner !== provider) return undefined
  const native = parseNative(replayState)
  return native?.dshSessionId === dshSessionId ? native.codexSessionId : undefined
}

/** A fork uses the inherited native turn boundary, never appends to the parent's thread. */
export function readNativeReplay(messages: readonly RequestMessage[], provider: string): NativeSession | undefined {
  const latest = messages.findLast(message => message.role === 'assistant')
  if (latest?.role !== 'assistant') return undefined
  const source = latest.source as { provider?: unknown; replayState?: unknown } | undefined
  return source?.provider === provider ? parseNative(source.replayState) : undefined
}

/** Whether the history holds replies this provider gave without a Codex session to resume. */
export function hasOrphanReplies(messages: readonly RequestMessage[], provider: string): boolean {
  return messages.some((message) => {
    if (message.role !== 'assistant') return false
    const source: unknown = message.source
    return typeof source === 'object' && source !== null && (source as { provider?: unknown }).provider === provider
  })
}
