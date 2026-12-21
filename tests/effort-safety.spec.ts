import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { CodexSession } from '../src/codex-session.ts'
import type { StepRequest } from '../src/codex-session.ts'
import { fetchCodexModels, fromModelInfo, ModelCatalog, resolveCodexEffort } from '../src/models.ts'
import { initialNativeState } from '../src/native-state.ts'
import type { ModelInfo } from '../src/protocol.ts'

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  rename: vi.fn().mockResolvedValue(undefined),
}))

const supported = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const row = (model: string, efforts?: readonly string[]): ModelInfo => ({
  model, displayName: model, description: '', inputModalities: ['text', 'image', 'audio'],
  ...(efforts === undefined ? {} : { supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })) }),
})

describe('Codex model capabilities', () => {
  it('offers one entry per visible model and only advertises shared capabilities', () => {
    const hidden = { ...row('hidden', supported), hidden: true }
    const entries = fromModelInfo([hidden, row('native', [...supported, 'persistent', 'high']), row('default'), row('native', ['ultra'])])
    expect(entries.map(entry => entry.id)).toEqual(['default', 'native'])
    expect(entries[1]).toMatchObject({ efforts: supported, inputModalities: ['text', 'image'] })
  })

  it('uses the same catalog capabilities for the native default alias as for its resolved model', () => {
    const catalog = new ModelCatalog('codex', 'effort-safety-unused.json', vi.fn(), vi.fn())
    catalog.update([row('native', ['medium', 'persistent'])])
    expect(catalog.reasoning('default')).toBeUndefined()
    catalog.setDefault('native')
    expect(catalog.reasoning('default')).toEqual(catalog.reasoning('native'))
    expect(catalog.reasoning('default')?.efforts.map(effort => effort.id)).toEqual(['medium'])
  })

  it('keeps absent model capability metadata distinct from an explicitly empty capability list', async () => {
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) => params.cursor === 'second'
      ? { data: [row('empty', [])], nextCursor: null }
      : { data: [row('unknown')], nextCursor: 'second' })
    const [unknown, empty] = await fetchCodexModels({ request })
    expect(unknown).not.toHaveProperty('supportedReasoningEfforts')
    expect(empty).toHaveProperty('supportedReasoningEfforts', [])
    expect(request.mock.calls).toEqual([['model/list', {}], ['model/list', { cursor: 'second' }]])
  })

  it('rejects a cursor cycle spanning three pages', async () => {
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) => ({
      data: [], nextCursor: params.cursor === 'a' ? 'b' : 'a',
    }))
    await expect(fetchCodexModels({ request })).rejects.toThrow('repeated model-list cursor')
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('rejects malformed pagination rather than certifying an incomplete catalog', async () => {
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) => params.cursor === 'second'
      ? { data: [], nextCursor: 99 }
      : { data: [row('first')], nextCursor: 'second' })
    await expect(fetchCodexModels({ request })).rejects.toThrow(/model-list cursor/)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('bounds pagination even when every cursor is new', async () => {
    let pages = 0
    const request = vi.fn(async () => {
      if (++pages > 256) throw new Error('fixture safety cutoff')
      return { data: [], nextCursor: `page-${pages}` }
    })
    await expect(fetchCodexModels({ request })).rejects.toThrow('model-list page limit')
    expect(pages).toBe(256)
  })
})

describe('Codex effort resolution', () => {
  it.each(supported)('preserves explicit %s if the selected native model advertises it', effort => {
    expect(resolveCodexEffort(effort, 'medium', row('native', supported))).toBe(effort)
  })

  it.each(['persistent', 'future-effort', ''])('rejects unknown explicit %j rather than replacing it', effort => {
    expect(() => resolveCodexEffort(effort, 'medium', row('native', [...supported, effort]))).toThrow(/档位.*不支持|不支持.*档位/)
  })

  it('rejects a known explicit level not declared by the selected model', () => {
    expect(() => resolveCodexEffort('high', 'medium', row('native', ['medium']))).toThrow(/档位.*不支持|不支持.*档位/)
    expect(() => resolveCodexEffort('high', null, row('native', []))).toThrow(/档位.*不支持|不支持.*档位/)
  })

  it('preserves established behavior when model/list capability metadata is unavailable', () => {
    expect(resolveCodexEffort('high', 'medium')).toBe('high')
    expect(resolveCodexEffort('high', 'medium', row('native'))).toBe('high')
    expect(resolveCodexEffort(undefined, 'medium', row('native', ['high']))).toBe('medium')
  })

  it.each([null, undefined, 'persistent', 'future-effort'])('delegates a missing or unrecognized native default (%s)', nativeDefault => {
    expect(resolveCodexEffort(undefined, nativeDefault, row('native', ['medium']))).toBeNull()
  })
})

