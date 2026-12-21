import type { Session } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { RpcRequest } from './protocol.ts'
import { restricted } from './events.ts'

export interface PermissionPresets {
  current(session: Session): string
  resolve(name: string): { sandbox: string; approval: string }
}
export interface EffectivePermissions { sandbox: string; approval: string; writableRoots?: readonly string[] }
export function hasFullAccess(presets: PermissionPresets | undefined, session: Session, effective?: EffectivePermissions): boolean {
  const name = presets?.current(session)
  if (name === 'auto' || name === 'custom' && effective === undefined) return false
  const spec: EffectivePermissions | undefined = effective ?? (name === undefined ? undefined : presets?.resolve(name))
  return spec?.sandbox === 'danger-full-access' && spec.approval === 'never'
}

/** Apply the host's sandbox on every new native turn; leave native defaults when absent. */
export function nativePolicy(presets: PermissionPresets | undefined, session: Session, cwd: string, effective?: EffectivePermissions): Record<string, unknown> {
  const name = presets?.current(session)
  if (name === 'auto') throw new Error('Codex 原生工具无法使用 DSH Auto 审查预设；请选择明确的沙箱和审批设置。')
  if (name === 'custom' && effective === undefined) throw new Error('无法读取 DSH 自定义权限的实际沙箱／审批设置。')
  const spec: EffectivePermissions | undefined = effective ?? (name === undefined ? undefined : presets?.resolve(name))
  if (spec === undefined) return {}
  let sandboxPolicy: Record<string, unknown>
  switch (spec.sandbox) {
    case 'danger-full-access': sandboxPolicy = { type: 'dangerFullAccess' }; break
    case 'workspace-write':
      sandboxPolicy = { type: 'workspaceWrite', writableRoots: [...new Set([cwd, ...(spec.writableRoots ?? [])])], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
      break
    case 'read-only': sandboxPolicy = { type: 'readOnly', networkAccess: false }; break
    default: throw new Error(`无法把 DSH 沙箱模式映射到 Codex：${spec.sandbox}`)
  }
  return { sandboxPolicy, approvalPolicy: spec.approval === 'never' ? 'never' : 'on-request', approvalsReviewer: 'user' }
}

const COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
const FILE_APPROVAL = 'item/fileChange/requestApproval'
const EXTRA_APPROVAL = 'item/permissions/requestApproval'
export const APPROVAL_METHODS = new Set([COMMAND_APPROVAL, FILE_APPROVAL, EXTRA_APPROVAL])
type Decision = 'accept' | 'decline' | 'cancel'
type Access = 'read' | 'write' | 'deny'
type SpecialPath = { kind: 'root' | 'minimal' | 'tmpdir' | 'slash_tmp' } | { kind: 'project_roots'; subpath: string | null }
type SandboxPath = { type: 'path'; path: string } | { type: 'glob_pattern'; pattern: string } | { type: 'special'; value: SpecialPath }
interface SandboxEntry { path: SandboxPath; access: Access }
interface Grant {
  network?: { enabled: boolean | null }
  fileSystem?: { read?: string[] | null; write?: string[] | null; globScanMaxDepth?: number; entries?: SandboxEntry[] }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function pathText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
}

const MAX_FILE_TARGETS = 32
const MAX_FILE_TARGET_BYTES = 512
const MAX_FILE_TARGET_DISPLAY_BYTES = 4096
const AMBIGUOUS_PATH_CHAR = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>:"|?*]/u
const RESERVED_PATH_PART = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const CREDENTIAL_FILE = /^(?:\.(?:env|ssh|gnupg|npmrc|netrc|pypirc|git-credentials)(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|(?:auth|credentials?|secrets?|tokens?)(?:\.(?:json|ya?ml|toml|ini|txt|key)|$))|\.(?:pem|key|pfx|p12|kdbx)$/i
const CREDENTIAL_TEXT = /(?:password|passwd|secret|access[_-]?token|api[_-]?key)=|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|eyJ[a-z0-9_-]{8,}\.eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}/i

function safeFilePath(value: unknown, root = false): value is string {
  if (!pathText(value) || value.length > MAX_FILE_TARGET_BYTES || Buffer.byteLength(value) > MAX_FILE_TARGET_BYTES) return false
  // Preserve the wire spelling; never resolve links or reinterpret device, UNC, drive-relative or URL paths.
  if (/^[\\/]{2}/.test(value)) return false
  let body = value.replace(/^(?:[a-z]:[\\/]|\/)/i, '')
  if (value.startsWith('\\') || AMBIGUOUS_PATH_CHAR.test(body)) return false
  if (root && body !== value) body = body.replace(/[\\/]$/, '')
  if (root && body === '' && /^[a-z]:[\\/]$|^\/$/i.test(value)) return true
  return body.split(/[\\/]/).every(part => part.length > 0 && part === part.trim() && !part.endsWith('.')
    && !RESERVED_PATH_PART.test(part) && !CREDENTIAL_FILE.test(part) && !CREDENTIAL_TEXT.test(part))
}

function checkedTargetLines(targets: readonly unknown[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_FILE_TARGETS) return undefined
  const lines: string[] = []
  let bytes = 0
  for (const target of targets) {
    if (!safeFilePath(target)) return undefined
    const line = JSON.stringify(target)
    bytes += Buffer.byteLength(line) + 1
    if (bytes > MAX_FILE_TARGET_DISPLAY_BYTES) return undefined
    lines.push(line)
  }
  return lines
}

/** Project the complete target list from an already-correlated native item. Never inspect the diff. */
export function approvedFileTargets(item: unknown): readonly string[] | undefined {
  const wire = object(item)
  if (wire?.type !== 'fileChange' || !Array.isArray(wire.changes) || wire.changes.length === 0
    || wire.changes.length > MAX_FILE_TARGETS || restricted(wire)) return undefined
  const targets: string[] = []
  for (const raw of wire.changes) {
    const change = object(raw)
    if (!change || !safeFilePath(change.path) || restricted(change)) return undefined
    const kind = object(change.kind)
    if (!kind || restricted(kind)) return undefined
    if (kind.type === 'update') {
      // In Codex 0.179.0, `null` explicitly denotes an in-place update.
      if (kind.move_path !== null && !safeFilePath(kind.move_path)) return undefined
    } else if ((kind.type !== 'add' && kind.type !== 'delete') || Object.hasOwn(kind, 'move_path')) return undefined
    targets.push(change.path)
    if (kind.type === 'update' && typeof kind.move_path === 'string') targets.push(kind.move_path)
  }
  return checkedTargetLines(targets) ? Object.freeze(targets) : undefined
}

function sandboxPath(raw: unknown): SandboxPath | undefined {
  const p = object(raw)
  if (p?.type === 'path' && pathText(p.path)) return { type: 'path', path: p.path }
  if (p?.type === 'glob_pattern' && pathText(p.pattern)) return { type: 'glob_pattern', pattern: p.pattern }
  if (p?.type !== 'special') return undefined
  const special = object(p.value)
  const kind = special?.kind
  if (kind === 'root' || kind === 'minimal' || kind === 'tmpdir' || kind === 'slash_tmp') return { type: 'special', value: { kind } }
  if (kind === 'project_roots' && (special?.subpath === null || pathText(special?.subpath))) {
    return { type: 'special', value: { kind, subpath: special.subpath } }
  }
  // 0.179.0 can represent future special paths as `unknown`; their meaning is not safe to infer.
  return undefined
}

/** Project recognized Codex 0.179.0 fields; fail the whole profile rather than dropping malformed restrictions. */
function grantProfile(raw: unknown): Grant | undefined {
  if (raw == null) return {}
  const request = object(raw)
  if (!request) return undefined
  const grant: Grant = {}
  if (request.network != null) {
    const network = object(request.network)
    const enabled = network?.enabled
    if (enabled !== null && typeof enabled !== 'boolean') return undefined
    grant.network = { enabled }
  }
  if (request.fileSystem != null) {
    const fileSystem = object(request.fileSystem)
    if (!fileSystem) return undefined
    const projected: NonNullable<Grant['fileSystem']> = {}
    for (const key of ['read', 'write'] as const) {
      const value = fileSystem[key]
      if (value === undefined) continue // Older servers can omit one of the legacy lists.
      if (value !== null && (!Array.isArray(value) || !value.every(pathText))) return undefined
      projected[key] = value === null ? null : [...value]
    }
    if (fileSystem.globScanMaxDepth !== undefined) {
      const depth = fileSystem.globScanMaxDepth
      if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0) return undefined
      projected.globScanMaxDepth = depth
    }
    if (fileSystem.entries !== undefined) {
      if (!Array.isArray(fileSystem.entries)) return undefined
      projected.entries = []
      for (const rawEntry of fileSystem.entries) {
        const entry = object(rawEntry)
        const access = entry?.access
        const path = sandboxPath(entry?.path)
        if (!path || (access !== 'read' && access !== 'write' && access !== 'deny')) return undefined
        projected.entries.push({ path, access })
      }
    }
    if (Object.keys(projected).length !== 0) grant.fileSystem = projected
  }
  return grant
}

