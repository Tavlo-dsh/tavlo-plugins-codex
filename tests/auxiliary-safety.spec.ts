import { describe, expect, it, vi } from 'vitest'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AuxiliaryRouter } from '../src/auxiliary.ts'
import type { AuxiliaryConfig, AuxiliaryLlm } from '../src/auxiliary.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'session-title': true
    compaction: true
  }
}

const subscription = 'openai-codex'
const unavailable = new Error('configured model is unavailable')
const chunk = (text: string): StreamChunk => ({ type: 'text-delta', index: 0, text })

function request(purpose: 'session-title' | 'compaction'): GenerateOptions {
  return {
    provider: 'codex',
    model: 'foreground-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Synthetic conversation' }] }],
    purpose,
    maxTokens: 64,
    reasoningEffort: ReasoningEffortId('xhigh'),
  }
}

function fakeLlm(providers: string[], fail?: (options: GenerateOptions) => boolean) {
  return {
    listProviders: vi.fn(() => providers.map(id => ({ id }))),
    listModels: vi.fn(async (_provider: string) => [{ id: 'discovered-model' }]),
    stream: vi.fn(async function* (options: GenerateOptions) {
      if (fail?.(options)) throw unavailable
      yield chunk(`${options.provider}/${options.model}`)
    }),
  } satisfies AuxiliaryLlm
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const received: StreamChunk[] = []
  for await (const item of stream) received.push(item)
  return received
}

describe('auxiliary subscription routing requires explicit selection', () => {
  it.each(['session-title', 'compaction'] as const)('does not discover or dispatch subscription for %s', async purpose => {
    const llm = fakeLlm([subscription, 'codex', 'claude-code'])
    const router = new AuxiliaryRouter(llm, { enabled: true, routes: [], discovery: true }, 'codex')

    await expect(collect(router.stream(request(purpose)))).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    expect(llm.listProviders).toHaveBeenCalledOnce()
    expect(llm.listModels).not.toHaveBeenCalled()
    expect(llm.stream).not.toHaveBeenCalled()
  })

  it.each(['session-title', 'compaction'] as const)('does not fall back to subscription after a bad configured model for %s', async purpose => {
    const llm = fakeLlm([subscription, 'ordinary'], options => options.provider === 'ordinary')
    const router = new AuxiliaryRouter(llm, {
      enabled: true, routes: [{ provider: 'ordinary', model: 'missing-model' }], discovery: true,
    }, 'codex')

    await expect(collect(router.stream(request(purpose)))).rejects.toBe(unavailable)
    expect(llm.listModels).not.toHaveBeenCalled()
    expect(llm.stream.mock.calls.map(([call]) => [call.provider, call.model])).toEqual([['ordinary', 'missing-model']])
  })

  it.each([true, false])('uses only the explicitly selected subscription model with discovery=%s', async discovery => {
    const llm = fakeLlm([subscription])
    const router = new AuxiliaryRouter(llm, {
      enabled: true, routes: [{ provider: subscription, model: 'selected-model' }], discovery,
    }, 'codex')
    const { reasoningEffort: _effort, ...input } = request('compaction')

    await expect(collect(router.stream(request('compaction')))).resolves.toEqual([chunk(`${subscription}/selected-model`)])
    expect(llm.listModels).not.toHaveBeenCalled()
    expect(llm.stream.mock.calls).toEqual([[{ ...input, provider: subscription, model: 'selected-model' }]])
  })

  it('still discovers and caches an ordinary provider even if subscription is listed first', async () => {
    const llm = fakeLlm([subscription, 'ordinary'])
    const router = new AuxiliaryRouter(llm, { enabled: true, routes: [], discovery: true }, 'codex')

    for (const purpose of ['session-title', 'compaction'] as const) {
      await expect(collect(router.stream(request(purpose)))).resolves.toEqual([chunk('ordinary/discovered-model')])
    }
    expect(llm.listModels.mock.calls).toEqual([['ordinary']])
    expect(llm.stream.mock.calls.map(([call]) => call.provider)).toEqual(['ordinary', 'ordinary'])
  })

  it('does not reuse a cached subscription model after its explicit selection is removed', async () => {
    const llm = fakeLlm([subscription], options => options.model === 'missing-model')
    const config: AuxiliaryConfig = {
      enabled: true, routes: [{ provider: subscription, model: 'selected-model' }], discovery: true,
    }
    const router = new AuxiliaryRouter(llm, config, 'codex')
    await expect(collect(router.stream(request('session-title')))).resolves.toEqual([chunk(`${subscription}/selected-model`)])

    config.routes = [{ provider: subscription, model: 'missing-model' }]
    await expect(collect(router.stream(request('compaction')))).rejects.toBe(unavailable)
    config.routes = []
    await expect(collect(router.stream(request('compaction')))).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    expect(llm.listModels).not.toHaveBeenCalled()
    expect(llm.stream.mock.calls.map(([call]) => [call.provider, call.model])).toEqual([
      [subscription, 'selected-model'], [subscription, 'missing-model'],
    ])
  })

  it.each(['codex', 'claude-code', 'custom-own-provider'])('rejects recursive route %s even when explicitly configured', provider => {
    const llm = fakeLlm([provider])
    expect(() => new AuxiliaryRouter(llm, {
      enabled: true, routes: [{ provider, model: 'selected-model' }], discovery: true,
    }, 'custom-own-provider')).toThrow(/own provider or another native-session provider/)
    expect(llm.listModels).not.toHaveBeenCalled()
    expect(llm.stream).not.toHaveBeenCalled()
  })
})
