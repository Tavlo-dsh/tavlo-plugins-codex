/** A native turn is not a transaction over its tools. Keep its receipts alive
 * independently of the reader, the next turn and attachment persistence. */
import { createHash, randomUUID } from 'node:crypto'
import { itemOutcome, restricted, type ToolOutcome } from './events.ts'
import { importNativeImage, type NativeImageStore } from './native-images.ts'
import { boundedOutput, type NativeProgress } from './native-progress.ts'
import { record, text, type NativeItem, type RpcId } from './protocol.ts'
import { fileChangeMirror } from './mirror-args.ts'

const WAIT_MS = 25_000
const MAX_PENDING = 128
const MAX_RECEIPTS = 256
const MAX_RETIRED = 8192
const MAX_TOTAL = 16 * 1024 * 1024
const MAX_PATCH_BYTES = 8 * 1024 * 1024
const PAGE_UNITS = 32_000
const RECLAIMED = '较早的已读工具记录已回收，请核查原生历史。'
export class ReceiptLimit extends Error {}
const UNKNOWN = '结果未知，先核查原生记录和实际产物，切勿自动重试。'
const CONFLICT = '工具终态证据冲突，结果未知，先核查原生记录和实际产物。'

export interface Receipt {
  readonly key: string
  readonly turn: AbortSignal
  readonly kind: string
  readonly synthetic: boolean
  outcome?: ToolOutcome
  evidence?: { error: boolean; code?: number; output?: string; status?: string }
  readers: number
  consumed: boolean
  progressOnly?: boolean
  /** Child evidence is strictly observational; it owns neither a host card nor an attachment. */
  childProgressKey?: string
  /** Live only. Null permanently disqualifies a duplicate, hidden or finished item. */
  terminal?: { readonly itemId: string; readonly processId: string } | null
  fileScope?: { readonly targets: readonly string[]; readonly fingerprint: string }
  restricted?: boolean
  suppressMirror?: boolean
  closed: boolean
  conflict?: boolean
  preview?: ToolOutcome
}

interface ResultDeps {
  progress: NativeProgress
  viewRoot?: string
  output(key: string): { output: string; truncated: boolean } | undefined
  imageStore(): NativeImageStore | undefined
  wake(): void
  warn(message: string): void
}

/** `full` is a loading level. It does not turn an unfinished item into a result. */
export function terminalItem(item: NativeItem, snapshot: boolean): boolean {
  if (item.outputDeferred === true) return false
  const status = text(item.status)
  if (item.status != null && !status) return false
  if (status === 'declined') return item.type === 'commandExecution' || item.type === 'fileChange'
  if (status === 'interrupted') return item.type === 'collabAgentToolCall'
  if (status === 'failed') return true
  if (status && status !== 'completed') return false
  if (snapshot && !status) return (item.type === 'imageView' || item.type === 'webSearch') && Number.isSafeInteger(item.completedAtMs)
  switch (item.type) {
    case 'commandExecution': return Number.isSafeInteger(item.exitCode) || item.error != null
    case 'mcpToolCall': {
      const result = record(item.result)
      return item.error != null || Array.isArray(result.content) || result.structuredContent != null || result.isError === true
    }
    case 'dynamicToolCall': return typeof item.success === 'boolean' || item.error != null
    case 'collabAgentToolCall': return !!status || !!text(item.tool)
    case 'fileChange': return !!status && Array.isArray(item.changes)
    case 'imageGeneration': return !!status || item.failure != null
    case 'imageView': return !!text(item.path)
    case 'webSearch': return !!text(item.query) || item.action != null
    default: return false
  }
}

function digest(value: string): string { return createHash('sha256').update(value).digest('hex') }
// Keep fingerprints, not raw command arguments, MCP payloads, or image bytes.
function outputDigest(item: NativeItem): string | undefined {
  switch (item.type) {
    case 'commandExecution': return typeof item.aggregatedOutput === 'string' ? digest(item.aggregatedOutput) : undefined
    case 'mcpToolCall': {
      const result = record(item.result)
      return item.result == null ? undefined : digest(JSON.stringify([result.content, result.structuredContent]))
    }
    case 'fileChange': return Array.isArray(item.changes) ? digest(JSON.stringify(item.changes)) : undefined
    case 'dynamicToolCall': return Array.isArray(item.contentItems) ? digest(JSON.stringify(item.contentItems)) : undefined
    case 'imageGeneration': return text(item.result) ? digest(text(item.result)) : undefined
    default: return undefined
  }
}
function unknown(key: string, message = UNKNOWN): ToolOutcome {
  return { isError: true, text: `${message} 查看 /codex progress ${key}` }
}