function hasGrant(g: Grant): boolean {
  return g.network?.enabled === true || !!g.fileSystem?.read?.length || !!g.fileSystem?.write?.length
    || g.fileSystem?.entries?.some(entry => entry.access !== 'deny') === true
}

function offers(request: RpcRequest, decision: Decision): boolean {
  const decisions = request.params.availableDecisions
  // Only commands declare the optional list in 0.179.0; an explicit list on another
  // approval can only restrict the legacy choices, never widen them.
  return decisions == null || (Array.isArray(decisions) && decisions.includes(decision))
}

function commandKind(value: unknown): value is 'command' | 'humanCommand' | 'writeStdin' {
  return value === 'command' || value === 'humanCommand' || value === 'writeStdin'
}

function networkContext(value: unknown): { protocol: string; host: string } | undefined {
  const context = object(value)
  const protocol = context?.protocol
  if ((protocol === 'http' || protocol === 'https' || protocol === 'socks5Tcp' || protocol === 'socks5Udp') && pathText(context?.host)) {
    return { protocol, host: context.host }
  }
  return undefined
}

function inspectApproval(request: RpcRequest): { grant?: Grant; denied?: string } {
  if (!APPROVAL_METHODS.has(request.method)) return { denied: '不支持的审批请求' }
  const p = request.params
  if (request.method === COMMAND_APPROVAL) {
    if (p.kind !== undefined && !commandKind(p.kind)) return { denied: '无法核实命令审批的操作类型' }
    if (p.networkApprovalContext != null && !networkContext(p.networkApprovalContext)) return { denied: '无法核实联网目标' }
  }
  // The generated 0.179.0 type says grantRoot may request write access for the
  // remainder of the session. Neither accept nor the payload proves a one-shot scope.
  if (request.method === FILE_APPROVAL && p.grantRoot != null) {
    return { denied: '本插件只支持单次文件许可；无法证明此写入根目录请求仅在本次生效' }
  }
  const grant = grantProfile(request.method === EXTRA_APPROVAL ? request.params.permissions
    : request.method === COMMAND_APPROVAL ? request.params.additionalPermissions : undefined)
  if (!grant) return { denied: '附加权限包含无法安全识别的字段或限制' }
  if (!offers(request, 'accept')) return { grant, denied: '原生请求未提供单次允许选项；不写入持久规则' }
  if (request.method === EXTRA_APPROVAL && !hasGrant(grant)) return { grant, denied: '没有可授予的本回合附加权限' }
  return { grant }
}

