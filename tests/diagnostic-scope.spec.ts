import { describe, expect, it } from 'vitest'
import { NativeDiagnostics, classifyFailure } from '../src/native-diagnostics.ts'
import { initialNativeState, type NativeState } from '../src/native-state.ts'

const reached = 'rate_limit_reached'
const low = { usedPercent: 1, windowDurationMins: null, resetsAt: null }
const sample = 'SYNTHETIC_PRIVATE_DIAGNOSTIC'
function fixture(initial: NativeState['diagnostics'] = []) {
  const state: NativeState = { ...initialNativeState(), threadId: 'root', diagnostics: initial }
  const d = new NativeDiagnostics(() => state, rows => { state.diagnostics = rows })
  const note = (method: string, params: Record<string, unknown>) => d.notification({ method, params })
  const mcp = (environmentId: string | null, status: string, name = 's', threadId: string | null = null) =>
    note('mcpServer/startupStatus/updated', { threadId, name, environmentId, status, error: null, failureReason: null })
  const limit = (limitId: string | null, rateLimitReachedType: string | null, extra: Record<string, unknown> = {}) =>
    note('account/rateLimits/updated', { rateLimits: { limitId, rateLimitReachedType,
      primary: null, secondary: null, spendControlReached: null, credits: null, ...extra } })
  return { d, state, note, mcp, limit, ids: () => state.diagnostics.map(entry => entry.id) }
}

describe('B10: only a matching recovery clears a native diagnostic', () => {
  it('scopes MCP startup failures by environment and server, including delimiter-like names', () => {
    const f = fixture()
    f.mcp('envA', 'failed')
    const envA = f.ids()
    expect(envA).toHaveLength(1)
    f.mcp('envB', 'ready')
    expect(f.ids()).toEqual(envA)
    f.mcp('envB', 'failed'); f.mcp('envB', 'failed')
    f.mcp('envA', 'failed', 's:x'); f.mcp('envA:s', 'failed', 'x')
    expect(new Set(f.ids()).size).toBe(4)
    f.mcp('envA', 'ready', 's:x'); f.mcp('envA:s', 'ready', 'x')
    f.mcp('envB', 'ready'); f.mcp('envA', 'starting')
    expect(f.ids()).toEqual(envA)
    f.mcp('envA', 'ready')
    expect(f.ids()).toEqual([])
  })

  it('keeps global, registered and unrelated thread notifications separate', () => {
    const f = fixture()
    f.mcp('dev', 'failed', 's', 'root')
    f.mcp('dev', 'ready', 's', null)
    f.mcp('dev', 'ready', 's', 'foreign')
    f.mcp('dev', 'ready', 's', '__proto__')
    expect(f.ids()).toHaveLength(1)
    f.mcp('dev', 'ready', 's', 'root')
    expect(f.ids()).toEqual([])
  })

  it('isolates quota buckets, unscoped notifications and a diagnosed turn failure', () => {
    const f = fixture()
    f.limit('A', reached)
    const a = f.ids()
    expect(a).toHaveLength(1)
    f.limit('B', null, { primary: low }); f.limit(null, null, { primary: low })
    expect(f.ids()).toEqual(a)
    f.limit('B', reached); f.limit(null, reached)
    const failure = classifyFailure('usageLimitExceeded', 'turn-failure')
    f.d.set(failure)
    expect(new Set(f.ids()).size).toBe(4)
    for (const id of ['A', 'B', null]) f.limit(id, null, { primary: low })
    expect(f.state.diagnostics).toEqual([failure])
  })

  it('does not treat missing, invalid or still-limited windows as a recovery', () => {
    const f = fixture()
    f.limit('A', reached)
    for (const primary of [null, {}, { usedPercent: -1 }, { usedPercent: '1' }, { usedPercent: NaN }, { usedPercent: 100 }]) {
      f.limit('A', null, { primary })
      expect(f.ids()).toHaveLength(1)
    }
    f.limit('A', null, { primary: low, secondary: { usedPercent: 100 } })
    expect(f.ids()).toHaveLength(1)
    f.limit('A', null, { primary: low, secondary: low })
    expect(f.ids()).toHaveLength(0)
  })

  it('does not infer spend-control or credit recovery from a sparse low window', () => {
    const f = fixture()
    f.limit('A', null, { spendControlReached: true })
    f.limit('B', 'workspace_member_credits_depleted')
    f.limit('A', null, { primary: low }); f.limit('B', null, { primary: low })
    expect(f.ids()).toHaveLength(2)
    f.limit('A', null, { spendControlReached: false })
    expect(f.ids()).toHaveLength(1)
    f.limit('B', null, { credits: { hasCredits: true, unlimited: false, balance: null } })
    expect(f.ids()).toHaveLength(0)
  })

  it('matches legacy unscoped warnings only with unscoped recoveries, never a quota failure', () => {
    const f = fixture([
      { id: 'mcp:s', kind: 'mcp', severity: 'warning', message: 'old MCP' },
      { id: 'quota', kind: 'quota', severity: 'warning', message: 'old quota' },
    ])
    f.mcp('test', 'ready'); f.limit('test', null, { primary: low })
    expect(f.ids()).toHaveLength(2)
    f.mcp(null, 'ready'); f.limit(null, null, { primary: low })
    expect(f.ids()).toEqual([])
    const failure = classifyFailure('usageLimitExceeded', 'budget reached')
    f.d.set(failure); f.limit(null, null, { primary: low })
    expect(f.state.diagnostics).toEqual([failure])
  })

  it('keeps account checks separate from failed turns and avoids rewriting unrelated old warning ids', () => {
    const f = fixture([{ id: 'mcp:docs', kind: 'mcp', severity: 'warning', message: 'MCP unavailable' }])
    const failure = classifyFailure('unauthorized', 'expired token')
    f.d.set(failure)
    f.d.set({ id: 'auth', kind: 'auth', severity: 'warning', message: '未登录' })
    expect(f.ids()).toHaveLength(3)
    f.d.remove('auth')
    expect(f.ids()).toEqual(['mcp:docs', failure.id])
  })
})

