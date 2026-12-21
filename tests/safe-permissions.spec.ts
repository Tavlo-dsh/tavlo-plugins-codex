import { describe, expect, it } from 'vitest'
import * as permissions from '../src/permissions.ts'
import type { RpcRequest } from '../src/protocol.ts'

const command = 'item/commandExecution/requestApproval'
const file = 'item/fileChange/requestApproval'
const extra = 'item/permissions/requestApproval'
function request(method: string, params: Record<string, unknown> = {}): RpcRequest {
  return { method, id: 21, params }
}

describe('native approval decision intersection', () => {
  it('D02: does not invent accept when the server offers only negative choices', () => {
    const message = request(command, { threadId: 'kid', kind: 'writeStdin', command: 'example', approvalId: 'a',
      availableDecisions: ['decline', 'cancel'], additionalPermissions: { network: { enabled: true }, fileSystem: null } })
    expect(permissions.permissionResult(message, 'allowed-once')).toEqual({ decision: 'decline' })
    expect(permissions.canApproveOnce(message)).toBe(false)
    const reason = permissions.permissionReason(message)
    for (const detail of ['kid', 'writeStdin', 'example', '已拒绝', 'network']) expect(reason).toContain(detail)
  })

  it('accepts only an exact one-shot decision and never sends a persistent rule', () => {
    const proposed = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['node'] } }
    const persistentNetwork = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.invalid', action: 'allow' } } }
    expect(permissions.permissionResult(request(command, { availableDecisions: ['acceptForSession', proposed, persistentNetwork] }), 'allowed-once')).toBeUndefined()
    const allowed = request(command, { availableDecisions: [proposed, 'acceptForSession', 'accept', 'decline'] })
    expect(permissions.canApproveOnce(allowed)).toBe(true)
    expect(permissions.permissionResult(allowed, 'allowed-once')).toEqual({ decision: 'accept' })
    expect(permissions.permissionResult(allowed, 'cancelled')).toEqual({ decision: 'decline' })
  })

  it('replies with an offered negative decision or no result, never an approval fallback', () => {
    const cancelOnly = request(file, { availableDecisions: ['cancel'] })
    expect(permissions.permissionResult(cancelOnly, 'unavailable')).toEqual({ decision: 'cancel' })
    expect(permissions.permissionResult(request(command, { availableDecisions: ['accept'] }), 'rejected')).toBeUndefined()
    expect(permissions.permissionResult(request(command, { availableDecisions: [] }), 'allowed-once')).toBeUndefined()
    expect(permissions.permissionResult(request(command, { availableDecisions: 'accept' }), 'allowed-once')).toBeUndefined()
    expect(permissions.permissionResult(request('other'), 'allowed-once')).toBeUndefined()
  })

  it('retains legacy positive and negative mappings when the optional list is absent or null', () => {
    for (const method of [command, file]) {
      const implicit = request(method, { proposedExecpolicyAmendment: ['node'] })
      expect(permissions.permissionResult(implicit, 'allowed-once')).toEqual({ decision: 'accept' })
      expect(permissions.permissionResult(implicit, 'unavailable')).toEqual({ decision: 'decline' })
      expect(permissions.permissionResult(request(method, { availableDecisions: null }), 'cancelled')).toEqual({ decision: 'cancel' })
    }
  })

  it('round-trips only validated 0.179.0 permission fields without erasing filesystem denies', () => {
    const message = request(extra, { scope: 'session', strictAutoReview: true, permissions: {
      network: { enabled: true, proxyCredentials: 'DO-NOT-COPY' },
      fileSystem: { write: ['D:\\temp'], read: null, globScanMaxDepth: 3, bogus: 'DO-NOT-COPY', entries: [
        { path: { type: 'path', path: 'D:\\temp', extra: 'DO-NOT-COPY' }, access: 'write', fake: 'DO-NOT-COPY' },
        { path: { type: 'glob_pattern', pattern: '**/.env' }, access: 'deny' },
        { path: { type: 'special', value: { kind: 'project_roots', subpath: 'src', bad: 'DO-NOT-COPY' } }, access: 'read' },
      ] }, other: 'DO-NOT-COPY',
    } })
    expect(permissions.permissionResult(message, 'allowed-once')).toEqual({ permissions: {
      network: { enabled: true }, fileSystem: { write: ['D:\\temp'], read: null, globScanMaxDepth: 3, entries: [
        { path: { type: 'path', path: 'D:\\temp' }, access: 'write' },
        { path: { type: 'glob_pattern', pattern: '**/.env' }, access: 'deny' },
        { path: { type: 'special', value: { kind: 'project_roots', subpath: 'src' } }, access: 'read' },
      ] },
    }, scope: 'turn' })
    expect(permissions.canApproveOnce(message)).toBe(true)
    expect(permissions.permissionResult(message, 'cancelled')).toEqual({ permissions: {}, scope: 'turn' })
    expect(permissions.permissionReason(message)).not.toContain('DO-NOT-COPY')
  })

  it('fails closed when a recognized field or restriction is malformed', () => {
    const invalid = { network: { enabled: 'true' }, fileSystem: { write: ['/fixture'] } }
    const missingDeny = { network: { enabled: true }, fileSystem: { write: ['/fixture'], entries: [
      { path: { type: 'future', pattern: '/fixture/excluded' }, access: 'deny' },
    ] } }
    for (const profile of [invalid, missingDeny, { fileSystem: { write: ['/okay', false] } }]) {
      expect(permissions.permissionResult(request(extra, { permissions: profile }), 'allowed-once')).toEqual({ permissions: {}, scope: 'turn' })
      const message = request(command, { additionalPermissions: profile })
      expect(permissions.permissionResult(message, 'allowed-once')).toEqual({ decision: 'decline' })
      expect(permissions.canApproveOnce(message)).toBe(false)
    }
    for (const message of [
      request(command, { kind: 'futureKind' }),
      request(command, { networkApprovalContext: { host: 'example.invalid', protocol: 'futureProtocol' } }),
      request(file, { grantRoot: { nested: '/outside' } }),
    ]) {
      expect(permissions.canApproveOnce(message)).toBe(false)
      expect(permissions.permissionResult(message, 'allowed-once')).toEqual({ decision: 'decline' })
      expect(permissions.permissionReason(message)).toContain('已拒绝')
    }
  })

  it('keeps the legacy turn grant subset but does not ask for an empty grant', () => {
    const scope = { network: { enabled: true }, fileSystem: { write: ['D:\\temp'], read: ['D:\\data'] }, extra: 1 }
    const expected = { network: { enabled: true }, fileSystem: { write: ['D:\\temp'], read: ['D:\\data'] } }
    expect(permissions.permissionResult(request(extra, { permissions: scope }), 'allowed-once')).toEqual({ permissions: expected, scope: 'turn' })
    expect(permissions.permissionResult(request(extra, { permissions: null }), 'allowed-once')).toEqual({ permissions: {}, scope: 'turn' })
    expect(permissions.canApproveOnce(request(extra, { permissions: { extra: true } }))).toBe(false)
    expect(permissions.canApproveOnce(request(extra, { permissions: { network: { enabled: false }, fileSystem: { read: [] } } }))).toBe(false)
  })

  it('displays known command, origin, environment, and duration without injecting new reason lines', () => {
    const message = request(command, { threadId: 'sub-thread', turnId: 't1', itemId: 'cmd-1', kind: 'command',
      environmentId: 'env-7', command: 'echo sample', cwd: '/fixture', reason: 'note\n伪造批准',
      networkApprovalContext: { host: 'example.invalid', protocol: 'https', secret: 'DO-NOT-COPY' },
      additionalPermissions: { network: { enabled: true, ignored: 'DO-NOT-COPY' } },
      availableDecisions: ['accept', 'decline'], proposedExecpolicyAmendment: ['DO-NOT-COPY'],
    })
    const reason = permissions.permissionReason(message)
    for (const detail of ['Codex: commandExecution', 'sub-thread', 'env-7', 'echo sample', '/fixture', 'example.invalid', '仅本次', 'network']) expect(reason).toContain(detail)
    expect(reason).not.toContain('DO-NOT-COPY')
    expect(reason).not.toContain('\n伪造批准')
  })
})

