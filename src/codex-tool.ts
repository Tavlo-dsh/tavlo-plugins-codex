/**
 * The mirror tool. Codex runs its own tools; DSH can only show and log calls that
 * go through a registered tool, so each Codex call is recorded as a `codex_tool` call
 * whose body runs nothing and waits for Codex to report the result.
 * @module tavlo-plugins-codex/codex-tool
 */

import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type {
  FileDiff,
  ToolCallView,
  ToolDefinition,
  ToolResult,
  ToolResultView,
  ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { MIRROR_TOOL_NAME } from './constants.ts'
import { fileChangeMirror, type MirrorArgs } from './mirror-args.ts'
import { record } from './protocol.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ToolOutcome } from './events.ts'

/** What the tool needs from the plugin. */
export interface CodexToolDeps {
  waitForTool(exec: ToolRunContext): Promise<ToolOutcome>
}

const DIFF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    oldText: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    newText: { type: 'string', required: true },
  },
} as const
const CHANGE_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    diff: { type: 'string' },
    kind: {
      type: 'object', required: true, additionalProperties: false,
      properties: {
        type: { type: 'string', required: true, enum: ['add', 'delete', 'update', 'unknown'] },
        move_path: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
  },
} as const
const IMAGE_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: { type: 'object', additionalProperties: false, properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } } },
  },
} as const

function diffsOf(args: MirrorArgs): FileDiff[] {
  return (args.diffs ?? []).map((diff) => ({ ...diff }))
}

const VERIFY = '请用 /codex progress 核查原调用。'
const MAX_CHANGES = 128, MAX_UNITS = 65_536, MAX_META_BYTES = 256 * 1024
const label = z.string().min(1).max(4096)
const change = z.strictObject({
  path: label,
  kind: z.union([
    z.strictObject({ type: z.enum(['add', 'delete', 'unknown']) }),
    z.strictObject({ type: z.literal('update'), move_path: label.nullable() }),
  ]),
  diff: z.string().max(MAX_UNITS).optional(),
})
const previewSchema = z.strictObject({ changes: z.array(change).min(1).max(MAX_CHANGES) })
const diffMetaSchema = z.strictObject({
  title: z.string().max(MAX_UNITS).optional(),
  diffs: z.array(z.strictObject({ path: label, oldText: z.string().max(MAX_UNITS).nullable(), newText: z.string().max(MAX_UNITS) })).min(1).max(MAX_CHANGES),
})
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= MAX_META_BYTES

// Enforce the aggregate budget before parsing any patch. Never drop just one
// oversized file: that would make a partial set look like the complete change.
function filePreview(value: unknown) {
  const rows = record(value).changes
  if (!Array.isArray(rows) || rows.length > MAX_CHANGES) return
  const parsed = previewSchema.safeParse(value)
  if (!parsed.success) return
  const data = parsed.data
  if (data.changes.reduce((n, c) => n + (c.diff?.length ?? 0), 0) > MAX_UNITS || !fits({ file: data })) return
  return data
}

function diffMeta(value: unknown) {
  const diffs = record(value).diffs
  if (!Array.isArray(diffs) || diffs.length > MAX_CHANGES) return
  const parsed = diffMetaSchema.safeParse(value)
  if (!parsed.success) return
  const data = parsed.data
  if (data.diffs.reduce((n, d) => n + (d.oldText?.length ?? 0) + d.newText.length, 0) > MAX_UNITS || !fits(data)) return
  return data
}

/** A successful root call's meta.diffs is also the native Web diff-card contract. */
function fileMeta(value: unknown) {
  const file = filePreview(value)
  if (!file) return null
  const mirror = fileChangeMirror({ id: '', type: 'fileChange', changes: file.changes })
  if (mirror?.diffs?.length === file.changes.length) {
    const meta = diffMeta({ title: mirror.title, diffs: mirror.diffs })
    if (meta) return meta
  }
  return { file }
}

