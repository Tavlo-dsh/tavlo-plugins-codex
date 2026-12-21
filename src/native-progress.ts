import type { NativeState } from './native-state.ts'
import type { RpcNotification } from './protocol.ts'
import { record, text } from './protocol.ts'
import { restricted, TOOL_TYPES, type ToolOutcome } from './events.ts'
import { summarizeFilePatch } from './file-diff.ts'

export const MAX_TOOL_OUTPUT = 64 * 1024
export function boundedOutput(value: string): { text: string; truncated: boolean } {
  const truncated = value.length > MAX_TOOL_OUTPUT
  let start = truncated ? value.length - MAX_TOOL_OUTPUT : 0
  if (truncated && value.charCodeAt(start) >= 0xdc00 && value.charCodeAt(start) <= 0xdfff) start++
  return { text: value.slice(start), truncated }
}
const MAX_TOOLS = 128
const MAX_NOTICES = 32
const MAX_NOTICE_LENGTH = 4000
const CAPACITY_DIAGNOSTIC = 'toolProgressCapacity'
const CONFLICT_DIAGNOSTIC = 'toolProgressConflict'
const MISSING_CORRECTION_DIAGNOSTIC = 'toolProgressCorrectionMissing'
const done = new Set(['completed', 'failed', 'interrupted', 'declined', 'connectionLost'])
const unresolved = new Set(['waiting', 'unknown', 'conflict'])
type ProgressStatus = 'waiting' | 'unknown' | 'conflict' | 'interruptRequested'

function appendNotice(messages: string[], value: string): string[] {
  const notice = value.slice(0, MAX_NOTICE_LENGTH)
  return !notice || messages.includes(notice) ? messages : [...messages, notice].slice(-MAX_NOTICES)
}

function capacityDiagnostic(state: NativeState, omitted: boolean): NativeState['diagnostics'] {
  const existing = state.diagnostics.find(entry => entry.id === CAPACITY_DIAGNOSTIC)
  if (existing && (!omitted || existing.kind === 'progressOverflow')) return state.diagnostics
  return [...state.diagnostics.filter(entry => entry.id !== CAPACITY_DIAGNOSTIC), {
    id: CAPACITY_DIAGNOSTIC, severity: 'warning' as const, kind: omitted ? 'progressOverflow' : 'progressEviction',
    message: omitted
      ? `工具进度已达 ${MAX_TOOLS} 条上限；未决记录已保留，部分工具进度未记录，不能据此判断执行结果。`
      : `工具进度已达 ${MAX_TOOLS} 条上限；系统已回收较早的已结算进度，不能据此判断缺少记录的调用结果。`,
  }].slice(-100)
}

export class NativeProgress {
  // Membership follows the live row and disappears after eviction/restart; old snapshots cannot prove completeness.
  private readonly incompleteCommandOutput = new WeakSet<NativeState['tools'][string]>()

