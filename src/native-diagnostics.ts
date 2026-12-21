import { createHash } from 'node:crypto'
import { restricted } from './events.ts'
import type { NativeState } from './native-state.ts'
import type { RpcNotification } from './protocol.ts'
import { record, text } from './protocol.ts'

type Entry = NativeState['diagnostics'][number]
const quotaCodes = new Set(['usageLimitExceeded', 'rateLimitExceeded', 'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded'])
const httpErrors = ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts']

// Error bodies, free-form warning text, URLs and unknown codes are not a public schema.
// Preserve only bounded symbolic failure labels and recognized provider notices.
function safeDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 120 || /secret|token|bearer|password|private|credential|api.?key|^sk-/i.test(raw)) return
  if (/^(?:[a-z]{2,12}-)?(?:turn|request|connection|network|server|service|model)-(?:failed|failure|timeout|error|unavailable)$/.test(raw)
    || /^(?:provider|server|service|model) unavailable$/i.test(raw)
    || /^(?:[A-Za-z]{2,24}: )?unauthorized client detected, contact support for assistance$/i.test(raw)) return raw
}
export function classifyFailure(code: unknown, message: string): Entry {
  const info = record(code), variant = httpErrors.find(key => Object.hasOwn(info, key))
  const http = variant ? record(info[variant]) : {}
  if (restricted(info) || restricted(http)) return { id: 'turn', kind: 'other', severity: 'error', message: 'Codex 原生回合未完成。' }
  const status = http.httpStatusCode, detail = safeDetail(message), hint = message.slice(0, 2000)
  const kind = variant ?? (typeof code === 'string' && (quotaCodes.has(code) || ['unauthorized', 'modelNotFound', 'serverOverloaded'].includes(code)) ? code : 'other')
  const failure = (id: string, message: string): Entry => ({ id, kind, severity: 'error', message, ...(detail ? { details: detail } : {}) })
  if (status === 429 || quotaCodes.has(kind)) return failure('quota', 'Codex 额度或速率限制已触发；检查账户用量和恢复时间。')
  if (kind === 'modelNotFound') return failure('model', 'Codex 当前模型不可用；检查模型选择后重试。')
  if (/unauthorized client|unsupported client|client not authorized/i.test(hint)) return failure('client', '上游供应商拒绝当前客户端标识。请核对 clientName 及供应商对 originator / User-Agent 的接入要求。')
  if (status === 401 || kind === 'unauthorized' || /unauthorized|authentication|not logged in|login required/i.test(hint)) return failure('auth', 'Codex 认证失败。请使用本机 Codex CLI 登录并重试。')
  if (/usage.?limit|rate.?limit|quota|credits|budget/i.test(hint)) return failure('quota', 'Codex 额度或速率限制已触发；检查账户用量和恢复时间。')
  if (/model.*not.*found/i.test(hint)) return failure('model', 'Codex 当前模型不可用；检查模型选择后重试。')
  return failure('turn', 'Codex 原生回合未完成。')
}