function presentCall(args: MirrorArgs): ToolCallView {
  const title = args.tool === 'fileChange' ? `${args.title}（开始时快照，以最终结果为准）` : args.title
  if (args.command !== undefined) {
    return {
      card: 'terminal',
      title: args.command,
      ...(args.title === args.command ? {} : { description: args.title }),
    }
  }
  const locations = args.path === undefined ? undefined : [{ path: args.path }]
  const diffs = diffsOf(args)
  if (diffs.length > 0) return { card: 'diff', title, diffs, ...(locations === undefined ? {} : { locations }) }
  return {
    card: 'generic',
    title,
    kind: args.kind,
    rawInput: args.input,
    ...(locations === undefined ? {} : { locations }),
  }
}

function resultText(result: ToolResult): string {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}

function presentResult(args: MirrorArgs, result: ToolResult): ToolResultView | undefined {
  if (args.tool === 'fileChange') {
    if (result.isError) return { card: 'generic', title: `未能确认文件变更。${VERIFY}` }
    const meta = diffMeta(result.meta)
    if (meta) return { card: 'diff', title: meta.title || '最终文件差异', diffs: meta.diffs }
    // A replay can supply arbitrary JSON. Validate the entire fallback envelope
    // rather than interpreting a malformed applied diff as a different result.
    const envelope = record(result.meta)
    const file = Object.keys(envelope).length === 1 && Object.hasOwn(envelope, 'file') ? filePreview(envelope.file) : undefined
    if (!file) return { card: 'generic', title: `没有可展示的最终文件差异。${VERIFY}` }
    const mirror = fileChangeMirror({ type: 'fileChange', id: '', changes: file.changes })
    const content = file.changes.map(c => ({ type: 'text' as const, text: `${c.path}\n${c.diff ?? '（未提供补丁正文）'}` }))
    return { card: 'generic', title: mirror?.title ?? '最终文件变更', content: [...result.content, ...content] }
  }
  if (result.isError) return undefined
  if (args.command !== undefined) return { card: 'terminal', output: resultText(result) }
  return undefined
}

/** DSH aborts with a plain object, which would be logged as `[object Object]`. */
async function waitForOutcome(deps: CodexToolDeps, exec: ToolRunContext): Promise<ToolOutcome> {
  try {
    return await deps.waitForTool(exec)
  } catch (error: unknown) {
    if (!exec.signal.aborted) throw error
    const aborted = new HarnessError('tool call aborted', TOOL_ABORTED, { cause: error })
    aborted.name = 'AbortError'
    throw aborted
  }
}

/** Build the `codex_tool` definition. */
export function createCodexTool(deps: CodexToolDeps): ToolDefinition {
  return defineTool({
    name: MIRROR_TOOL_NAME,
    description: 'Records a tool call made by Codex. It runs nothing itself.',
    parameters: {
      tool: { type: 'string', required: true, description: "Codex's tool name." },
      title: { type: 'string', required: true, description: 'What the call does.' },
      kind: { type: 'string', required: true, description: 'The tool kind.' },
      command: { type: 'string', description: 'The shell command, for Bash.' },
      diffs: { type: 'array', items: DIFF_SCHEMA },
      path: { type: 'string', description: 'The file the call is about.' },
      input: { type: 'json', description: "Codex's raw input." },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true }, images: { type: 'array', items: IMAGE_SCHEMA },
          file: {
            type: 'object', additionalProperties: false,
            properties: { changes: { type: 'array', required: true, items: CHANGE_SCHEMA } },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }, ...(value.images ?? []).map(attachment => ({ type: 'image' as const, attachment: attachment as unknown as ImageAttachmentRef }))],
      presentationMeta: (args, value) => args.tool === 'fileChange' ? fileMeta(value.file) : null,
    },
    async execute(args, exec) {
      const outcome = await waitForOutcome(deps, exec)
      if (outcome.isError) {
        const error = outcome.text || 'Codex 报告这次调用失败。'
        throw new Error(args.tool === 'fileChange' ? `${error}\n${VERIFY}` : error)
      }
      if (args.tool === 'fileChange') {
        const file = filePreview(outcome.file)
        return file ? { text: outcome.text, file } : { text: `${outcome.text}\n最终差异缺失、受限或超出预览上限。${VERIFY}` }
      }
      return { text: outcome.text, ...(outcome.images ? { images: [...outcome.images] } : {}) }
    },
    presentCall: (args) => presentCall(args as unknown as MirrorArgs),
    presentResult: (args, result) => presentResult(args as unknown as MirrorArgs, result),
  })
}