describe('diagnostic privacy and failure classification', () => {
  it('recognizes protocol HTTP variants and spend limits without echoing untrusted codes', () => {
    expect(classifyFailure({ httpConnectionFailed: { httpStatusCode: 429 } }, 'x')).toMatchObject({ id: 'quota', severity: 'error' })
    expect(classifyFailure({ responseStreamDisconnected: { httpStatusCode: 401 } }, 'x')).toMatchObject({ id: 'auth' })
    expect(classifyFailure('projectSpendLimitExceeded', 'x')).toMatchObject({ id: 'quota' })
    expect(classifyFailure({ arbitrary: { httpStatusCode: 429 } }, 'x')).toMatchObject({ id: 'turn' })
    expect(JSON.stringify(classifyFailure(sample, 'x'))).not.toContain(sample)
    expect(classifyFailure('other', 'fixture-turn-failure').details).toBe('fixture-turn-failure')
    expect(classifyFailure('other', 'provider unavailable').details).toBe('provider unavailable')
  })

  it('drops protected notifications instead of echoing, overwriting or clearing state', () => {
    const f = fixture()
    f.mcp('a', 'failed')
    const before = f.state.diagnostics
    f.note('configWarning', { isSecret: true, summary: sample })
    f.note('warning', { moderation: { display: { mode: 'hide' } }, message: sample })
    f.note('mcpServer/startupStatus/updated', { isSecret: true, environmentId: 'a', status: 'ready', name: 's' })
    f.note('account/rateLimits/updated', { rateLimits: { isSecret: true, limitId: 'A', rateLimitReachedType: reached } })
    const hidden = { method: 'warning', params: { message: 'hidden' }, isSecret: true }
    f.d.notification(hidden)
    expect(f.state.diagnostics).toEqual(before)
  })

  it('does not infer a recovery from hidden account values or malformed registration scopes', () => {
    const f = fixture()
    f.mcp(null, 'failed'); f.limit('A', reached); f.limit('B', 'workspace_owner_credits_depleted')
    const failed = f.ids()
    f.note('mcpServer/startupStatus/updated', { environmentId: {}, status: 'ready', name: 's' })
    f.limit('A', null, { primary: { ...low, isSecret: true } })
    f.limit('B', null, { credits: { isSecret: true, hasCredits: true } })
    expect(f.ids()).toEqual(failed)
  })

  it('keeps credentials out of serialized errors, warning bodies, ids, and direct external details', () => {
    const f = fixture()
    const raw = `Authorization: Bearer ${sample}`
    f.d.set(classifyFailure('other', `request failed https://example.invalid?key=${sample}`))
    f.d.set({ id: 'agents-sync', kind: 'agents', severity: 'warning', message: '同步失败', details: raw })
    f.note('guardianWarning', { message: raw, details: sample })
    f.note('configWarning', { summary: `login token=${sample}`, details: raw })
    f.note('mcpServer/startupStatus/updated', { name: 'docs', environmentId: 'prod', status: 'failed', error: raw })
    f.note('windowsSandbox/setupCompleted', { success: false, error: raw })
    f.limit('A', `bad reason ${sample}`)
    expect(f.ids().length).toBeGreaterThanOrEqual(5)
    expect(JSON.stringify(f.state.diagnostics)).not.toContain(sample)
  })
})
