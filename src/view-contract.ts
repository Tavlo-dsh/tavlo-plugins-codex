/** Shared Typert wire contract. This module is also bundled into the browser. */
import { z } from 'zod'

export const viewSessionIdSchema = z.string().max(256).regex(/^[A-Za-z0-9_-]+$/)
const count = z.int().nonnegative()
const id = z.string().max(256).regex(/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/)
const tokens = z.strictObject({
  inputTokens: count, outputTokens: count, totalTokens: count,
  cacheReadTokens: count, cacheWriteTokens: count, reasoningTokens: count,
})
const file = z.strictObject({
  callId: z.string().regex(/^tavlo_[a-f0-9]{64}$/), turnId: id, truncated: z.boolean(),
  status: z.enum(['inProgress', 'waiting', 'unknown', 'conflict', 'interruptRequested',
    'completed', 'failed', 'interrupted', 'declined', 'connectionLost']),
})

// Do not derive this from a persisted state type. New state fields, including
// free-form errors, objectives and tool output, are private unless opted in here.
export const viewSummarySchema = z.strictObject({
  threadId: id.optional(), turnId: id.optional(), fastModeDefault: z.boolean().optional(),
  speed: z.strictObject({
    selected: z.enum(['inherit', 'fast', 'standard']),
    effectiveTier: z.enum(['fast', 'priority', 'standard', 'default', 'flex', 'auto', 'scale']).nullable().optional(),
    capability: z.enum(['unknown', 'supported', 'unavailable']),
  }),
  usage: z.strictObject({
    consumed: tokens, turnConsumed: tokens, nativeTotal: tokens.optional(), last: tokens.optional(),
    baseline: z.enum(['exact', 'inferred', 'reset']).optional(), contextWindow: count.positive().optional(),
    model: id.optional(), lastTurn: z.strictObject({ turnId: id, outputTokens: count, durationMs: count.positive() }).optional(),
  }),
  compaction: z.strictObject({ status: z.enum(['idle', 'requested', 'running', 'completed', 'failed']) }),
  goal: z.null(), hostGoal: z.null(), files: z.array(file).max(8).optional(),
  diff: z.strictObject({ turnId: id, text: z.literal(''), truncated: z.literal(true) }).optional(),
})
export type ViewSummary = z.infer<typeof viewSummarySchema>

/** All items are snapshots. Null explicitly selects the legacy Session projection. */
export const viewFrameSchema = z.strictObject({
  version: z.literal(1), sessionId: viewSessionIdSchema, createdAt: count,
  rev: count.positive(), view: viewSummarySchema.nullable(),
})
export type ViewFrame = z.infer<typeof viewFrameSchema>
export interface ViewRemote {
  watch(sessionId: string, signal?: AbortSignal): AsyncIterable<ViewFrame>
}

const pkg = 'dsh-plugin-codex-app-server'
export const viewRemote = {
  package: pkg,
  descriptors: [{
    id: `${pkg}#tavloCodex/watch`, service: 'tavloCodex', namespace: 'tavloCodex', method: 'watch',
    mode: 'stream', invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
    parameters: [{
      name: 'sessionId', wire: 'sessionId', source: 'json',
      codec: { mode: 'strict', typeSymbol: `${pkg}#ViewSessionId`, create: () => viewSessionIdSchema },
    }],
    result: { mode: 'strict', typeSymbol: `${pkg}#ViewFrame`, create: () => viewFrameSchema },
  }],
} as const