/** Eligibility only: the caller must also check ownership and host authorization. */
export function canApproveOnce(request: RpcRequest): boolean {
  return inspectApproval(request).denied === undefined
}

function escapeDisplay(text: string): string {
  return text.replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export function permissionReason(request: RpcRequest, fileTargets?: readonly string[]): string {
  const p = request.params
  const kind = request.method === COMMAND_APPROVAL ? 'commandExecution'
    : request.method === FILE_APPROVAL ? 'fileChange' : request.method === EXTRA_APPROVAL ? 'permissions' : 'unknown'
  const { grant, denied } = inspectApproval(request)
  const display = (value: unknown): string => typeof value === 'string' && value.length ? escapeDisplay(JSON.stringify(value)) : '未提供'
  const details = [`Codex: ${kind}`, `发起者（原生线程）：${display(p.threadId)}`,
    `回合：${display(p.turnId)}`, `环境：${display(p.environmentId)}`,
    `目标项：${display(p.itemId)}`]
  const show = (label: string, value: unknown): void => {
    if (typeof value === 'string' && value.length) details.push(`${label}：${display(value)}`)
  }
  if (kind === 'commandExecution') {
    show('审批回调', p.approvalId)
    if (commandKind(p.kind)) show('操作', p.kind)
    show('命令', p.command)
    const network = networkContext(p.networkApprovalContext)
    if (network) details.push(`联网目标：${network.protocol} ${display(network.host)}`)
  }
  show('原因', p.reason)
  show('工作目录', p.cwd)
  const rootRequested = kind === 'fileChange' && p.grantRoot != null
  if (kind === 'fileChange') {
    const lines = checkedTargetLines(fileTargets)
    details.push(lines ? `文件目标（移动包含原路径和目的路径）：\n${lines.join('\n')}` : '文件目标：无法核实')
  }
  if (safeFilePath(p.grantRoot, true)) show('请求写入根目录', p.grantRoot)
  else if (rootRequested) details.push('请求写入根目录：无法安全展示')
  if (kind === 'permissions' || p.additionalPermissions != null) {
    details.push(`附加权限：${grant ? escapeDisplay(JSON.stringify(grant)) : '无法核实'}`)
  }
  details.push(rootRequested ? '有效期：无法证明仅本次；可能持续到会话结束，不授予写入根目录许可'
    : `有效期：${kind === 'permissions' ? '仅本回合' : '仅本次'}；不授予会话级许可或持久规则`)
  if (denied) details.push(`已拒绝：${denied}`)
  return details.join('\n')
}

/** `undefined` requires an RPC rejection, not a fabricated decision or response. */
export function permissionResult(request: RpcRequest, outcome: ApprovalOutcome): { decision: Decision } | { permissions: Grant; scope: 'turn' } | undefined {
  const { grant, denied } = inspectApproval(request)
  const approved = outcome === 'allowed-once' && denied === undefined
  if (request.method === EXTRA_APPROVAL) return { permissions: approved ? grant ?? {} : {}, scope: 'turn' }
  if (request.method === COMMAND_APPROVAL || request.method === FILE_APPROVAL) {
    if (approved) return { decision: 'accept' }
    const first = outcome === 'cancelled' ? 'cancel' : 'decline'
    const second = first === 'cancel' ? 'decline' : 'cancel'
    if (offers(request, first)) return { decision: first }
    if (offers(request, second)) return { decision: second }
  }
  return undefined
}