// Each of the 256 full receipts owns a fixed byte budget. Shrinking an already
// delivered string or dropping an outstanding result to make room is not safe.
function boundedReceipt(value: string): string {
  const limit = MAX_TOTAL / MAX_RECEIPTS
  if (Buffer.byteLength(value) <= limit) return value
  const marker = '[Earlier output truncated]\n'
  const bytes = Buffer.from(value)
  let start = bytes.length - limit + Buffer.byteLength(marker)
  while ((bytes[start]! & 0xc0) === 0x80) start++
  return marker + bytes.toString('utf8', start)
}

export class ToolResults {
  private readonly generation = randomUUID()
  private readonly receipts = new Map<string, Receipt>()
  // A consumed card can lose its large payload, never its identity within an
  // active turn. Otherwise a replay (including a full snapshot) issues a second card.
  private readonly retired = new Map<string, Receipt>()
  private readonly deadlines = new Map<AbortSignal, ReturnType<typeof setTimeout>>()
  private readonly patches = new Map<string, { value: string; bytes: number }>()
  private patchBytes = 0
  private closed = false

  constructor(private readonly owner: string, private readonly deps: ResultDeps) {}

  key(threadId: string, turnId: string, itemId: string, requestId?: RpcId): string {
    return `tavlo_${digest(JSON.stringify([this.owner, this.generation, threadId, turnId, itemId, requestId ?? null]))}`
  }

  get(key: string): Receipt | undefined { return this.receipts.get(key) ?? this.retired.get(key) }

  private forgetPatch(key: string): void {
    const old = this.patches.get(key)
    if (!old) return
    this.patchBytes -= old.bytes
    this.patches.delete(key)
  }

  private recordFile(call: Receipt, item: NativeItem, outcome: ToolOutcome): void {
    const file = fileChangeMirror(item)
    if (!file?.input.changes.length) return
    const preview = file.previewInput, changes = file.input.changes
    if (preview.changes.length <= 128 && Buffer.byteLength(JSON.stringify(preview)) <= 256 * 1024) outcome.file = preview
    const value = changes.map(change => {
      const moved = change.kind.type === 'update' && change.kind.move_path
      return `[${change.kind.type}] ${JSON.stringify(change.path)}${moved ? ` → ${JSON.stringify(moved)}` : ''}\n${change.diff ?? '（未提供补丁正文）'}`
    }).join('\n')
    const bytes = Buffer.byteLength(value)
    if (bytes > MAX_PATCH_BYTES) {
      outcome.text += '\n原始补丁超过本地留存上限，无法完整查阅，请核查原生记录。'
      return
    }
    while (this.patchBytes + bytes > MAX_PATCH_BYTES || this.patches.size >= 128) this.forgetPatch(this.patches.keys().next().value!)
    this.patches.set(call.key, { value, bytes })
    this.patchBytes += bytes
    outcome.text += `\n${file.truncated || !outcome.file ? '预览已截断或省略。' : ''}查看原始补丁：/codex patch ${call.key} 1`
  }

  patch(key: string, page: number): string | undefined {
    const call = this.receipts.get(key)
    if (!call || call.restricted || call.conflict || call.evidence?.error !== false || call.kind !== 'fileChange' || !positivePage(page)) return
    const value = this.patches.get(key)?.value
    if (!value) return
    let from = 0
    for (let n = 1; from < value.length; n++) {
      let to = Math.min(from + PAGE_UNITS, value.length)
      if (to < value.length && value.charCodeAt(to) >= 0xdc00 && value.charCodeAt(to) <= 0xdfff) to--
      if (n === page) return `原生终态补丁 · ${key} · 第 ${page} 页${to < value.length ? ` · 下一页 /codex patch ${key} ${page + 1}` : '（末页）'}\n${value.slice(from, to)}`
      from = to
    }
  }