describe('one-shot file approval and target disclosure', () => {
  const patch = (changes: unknown, fields: Record<string, unknown> = {}) => ({ type: 'fileChange', id: 'f1', changes, ...fields })
  const change = (path: unknown, kind: unknown = { type: 'add' }) => ({ path, kind, diff: 'PRIVATE_DIFF' })

  it('refuses a requested write root even when Codex offers accept', () => {
    const message = request(file, { threadId: 'main', itemId: 'f1', grantRoot: 'D:\\temp', availableDecisions: ['accept', 'decline'] })
    expect(permissions.permissionResult(message, 'allowed-once')).toEqual({ decision: 'decline' })
    expect(permissions.canApproveOnce(message)).toBe(false)
    const reason = permissions.permissionReason(message)
    expect(reason).toContain(JSON.stringify('D:\\temp'))
    expect(reason).toContain('无法证明')
    expect(reason).not.toContain('有效期：仅本次')
    expect(permissions.permissionResult(request(file, { grantRoot: '/fixture', availableDecisions: ['accept'] }), 'allowed-once')).toBeUndefined()
    for (const grantRoot of [null, undefined]) {
      expect(permissions.canApproveOnce(request(file, { grantRoot }))).toBe(true)
      expect(permissions.permissionResult(request(file, { grantRoot }), 'allowed-once')).toEqual({ decision: 'accept' })
    }
  })

  it('discloses every file, including both sides of each move, without exposing the diff or unknown fields', () => {
    const item = patch([
      change('sub/new.txt'), change('D:\\work\\old.txt', { type: 'update', move_path: 'D:\\work\\renamed.txt', private: 'PRIVATE_KIND' }),
      change('/fixture/deleted.txt', { type: 'delete' }), change('/fixture/修改.txt', { type: 'update', move_path: null }),
    ], { private: 'PRIVATE_ITEM' })
    const targets = permissions.approvedFileTargets(item)
    expect(targets).toEqual(['sub/new.txt', 'D:\\work\\old.txt', 'D:\\work\\renamed.txt', '/fixture/deleted.txt', '/fixture/修改.txt'])
    const reason = permissions.permissionReason(request(file), targets)
    for (const target of targets ?? []) expect(reason).toContain(JSON.stringify(target))
    expect(reason).toContain('文件目标')
    expect(reason).not.toContain('PRIVATE_')
    expect(permissions.permissionReason(request(file))).toContain('文件目标：无法核实')
  })

  it('refuses incomplete, malformed, restricted, misleading or unbounded file lists', () => {
    const unsafe = [
      patch(undefined), patch([]), patch([change('/fixture/ok'), change('')]), patch([change(' ')]),
      patch([change('/fixture/a\nfake')]), patch([change('/fixture/a\u202Etxt')]),
      patch([change('/fixture/../outside')]), patch([change('C:relative.txt')]),
      patch([change('/fixture/.env')]), patch([change('/fixture/key.pem')]), patch([change('https://user:pass@example.invalid')]),
      patch([change('/fixture/ok', { type: 'future' })]), patch([change('/fixture/ok', { type: 'update' })]),
      patch([change('/fixture/ok', { type: 'add', move_path: '/fixture/conflict' })]),
      patch([change('/fixture/ok', { type: 'update', move_path: 'bad\0target' })]),
      patch([{ ...change('/fixture/private'), isSecret: true }]), patch([change('/fixture/private', { type: 'add', isSecret: true })]),
      patch([change('/fixture/private')], { result: { isSecret: true } }),
      patch([change('/fixture/private')], { moderation: { display: { mode: 'hide' } } }),
      patch(Array.from({ length: 80 }, (_, n) => change(`/fixture/${n}`))),
      patch(Array.from({ length: 10 }, (_, n) => change(`/fixture/${n}${'x'.repeat(450)}`))),
      patch([change('/fixture/' + 'x'.repeat(1000))]),
      { type: 'commandExecution', id: 'f1', changes: [change('/fixture/ok')] },
    ]
    for (const item of unsafe) expect(permissions.approvedFileTargets(item)).toBeUndefined()
    const reason = permissions.permissionReason(request(file), ['/fixture/ordinary', '/fixture/.env'])
    expect(reason).not.toContain('/fixture/.env')
    expect(reason).not.toContain('/fixture/ordinary')
  })
})