  constructor(private readonly state: () => NativeState, private readonly update: (patch: Partial<NativeState>, final: boolean) => void) {}
  /** The caller validates ownership and completion evidence, including whether output was previously absent. */
  notification({ method, params: p }: RpcNotification, mirrorKey?: string, enrich?: boolean): void {
    const state = this.state()
    const threadId = text(p.threadId), turnId = text(p.turnId), itemId = text(p.itemId)
    if (!threadId || !turnId || (threadId !== state.threadId && !Object.hasOwn(state.agents, threadId))) return
    if (enrich === true && method !== 'item/completed') return
    if (method === 'turn/diff/updated') {
      if (threadId !== state.threadId) return
      if (restricted(p) || typeof p.diff !== 'string') return
      const output = summarizeFilePatch(p.diff)
      this.update({ diff: { turnId, ...output } }, false)
      return
    }
    const rawItem = record(p.item), rawItemId = text(rawItem.id), id = itemId || rawItemId
    if (!id || (itemId && rawItemId && itemId !== rawItemId)) return
    const complete = method === 'item/completed', start = method === 'item/started'
    if ((complete || start) && !rawItemId) return
    const commandDelta = method === 'item/commandExecution/outputDelta', fileDelta = method === 'item/fileChange/outputDelta'
    const mcp = method === 'item/mcpToolCall/progress', filePatch = method === 'item/fileChange/patchUpdated'
    const type = complete || start ? text(rawItem.type)
      : commandDelta ? 'commandExecution' : fileDelta || filePatch ? 'fileChange' : mcp ? 'mcpToolCall' : ''
    if (!TOOL_TYPES.has(type)) return
    const rawStatus = text(rawItem.status)
    if (complete && (rawItem.outputDeferred === true
      || (rawItem.status !== undefined && !done.has(rawStatus))
      || (type === 'commandExecution' && !rawStatus && !Number.isSafeInteger(rawItem.exitCode) && rawItem.error == null))) return
    const failed = rawItem.success === false || rawItem.error != null || rawItem.failure != null
      || record(rawItem.result).isError === true || (type === 'commandExecution' && typeof rawItem.exitCode === 'number' && rawItem.exitCode !== 0)
    const terminal = (rawStatus === 'completed' || !rawStatus) && failed ? 'failed' : rawStatus || 'completed'
    // A legacy key is never reconstructed or used to infer the owner of a new notification.
    if (mirrorKey !== undefined && !/^tavlo_[^:\s]+$/.test(mirrorKey)) return
    const key = mirrorKey ?? JSON.stringify([threadId, turnId, id])
    const previous = state.tools[key]
    if (previous && (previous.threadId !== threadId || previous.turnId !== turnId || previous.itemId !== id || previous.type !== type)) return
    const hidden = restricted(rawItem) || restricted(p)
    const finalOutput = !hidden && type === 'commandExecution' && (complete || start) && typeof rawItem.aggregatedOutput === 'string' ? rawItem.aggregatedOutput : undefined
    if (enrich === true) {
      if (mirrorKey === undefined || !previous || (terminal !== 'completed' && terminal !== 'failed')
        || previous.status !== terminal || !this.incompleteCommandOutput.has(previous) || finalOutput === undefined) return
      const output = boundedOutput(finalOutput)
      const messages = appendNotice(previous.messages, '更正：已为原调用补齐经核验的命令输出。')
      this.update({ tools: { ...state.tools, [key]: { ...previous, output: output.text, truncated: output.truncated, messages, publicAggregate: true } } }, true)
      return
    }
    if (previous && (done.has(previous.status) || previous.status === 'conflict')) return

    const tools = { ...state.tools }
    let diagnostics = state.diagnostics
    if (!previous) {
      const entries = Object.entries(tools), needed = entries.length - MAX_TOOLS + 1
      if (needed > 0) {
        const reclaim = entries.filter(([, entry]) => done.has(entry.status)).slice(0, needed)
        if (reclaim.length < needed) {
          diagnostics = capacityDiagnostic(state, true)
          if (diagnostics !== state.diagnostics) this.update({ diagnostics }, true)
          return
        }
        for (const [expired] of reclaim) delete tools[expired]
        diagnostics = capacityDiagnostic(state, false)
      }
    }

    // Only the command item carries aggregatedOutput; file changes use their own output deltas and patches.
    const showOutput = !hidden && (type === 'commandExecution' || type === 'fileChange')
    const output = boundedOutput(showOutput ? finalOutput ?? ((previous?.output ?? '') + (commandDelta || fileDelta ? text(p.delta) : '')) : '')
    let messages = hidden ? ['受限内容未展示。'] : previous?.messages ?? []
    if (mcp && !hidden) messages = appendNotice(messages, text(p.message))
    if (complete && previous && (unresolved.has(previous.status) || previous.status === 'interruptRequested')) {
      messages = appendNotice(messages, '更正：已收到可信工具结果，现已更新原调用的状态。')
    }
    const changes = hidden || type !== 'fileChange' || (complete && terminal !== 'completed') ? undefined
      : Array.isArray(p.changes) ? p.changes : Array.isArray(rawItem.changes) ? rawItem.changes : undefined
    const patch = changes && summarizeFilePatch(changes.map(change => {
      const row = record(change), dest = text(record(row.kind).move_path)
      return `${text(row.path)}${dest ? ` → ${dest}` : ''}\n${typeof row.diff === 'string' ? row.diff : '（未提供补丁正文）'}`
    }).join('\n'))
    const next = {
      threadId, turnId, itemId: id, type, status: complete ? terminal : previous?.status ?? 'inProgress',
      ...(complete && mirrorKey && finalOutput !== undefined && (terminal === 'completed' || terminal === 'failed') ? { publicAggregate: true as const } : {}),
      output: output.text, truncated: output.truncated || patch?.truncated === true || (showOutput && !patch && finalOutput === undefined && previous?.truncated === true),
      messages, ...(patch ? { patch: patch.text } : !complete && !hidden && type === 'fileChange' && previous?.patch !== undefined ? { patch: previous.patch } : {}),
    }
    // Empty string is a delivered aggregate; only a missing aggregate leaves streamed output provisional.
    if (mirrorKey !== undefined && complete && type === 'commandExecution' && finalOutput === undefined
      && (terminal === 'completed' || terminal === 'failed')) this.incompleteCommandOutput.add(next)
    tools[key] = next
    this.update({ tools, ...(diagnostics !== state.diagnostics ? { diagnostics } : {}) }, complete || diagnostics !== state.diagnostics)
  }
  restrict(key: string): void {
    const { tools } = this.state(), row = tools[key]
    if (!row || !Object.hasOwn(tools, key)) return
    const { publicAggregate: _aggregate, patch: _patch, ...rest } = row
    this.update({ tools: { ...tools, [key]: { ...rest, output: '', truncated: false, messages: ['受限内容未展示。'] } } }, true)
  }
  /** The caller supplies verified late terminal evidence projected by itemOutcome, never a raw item. */
  correct(key: string, outcome: ToolOutcome): void {
    if (!/^tavlo_[^:\s]{1,122}$/.test(key)) return
    const { tools, diagnostics } = this.state()
    if (!Object.hasOwn(tools, key)) {
      const id = `${MISSING_CORRECTION_DIAGNOSTIC}:${key}`
      if (!diagnostics.some(entry => entry.id === id)) this.update({ diagnostics: [...diagnostics, {
        id, kind: MISSING_CORRECTION_DIAGNOSTIC, severity: 'warning' as const,
        message: `调用 ${key} 已收到迟到的可信工具结果，但原进度记录当前不可查；正文未收录，请核查原生记录，切勿重放。`,
      }].slice(-100) }, true)
      return
    }
    const previous = tools[key]!
    if ((previous.type !== 'mcpToolCall' && previous.type !== 'dynamicToolCall')
      || (previous.status !== 'unknown' && previous.status !== 'waiting')) return
    const output = boundedOutput(outcome.text)
    // A restriction can arrive with the terminal evidence. Discard earlier notices just as a restricted notification does.
    const messages = appendNotice(outcome.text === 'Codex 工具受限内容未展示。' ? [] : previous.messages,
      '更正：正文来自迟到的可信工具结果，不是实时进度。')
    this.update({ tools: { ...tools, [key]: { ...previous, status: outcome.isError ? 'failed' : 'completed',
      output: output.text, truncated: output.truncated || outcome.text.startsWith('[Earlier output truncated]\n'), messages } } }, true)
  }
  mark(key: string, status: ProgressStatus, notice: string): void {
    const { tools, diagnostics } = this.state()
    if (!Object.hasOwn(tools, key)) {
      if (status === 'conflict' && /^tavlo_[^:\s]{1,122}$/.test(key)) {
        const id = `${CONFLICT_DIAGNOSTIC}:${key}`
        if (!diagnostics.some(entry => entry.id === id)) this.update({ diagnostics: [...diagnostics, {
          id, kind: CONFLICT_DIAGNOSTIC, severity: 'warning' as const,
          message: `调用 ${key} 的终态证据存在结果冲突，结果未知。原进度记录当前不可查；请核查原结果卡或实际产物，切勿重放。`,
        }].slice(-100) }, true)
      }
      return
    }
    const previous = tools[key]!
    if (status !== 'conflict' && (done.has(previous.status) || previous.status === 'conflict' || (previous.status === 'unknown' && status === 'waiting'))) return
    if (status === 'interruptRequested' && previous.status !== 'inProgress' && previous.status !== 'interruptRequested') return
    const messages = appendNotice(previous.messages, notice)
    if (previous.status !== status || messages !== previous.messages) {
      this.update({ tools: { ...tools, [key]: { ...previous, messages, status } } }, true)
    }
  }
  stop(status: 'interrupted' | 'connectionLost'): void {
    const tools = Object.fromEntries(Object.entries(this.state().tools).map(([key, item]) => [key, done.has(item.status) || unresolved.has(item.status) ? item : { ...item, status }]))
    this.update({ tools }, true)
  }
}