  register(key: string, turn: AbortSignal, kind: string, synthetic = false): Receipt {
    const existing = this.get(key)
    if (existing) return existing
    if (this.closed) throw new Error('Codex 连接已关闭。')
    if (this.receipts.size >= MAX_RECEIPTS) {
      const available = [...this.receipts.values()].filter(r => (r.consumed || r.turn.aborted || r.progressOnly) && !r.readers && r.outcome)
      const old = available.find(r => r.closed && r.evidence && !r.conflict) ?? available.find(r => r.evidence && !r.conflict) ?? available[0]
      if (old && (old.closed || this.retired.size < MAX_RETIRED)) {
        this.receipts.delete(old.key)
        this.forgetPatch(old.key)
        if (!old.closed) {
          old.outcome = unknown(old.key, RECLAIMED)
          this.retired.set(old.key, old)
        } else if (!old.evidence && !old.conflict) {
          this.mark(old, 'unknown', '已达记录上限，不再接收这次调用的更正；请核查原生记录。')
        }
      }
    }
    if (this.receipts.size >= MAX_RECEIPTS || [...this.receipts.values()].filter(r => !r.outcome).length >= MAX_PENDING) {
      throw new ReceiptLimit('工具记录已满，停止派工。未决结果未知，先核查原生记录，切勿重放。')
    }
    const receipt: Receipt = { key, turn, kind, synthetic, readers: 0, consumed: false, closed: false }
    this.receipts.set(key, receipt)
    return receipt
  }

  private mark(call: Receipt, status: 'waiting' | 'unknown' | 'conflict' | 'interruptRequested', notice: string): void {
    try { this.deps.progress.mark(call.childProgressKey ?? call.key, status, notice) }
    catch { this.deps.warn('工具状态记录失败，请核查原生结果，切勿重放。') }
  }

  private settle(call: Receipt, outcome: ToolOutcome): void {
    if (this.closed || this.get(call.key) !== call) return
    call.preview = undefined
    call.outcome = { ...outcome, text: boundedReceipt(outcome.text) }
    if (call.closed && ![...this.receipts.values()].some(r => r.turn === call.turn && !r.outcome)) {
      clearTimeout(this.deadlines.get(call.turn))
      this.deadlines.delete(call.turn)
    }
    this.deps.wake()
  }

  answer(key: string, outcome: ToolOutcome): void {
    const call = this.get(key)
    if (!call?.synthetic || call.outcome) return
    call.evidence = { error: outcome.isError }
    this.settle(call, outcome)
  }

  conflict(call: Receipt): void {
    if (call.conflict) return
    call.conflict = true
    this.forgetPatch(call.key)
    this.mark(call, 'conflict', CONFLICT)
    this.settle(call, unknown(call.key, CONFLICT))
  }

  restrict(call: Receipt): void {
    call.restricted = true
    this.forgetPatch(call.key)
    call.preview = undefined
    if (call.outcome) call.outcome = { isError: call.outcome.isError, text: 'Codex 工具受限内容未展示。' }
    this.deps.progress.restrict(call.childProgressKey ?? call.key)
  }

