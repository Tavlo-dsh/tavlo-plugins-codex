import type { FileDiff, ToolCallKind } from '@deepseek-ai/dsh-tools'
import type { NativeItem } from './protocol.ts'
import { record, text } from './protocol.ts'
import { restricted } from './events.ts'
import { filePatchFragments, summarizeFilePatch } from './file-diff.ts'
export { summarizeFilePatch } from './file-diff.ts'
export interface MirrorArgs {
  readonly tool: string
  readonly title: string
  readonly kind: ToolCallKind
  readonly command?: string
  readonly diffs?: readonly FileDiff[]
  readonly path?: string
  readonly input: unknown
}

type FileChangeKind = { type: 'add' | 'delete' | 'unknown' } | { type: 'update'; move_path: string | null }
interface FileChangeInput { changes: { path: string; kind: FileChangeKind; diff?: string }[] }

export interface FileChangeMirror {
  readonly title: string
  readonly kind: ToolCallKind
  readonly path?: string
  readonly diffs?: readonly FileDiff[]
  readonly input: FileChangeInput
  readonly previewInput: FileChangeInput
  readonly truncated: boolean
}

/** One safe projection for call and settlement. File names are labels, never read targets. */
export function fileChangeMirror(item: NativeItem): FileChangeMirror | undefined {
  if (item.type !== 'fileChange' || restricted(item)) return
  const changes: FileChangeInput['changes'] = (Array.isArray(item.changes) ? item.changes : []).map(raw => {
    const change = record(raw), kind = record(change.kind)
    const type = kind.type === 'add' || kind.type === 'delete' || kind.type === 'update' ? kind.type : 'unknown'
    return {
      path: text(change.path),
      kind: type === 'update' ? { type, move_path: typeof kind.move_path === 'string' ? kind.move_path : null } : { type },
      ...(typeof change.diff === 'string' ? { diff: change.diff } : {}),
    }
  })
  let truncated = false
  const preview = (value: string) => {
    const summary = summarizeFilePatch(value)
    truncated ||= summary.truncated
    return summary.text
  }
  const previewChanges = changes.map(change => change.diff === undefined ? change : { ...change, diff: preview(change.diff) })
  const diffs: FileDiff[] = []
  let hasUnrecognized = false
  const labels: string[] = []
  const operations = new Set<string>()
  for (const { path, kind, diff } of changes) {
    const destination = kind.type === 'update' ? kind.move_path : null
    labels.push(destination ? `${path} → ${destination}` : path)
    operations.add(destination ? 'move' : kind.type)
    if (destination && (diff === undefined || diff === '')) continue
    const parts = diff === undefined || kind.type === 'unknown' ? undefined : filePatchFragments(diff, kind.type)
    if (parts) {
      diffs.push({ path, oldText: parts.oldText === null ? null : preview(parts.oldText), newText: preview(parts.newText) })
    } else {
      hasUnrecognized = true
    }
  }
  const operation = operations.size === 1 ? operations.values().next().value : undefined
  const verb = operation === 'add' ? 'Create' : operation === 'delete' ? 'Delete' : operation === 'move' ? 'Move' : 'Edit'
  const kind = operation === 'delete' || operation === 'move' ? operation : 'edit'
  const title = `${verb}${labels.length ? ` ${labels.join(', ')}` : ''}${hasUnrecognized ? '（原始补丁）' : ''}${truncated ? '（补丁已截断）' : ''}`
  // A diff card cannot show raw alongside parsed changes. Keep all changes in the
  // generic card if any one payload cannot be decoded, rather than omitting it.
  return {
    kind, title, input: { changes }, previewInput: { changes: previewChanges }, truncated,
    ...(changes[0]?.path ? { path: changes[0].path } : {}),
    ...(!hasUnrecognized && diffs.length ? { diffs } : {}),
  }
}
export function mirrorArgs(item: NativeItem): MirrorArgs {
  // DSH records these arguments, including input, before the tool runs. Never pass the wire item through.
  const base = { tool: item.type, title: item.type, kind: 'other' as ToolCallKind, input: {} }
  if (item.type === 'fileChange') {
    const file = fileChangeMirror(item)
    if (!file) return { ...base, title: 'Codex 受限操作（内容未展示）' }
    const { title, kind, input, diffs, path } = file
    return { ...base, title, kind, input, ...(diffs ? { diffs } : {}), ...(path ? { path } : {}) }
  }
  if (restricted(item)) return { ...base, title: 'Codex 受限操作（内容未展示）' }
  switch (item.type) {
    case 'commandExecution': return { ...base, title: text(item.command), command: text(item.command), kind: 'execute' }
    case 'mcpToolCall': return { ...base, title: `${text(item.server)} · ${text(item.tool)}` }
    case 'webSearch': return { ...base, title: `Search ${text(item.query)}`, kind: 'fetch' }
    case 'imageView': {
      const path = text(item.path)
      if (!path || /^\s*data:/i.test(path)) return { ...base, title: 'View image', kind: 'read' }
      return { ...base, title: `View ${path}`, kind: 'read', path }
    }
    case 'collabAgentToolCall': return { ...base, title: text(item.tool) || base.title }
    case 'requestUserInput': return { ...base, title: 'Codex 向用户提问' }
    case 'approval': return { ...base, title: text(item.reason) || 'Codex 请求审批' }
    default: return base
  }
}