// Encode the complete tuple, including null scope. Never put unbounded wire strings in a durable id.
const scope = (...parts: (string | null)[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const label = (value: string | null) => value === null ? '默认' : /^[a-z0-9][a-z0-9_.:-]{0,47}$/i.test(value)
  && !/secret|token|password|credential|private|api.?key|bearer|^sk-/i.test(value) ? value : `#${scope(value).slice(0, 8)}`
const validScope = (value: unknown): value is string | null | undefined => value == null || (typeof value === 'string' && !!value.trim())
const mcpKey = (thread: string | null, environment: string | null, name: string) => `mcp-scope:${scope(thread, environment, name)}`
const quotaKey = (reason: string, id: string | null) => `quota:${reason}:${scope(id)}`
function migrated(entry: Entry): Entry {
  if (entry.severity !== 'warning') return entry
  if (entry.id === 'quota' && entry.kind === 'quota') {
    const reason = entry.message.includes('_credits_depleted') ? 'credits' : entry.message.includes('_usage_limit_reached') ? 'spend' : 'rate'
    return { ...entry, id: quotaKey(reason, null) }
  }
  if (entry.id === 'auth' && entry.kind === 'auth') return { ...entry, id: 'account-auth' }
  if (entry.id.startsWith('mcp:') && entry.kind === 'mcp') return { ...entry, id: mcpKey(null, null, entry.id.slice(4)) }
  return entry
}

// Closing the channel has been requested. Do not claim that the process exited.
export const PERMISSION_SYNC_FAILURE = 'Codex 运行中权限同步失败，已停止派工并请求关闭当前连接。请核查沙箱和审批设置。'

export class NativeDiagnostics {
  constructor(private readonly state: () => NativeState, private readonly update: (entries: NativeState['diagnostics']) => void) {}
  set(entry: Entry): void {
    const { details, ...base } = migrated(entry), detail = safeDetail(details)
    if (base.kind === 'permissions' && base.severity === 'error') base.message = PERMISSION_SYNC_FAILURE
    const safe = detail ? { ...base, details: detail } : base
    const current = this.state().diagnostics
    if (current.some(old => old.id === safe.id && JSON.stringify(old) === JSON.stringify(safe))) return
    // Preserve unrelated historical rows. Migrate a warning only when an error reuses its legacy id.
    const others = current.filter(old => migrated(old).id !== safe.id).map(old => old.id === safe.id ? migrated(old) : old)
    this.update([...others, safe].slice(-100))
  }
  notification(frame: RpcNotification): void {
    const { method, params: p } = frame, state = this.state()
    if (restricted(record(frame)) || restricted(p) || !validScope(p.threadId)) return
    const thread = p.threadId ?? null
    if (thread && state.threadId !== undefined && thread !== state.threadId && !Object.hasOwn(state.agents, thread)) return
    if (method === 'warning' || method === 'configWarning' || method === 'guardianWarning') {
      const message = { warning: 'Codex 发出警告。', configWarning: 'Codex 配置需要检查。', guardianWarning: 'Codex 安全策略发出警告。' }[method]
      if (text(p.message) || text(p.summary) || text(p.title) || text(p.kind)) {
        this.set({ id: `${method}:${thread ? scope(thread) : 'global'}`, kind: method, severity: 'warning', message, details: text(p.details) })
      }
    } else if (method === 'mcpServer/startupStatus/updated') {
      const name = text(p.name)
      if (!name.trim() || !validScope(p.environmentId)) return
      const environment = p.environmentId ?? null, id = mcpKey(thread, environment, name)
      if (p.status === 'failed') this.set({ id, kind: 'mcp', severity: 'warning',
        message: `MCP 服务 ${label(name)}（注册环境：${label(environment)}）启动失败。${p.failureReason === 'reauthenticationRequired' ? '请重新认证。' : ''}` })
      else if (p.status === 'ready') this.remove(id)
    } else if (method === 'windowsSandbox/setupCompleted') {
      if (typeof p.success === 'boolean') this.set({ id: 'windows-sandbox', kind: 'sandbox', severity: p.success ? 'info' : 'error', message: p.success ? 'Windows sandbox setup completed.' : 'Windows sandbox setup failed.' })
    } else if (method === 'account/rateLimits/updated') {
      this.rateLimits(record(p.rateLimits))
    }
  }
  private rateLimits(limits: Record<string, unknown>): void {
    if (!validScope(limits.limitId) || [limits, limits.primary, limits.secondary, limits.credits]
      .some(value => restricted(record(value)))) return
    const bucket = limits.limitId ?? null, reached = limits.rateLimitReachedType
    const warn = (reason: string, message: string) => this.set({ id: quotaKey(reason, bucket), kind: 'quota',
      severity: 'warning', message: `Codex 限额（${label(bucket)}）：${message}` })
    // Rolling snapshots are sparse. Low rate windows do not prove credits or spend controls recovered.
    if (limits.spendControlReached === true || reached === 'workspace_owner_usage_limit_reached' || reached === 'workspace_member_usage_limit_reached') warn('spend', '已达到支出或用量上限。')
    else if (limits.spendControlReached === false) this.remove(quotaKey('spend', bucket))
    const credits = record(limits.credits)
    if (reached === 'workspace_owner_credits_depleted' || reached === 'workspace_member_credits_depleted') warn('credits', '可用额度已耗尽。')
    else if (credits.hasCredits === true || credits.unlimited === true) this.remove(quotaKey('credits', bucket))
    if (reached === 'rate_limit_reached') warn('rate', '已触发速率限制。')
    else if (reached === null) {
      const windows = [limits.primary, limits.secondary].filter(window => window != null)
      if (windows.length && windows.every(window => {
        const percent = record(window).usedPercent
        return typeof percent === 'number' && percent >= 0 && percent < 100
      })) this.remove(quotaKey('rate', bucket))
    }
  }
  remove(id: string): void {
    const target = id === 'auth' ? 'account-auth' : id
    const current = this.state().diagnostics, next = current.filter(entry => migrated(entry).id !== target)
    if (next.length !== current.length) this.update(next)
  }
}