  complete(call: Receipt, threadId: string, turnId: string, item: NativeItem): void {
    if (this.closed || call.synthetic || call.conflict || this.get(call.key) !== call || this.key(threadId, turnId, item.id) !== call.key) return
    if (item.type !== call.kind) { this.conflict(call); return }
    if (!terminalItem(item, false)) return
    if (restricted(item) && !call.restricted) this.restrict(call)
    const outcome = itemOutcome(call.restricted ? { ...item, isSecret: true } : item)
    const code = typeof item.exitCode === 'number' ? item.exitCode : undefined
    const status = text(item.status) || undefined
    if (item.type === 'commandExecution' && status === 'failed' && code === 0) {
      this.conflict(call); return
    }
    const output = call.restricted ? undefined : outputDigest(item)
    const prior = call.evidence
    if (prior) {
      if (prior.error !== outcome.isError || (prior.code !== undefined && code !== undefined && prior.code !== code)
        || (prior.status && status && prior.status !== status) || (prior.output && output && prior.output !== output)) {
        this.conflict(call); return
      }
      if (item.type !== 'commandExecution' || prior.output !== undefined || output === undefined || this.retired.has(call.key)) return
    }
    call.evidence = { error: outcome.isError, code: code ?? prior?.code, output, status: status ?? prior?.status }
    call.fileScope = undefined
    try {
      if (call.outcome && !prior && !call.childProgressKey && (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall')) {
        this.deps.progress.correct(call.key, outcome)
      } else this.deps.progress.notification({ method: 'item/completed', params: { threadId, turnId, item: {
        ...(call.restricted ? { type: item.type, id: item.id, isSecret: true } : item),
        status: outcome.isError && (!status || status === 'completed') ? 'failed' : status ?? 'completed',
      } } }, call.childProgressKey ? undefined : call.key, !!prior)
    } catch { this.deps.warn('工具结果已收到，但未能发布进度；请核查原生记录。') }
    if (call.restricted || call.childProgressKey) { this.settle(call, outcome); return }
    if (item.type === 'fileChange' && !outcome.isError) this.recordFile(call, item, outcome)
    if (item.type === 'commandExecution') {
      const progress = this.deps.output(call.key)
      const result = typeof item.aggregatedOutput === 'string' ? boundedOutput(item.aggregatedOutput)
        : progress?.output ? { text: progress.output, truncated: progress.truncated } : undefined
      if (result) outcome.text = `${output === undefined ? '仅有实时输出片段，完整输出未返回。\n' : ''}${result.truncated ? '[Earlier output truncated]\n' : ''}${result.text}`
      else if (item.error == null) outcome.text = code !== undefined ? `Codex 命令退出码：${code}（未返回完整输出）` : `Codex 命令状态：${status}`
    }
    if ((item.type !== 'imageView' && item.type !== 'imageGeneration') || outcome.isError) {
      this.settle(call, outcome)
      return
    }
    // An expired result can be corrected in progress, not by importing a new
    // attachment after the original mirror has already been closed.
    if (call.outcome) return
    call.preview = outcome
    let store: NativeImageStore | undefined
    try { store = this.deps.imageStore() } catch { this.deps.warn('图片附件库不可用。') }
    const finish = (value: ToolOutcome): void => {
      if (call.preview === outcome && !call.conflict && !call.outcome) this.settle(call, value)
    }
    if (!store) { finish({ ...outcome, text: `${outcome.text}\n图片预览不可用：DSH 图片附件库不可用。` }); return }
    void importNativeImage(item, store, { viewRoot: this.deps.viewRoot }).then(image => finish({ ...outcome, images: [image] }),
      () => finish({ ...outcome, text: `${outcome.text}\n图片预览不可用：未能安全导入附件。` }))
  }

  /** Only the current root turn may own the one outstanding startup. Never
   * reconstruct this capability from persisted progress, snapshots or output. */
  singleTerminal(turn: AbortSignal): Receipt | undefined {
    let candidate: Receipt | undefined
    for (const r of this.receipts.values()) {
      if (r.turn !== turn || r.kind !== 'commandExecution' || r.synthetic || r.evidence || r.outcome) continue
      if (candidate || !r.terminal || r.conflict || r.restricted || r.progressOnly || r.childProgressKey) return
      candidate = r
    }
    return candidate
  }

  interruptRequested(turn: AbortSignal): void {
    for (const r of this.receipts.values()) {
      if (r.turn === turn && !r.synthetic && !r.evidence && !r.outcome) this.mark(r, 'interruptRequested', r.kind === 'commandExecution'
        ? '已请求停止，回合中断不代表命令已退出。请先核查，切勿直接重试。' : '已请求停止，尚未确认工具结果。')
    }
  }

  releaseReaders(turn: AbortSignal): void {
    // The host dropped the rest of its queue. This is NOT execution evidence;
    // only a settled and unobserved receipt can ever be reclaimed.
    for (const r of this.receipts.values()) if (r.turn === turn) r.consumed = true
  }

  finishTurn(turn: AbortSignal, expired = false): void {
    for (const [key, r] of this.retired) if (r.turn === turn) this.retired.delete(key)
    const pending: Receipt[] = []
    for (const r of this.receipts.values()) {
      if (r.turn !== turn || r.closed) continue
      r.closed = true
      if (r.outcome) continue
      if (r.synthetic) { this.answer(r.key, { isError: true, text: '回合已结束，交互请求未确认。' }); continue }
      if (!expired && !r.preview) this.mark(r, 'waiting', '回合已结束，等待结果。')
      pending.push(r)
    }
    if (!pending.length) return
    const expire = () => {
      this.deadlines.delete(turn)
      for (const r of pending) {
        if (r.outcome || this.closed) continue
        if (r.preview) this.settle(r, { ...r.preview, text: `${r.preview.text}\n图片预览保存超时，请核查附件。` })
        else { this.mark(r, 'unknown', UNKNOWN); this.settle(r, unknown(r.key)) }
      }
    }
    if (expired) { expire(); return }
    const timer = setTimeout(expire, WAIT_MS)
    timer.unref()
    this.deadlines.set(turn, timer)
  }

  dispose(): void {
    this.closed = true
    for (const r of this.receipts.values()) {
      if (!r.synthetic && !r.evidence && !r.outcome) this.mark(r, 'unknown', `连接已关闭，${UNKNOWN}`)
    }
    for (const timer of this.deadlines.values()) clearTimeout(timer)
    this.deadlines.clear()
    this.receipts.clear()
    this.retired.clear()
    this.patches.clear()
    this.patchBytes = 0
  }
}

const positivePage = (value: number) => Number.isSafeInteger(value) && value > 0