const supportError = /档位|推理|effort|persistent/i
function modelSession(nativeDefault: string | undefined, models: ModelInfo[]) {
  const sentMessageIds = new Set<string>()
  const publishNativeState = vi.fn()
  const message = createUserMessage({ content: [{ type: 'text', text: 'fixture' }], source: { kind: 'user' } })
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const session = new CodexSession({
    dshSessionId: 'effort-safety', cwd: '/workspace', provider: 'codex', sentMessageIds,
    after: Promise.resolve(), cancelGraceMs: 100, publishNativeState,
    nativeState: { ...initialNativeState(), mode: { selected: 'plan', explicit: true, capability: 'supported' } },
    policy: () => ({}), readImage: async () => new Uint8Array(),
    onModels: vi.fn(), onContextWindow: vi.fn(), askQuestion: vi.fn(async () => undefined), warn: vi.fn(),
    startServer: handlers => ({
      notify: vi.fn(), respond: vi.fn(), reject: vi.fn(), close: vi.fn(async () => undefined),
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'thread/start') return { thread: { id: 'thread' }, model: 'native', reasoningEffort: nativeDefault }
        if (method === 'thread/goal/get') return { goal: null }
        if (method === 'thread/list') return { data: [], nextCursor: null }
        if (method === 'model/list') return { data: models, nextCursor: null }
        if (method === 'turn/start') {
          const turn = { id: 't1', status: 'completed' }
          handlers.notification({ method: 'turn/completed', params: { threadId: 'thread', turnId: turn.id, turn } })
          return { turn }
        }
        return {}
      },
    }),
  })
  const request = (reasoningEffort?: string, model = 'default'): StepRequest => ({
    messages: [{ ...message, role: 'user' }],
    model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }), currentTurnMessageIds: new Set([message.id]),
  })
  const send = async (reasoningEffort?: string, model?: string): Promise<void> => {
    for await (const _ of session.stream(request(reasoningEffort, model))) { /* drain the mocked turn */ }
  }
  return { session, request, send, calls, publishNativeState, messageId: message.id }
}

describe('Codex native turn and Plan requests', () => {
  it.each(['persistent', 'high'])('rejects unsupported explicit %s before sending or recording the input', async effort => {
    const f = modelSession('medium', [row('native', ['medium', 'persistent'])])
    try {
      await expect(f.send(effort)).rejects.toThrow(supportError)
      expect(f.calls.filter(call => call.method === 'turn/start')).toHaveLength(0)
      expect(f.session.sentMessageIds.size).toBe(0)
      expect(f.session.state.sentInputIds).toEqual([])
      expect(f.publishNativeState.mock.calls.some(([state]) => state.sentInputIds.includes(f.messageId))).toBe(false)
    } finally { await f.session.dispose() }
  })

  it.each([undefined, 'persistent', 'medium'])('keeps both fields aligned for native default %s', async nativeDefault => {
    const f = modelSession(nativeDefault, [row('native', ['medium'])])
    try {
      await f.send()
      const effort = nativeDefault === 'medium' ? 'medium' : null
      expect(f.calls.filter(call => call.method === 'turn/start').map(call => call.params)).toEqual([
        expect.objectContaining({ effort, collaborationMode: { mode: 'plan', settings: { model: 'native', reasoning_effort: effort, developer_instructions: null } } }),
      ])
    } finally { await f.session.dispose() }
  })

  it.each(supported.slice(2))('sends explicit Plan effort %s unchanged inside and outside collaboration settings', async effort => {
    const f = modelSession('medium', [row('native', supported)])
    try {
      await f.send(effort)
      expect(f.calls.filter(call => call.method === 'turn/start').map(call => call.params)).toEqual([
        expect.objectContaining({ effort, collaborationMode: { mode: 'plan', settings: { model: 'native', reasoning_effort: effort, developer_instructions: null } } }),
      ])
    } finally { await f.session.dispose() }
  })

  it('checks the selected model for Plan changes and cannot borrow another model’s default', async () => {
    const f = modelSession('medium', [row('native', ['medium']), row('other', ['high'])])
    try {
      await expect(f.session.setMode('default', f.request('medium', 'other'))).rejects.toThrow(supportError)
      expect(f.calls.filter(call => call.method === 'thread/settings/update')).toHaveLength(0)
      await f.session.setMode('plan', f.request(undefined, 'other'))
      expect(f.calls.filter(call => call.method === 'thread/settings/update').map(call => call.params)).toEqual([
        { threadId: 'thread', collaborationMode: { mode: 'plan', settings: { model: 'other', reasoning_effort: null, developer_instructions: null } } },
      ])
    } finally { await f.session.dispose() }
  })
})
