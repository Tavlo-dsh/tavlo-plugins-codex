import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { FileChangeMirror } from './mirror-args.ts'
import type { NativeItem } from './protocol.ts'
import { record, text } from './protocol.ts'

export interface ToolOutcome { text: string; isError: boolean; images?: readonly ImageAttachmentRef[]; file?: FileChangeMirror['previewInput'] }
export const TOOL_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'webSearch', 'imageView', 'imageGeneration'])

/** An item-level privacy decision is sticky for this exact thread/turn/item.
 * It applies before *every* presentation sink, not just the main text renderer. */
export function restricted(item: Record<string, unknown>): boolean {
  if (item.isSecret === true || record(item.result).isSecret === true) return true
  if (Array.isArray(item.changes) && item.changes.some(change => record(change).isSecret === true)) return true
  const display = record(record(item.moderation).display)
  return display.mode === 'block' || display.mode === 'hide'
}

const MAX_RESULT_UNITS = 65_536
const TRUNCATED = '[Earlier output truncated]\n'
const INLINE_IMAGE = /data:image\//i
function boundedResult(value: string): string {
  if (value.length <= MAX_RESULT_UNITS) return value
  const start = value.length - MAX_RESULT_UNITS + TRUNCATED.length
  const unit = value.charCodeAt(start)
  return TRUNCATED + value.slice(unit >= 0xdc00 && unit <= 0xdfff ? start + 1 : start)
}

/** structuredContent is arbitrary JSON, not a public result schema. Never traverse it. */
function structuredSummary(raw: unknown): string {
  if (raw == null) return ''
  const fields = record(raw), safe: Record<string, string | number | boolean> = {}
  if (fields.isSecret === true) return ''
  for (const key of ['n', 'count', 'total', 'ok', 'success', 'answer', 'summary']) {
    if (!Object.hasOwn(fields, key)) continue
    const value = fields[key]
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) safe[key] = value
    if ((key === 'answer' || key === 'summary') && typeof value === 'string' && !INLINE_IMAGE.test(value)) {
      safe[key] = value.length <= 4096 ? value : `${value.slice(0, 4096).toWellFormed()}…（已截断）`
    }
  }
  return Object.keys(safe).length ? `结构化结果（仅展示允许的字段）：${JSON.stringify(safe)}` : ''
}

/** Collect only the bounded tail, including separators, without joining an unbounded array. */
function contentText(content: unknown, type: 'text' | 'inputText', summary = ''): string {
  if (!Array.isArray(content)) return summary
  const parts = summary ? [summary] : []
  let length = summary.length
  for (let i = content.length - 1; i >= 0 && length <= MAX_RESULT_UNITS; i--) {
    const block = record(content[i])
    if (block.type !== type || block.isSecret === true || typeof block.text !== 'string' || !block.text || INLINE_IMAGE.test(block.text)) continue
    const part = block.text.slice(-(MAX_RESULT_UNITS + 1 - length))
    length += part.length + (parts.length ? 1 : 0)
    parts.push(part)
  }
  return boundedResult(parts.reverse().join('\n'))
}

export function itemOutcome(item: NativeItem): ToolOutcome {
  const result = record(item.result), status = text(item.status)
  const isError = ['failed', 'declined', 'interrupted'].includes(status) || item.success === false
    || result.isError === true || item.error != null
    || (item.type === 'commandExecution' && typeof item.exitCode === 'number' && item.exitCode !== 0)
  if (restricted(item)) return { text: 'Codex 工具受限内容未展示。', isError: isError || item.failure != null }
  if (item.type === 'imageGeneration' || item.type === 'imageView') {
    if (item.type === 'imageGeneration' && record(item.failure).type === 'usageLimitExceeded') return { text: 'Codex 图片生成失败：已达到额度限制。', isError: true }
    if (isError || item.failure != null) return { text: item.type === 'imageView' ? 'Codex image view failed.' : 'Codex image generation failed.', isError: true }
    if (item.type === 'imageGeneration' && status !== 'completed') return { text: 'Codex 未提供可确认的图片生成终态。', isError: false }
    return { text: item.type === 'imageView' ? 'Codex viewed image.' : 'Codex image generation completed.', isError: false }
  }
  const state = status === 'declined' ? '已拒绝' : status === 'interrupted' ? '已中断' : isError ? '失败'
    : status === 'completed' ? '已完成' : status === 'inProgress' ? '进行中' : '状态未确认'
  if (item.outputDeferred === true) return { text: `Codex 工具${state}；输出尚未取回。`, isError }
  if (item.type === 'commandExecution') {
    const output = text(item.aggregatedOutput)
    if (output) return { text: boundedResult(output), isError }
    const code = Number.isSafeInteger(item.exitCode) ? `退出码：${item.exitCode}` : '未提供退出码'
    return { text: `Codex 命令${state}；${code}；${item.aggregatedOutput === '' ? '输出为空' : '未提供输出'}。`, isError }
  }
  let body = ''
  if (item.type === 'mcpToolCall') body = contentText(result.content, 'text', structuredSummary(result.structuredContent))
  if (item.type === 'dynamicToolCall') body = contentText(item.contentItems, 'inputText')
  return { text: body || `Codex 工具${state}；无可展示的正文，原始参数和受限内容未展示。`, isError }
}
/** `last` is the latest model request, while `total` is cumulative across the thread. */
export function tokenUsage(raw: unknown): TokenUsage | undefined {
  const usage = record(raw)
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  if (!count(usage.inputTokens) || !count(usage.outputTokens)) return undefined
  for (const key of ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens', 'totalTokens']) {
    if (usage[key] !== undefined && !count(usage[key])) return undefined
  }
  const cached = typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens : 0
  const written = typeof usage.cacheWriteInputTokens === 'number' ? usage.cacheWriteInputTokens : 0
  if (cached + written > usage.inputTokens || (typeof usage.reasoningOutputTokens === 'number' && usage.reasoningOutputTokens > usage.outputTokens)) return undefined
  return {
    inputTokens: usage.inputTokens - cached - written, outputTokens: usage.outputTokens,
    totalTokens: usage.inputTokens + usage.outputTokens,
    cacheReadTokens: cached, cacheWriteTokens: written,
    ...(typeof usage.reasoningOutputTokens === 'number' ? { reasoningTokens: usage.reasoningOutputTokens } : {}),
  }
}
