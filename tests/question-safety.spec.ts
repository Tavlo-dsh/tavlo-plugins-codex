import { describe, expect, it, vi } from 'vitest'
import { answerElicitation, filterCodexAnswers, toCodexAnswers, toDshQuestions } from '../src/questions.ts'
import type { DshAnswer } from '../src/questions.ts'
const signal = () => new AbortController().signal
const decline = { action: 'decline', content: null, _meta: null }
const accept = (content: unknown) => ({ action: 'accept', content, _meta: null })
const form = (properties: object, required?: string[]) => ({
  mode: 'form', message: 'Configure', requestedSchema: { type: 'object', properties, required },
})
const answer = (id: string, ...selected: string[]) => ({ id, selected })
const askFor = (...answers: DshAnswer['answers']) => vi.fn(async () => ({ answers }))

describe('native question boundary', () => {
  it('retains safe mixed questions, drops colliding and prototype IDs, and never widens malformed choices to free text', () => {
    const fixture = {
      questions: [
        { id: 'public', question: 'Pick', options: [{ label: 'A', description: 'First' }, { label: '' }, { description: 'No label' }] },
        { id: 'hidden', isSecret: true, question: 'SYNTHETIC_HIDDEN' },
        { id: 'collision', question: 'Do not show' }, { id: 'collision', isSecret: true, question: 'SYNTHETIC_COLLISION' },
        { id: 'bad-options', question: 'Do not ask', options: [{ label: '' }] },
        { id: 'ambiguous', question: 'Do not ask', options: [{ label: 'A' }, { label: 'A', description: 'Different' }] },
        { id: '__proto__', question: 'Do not ask' }, { id: 'constructor', question: 'Do not ask' },
        { id: 'prototype', question: 'Do not ask' }, { id: 'toString', question: 'Do not ask' },
        { id: 'malformed-marker', question: 'Do not ask', isSecret: 'true' },
        { id: 'text', question: 'Write', options: null },
      ],
    }
    expect(toDshQuestions(fixture)).toEqual([
      { id: 'public', question: 'Pick', header: '', options: [{ label: 'A', description: 'First' }] },
      { id: 'text', question: 'Write', header: '' },
    ])
    expect(toDshQuestions({ questions: [{ id: 'secret', question: 'SYNTHETIC_HIDDEN', isSecret: true }] })).toEqual([])
  })

  it('binds submitted answers to visible IDs and allowed choices, preserving legacy and explicit-other positive paths', () => {
    const shown = toDshQuestions({ questions: [
      { id: 'only', header: 'Title', question: 'Pick one', isOther: false, isSecret: false, options: [{ label: 'A' }] },
      { id: 'explicit-other', question: 'Pick or write', isOther: true, options: [{ label: 'B' }] },
      { id: 'legacy', question: 'Legacy choice', options: [{ label: 'C' }] },
      { id: 'duplicate', question: 'Write' }, { id: 'skipped', question: 'Write' },
      { id: 'hidden', question: 'Never show', isSecret: true },
    ] })
    expect(filterCodexAnswers(shown, { answers: [
      answer('hidden', 'SYNTHETIC_HIDDEN_ANSWER'), answer('foreign', 'SYNTHETIC_FOREIGN'),
      answer('only', 'unlisted'), { id: 'explicit-other', selected: [], custom: 'Other' },
      { id: 'legacy', selected: ['C'], custom: 'Legacy note' }, answer('duplicate', 'x'), answer('duplicate', 'y'),
      answer('skipped'), answer('__proto__', 'SYNTHETIC_PROTOTYPE'),
    ] })).toEqual({ answers: { 'explicit-other': { answers: ['Other'] }, legacy: { answers: ['C', 'Legacy note'] } } })
    expect(filterCodexAnswers(shown, { answers: [answer('only', 'A')] })).toEqual({ answers: { only: { answers: ['A'] } } })
    expect(filterCodexAnswers(shown, { answers: [{ id: 'only', selected: ['A'], custom: 'not allowed' }] })).toBeUndefined()
    expect(filterCodexAnswers(shown, { answers: [answer('only', 'A', 'A')] })).toBeUndefined()
    expect(filterCodexAnswers(shown, { answers: [answer('skipped')] })).toBeUndefined()
    expect(filterCodexAnswers(shown, undefined)).toBeUndefined()
  })

  it('keeps the old mapper shape without serializing dangerous keys or empty placeholders', () => {
    const out = toCodexAnswers({ answers: [
      answer('__proto__', 'SYNTHETIC_PROTOTYPE'), answer('constructor', 'SYNTHETIC_PROTOTYPE'),
      answer('skip'), answer('blank', ''), answer('normal', 'A'),
    ] })
    expect(out).toEqual({ answers: { normal: { answers: ['A'] } } })
    expect(Object.getPrototypeOf(out.answers)).toBeNull()
    expect(toCodexAnswers(undefined)).toEqual({ answers: {} })
  })
})

describe('MCP external form boundary', () => {
  it('accepts existing scalar responses and maps an official titled oneOf choice back to its declared value', async () => {
    const ask = askFor(answer('flag', 'false'), answer('count', '5'), { id: 'name', selected: [], custom: '猫🐈' },
      answer('path', 'First'), answer('optional', ''))
    const params = form({
      flag: { type: 'boolean' }, count: { type: 'integer', minimum: 1, maximum: 5 },
      name: { type: 'string', minLength: 2, maxLength: 2 }, path: { type: 'string', oneOf: [{ const: 'internal-value', title: 'First' }] },
      optional: { type: 'number', default: 2 },
    }, ['flag', 'count', 'name', 'path'])
    const result = await answerElicitation(params, ask, signal())
    expect(result).toEqual(accept({ flag: false, count: 5, name: '猫🐈', path: 'internal-value' }))
    expect(ask.mock.calls).toHaveLength(1)
    expect(ask).toHaveBeenCalledWith(expect.arrayContaining([{ id: 'path', question: 'Configure\npath', options: [{ label: 'First' }] }]), expect.any(AbortSignal))
  })

  it('handles declared flat array enums, and rejects invalid labels, counts and duplicate selections', async () => {
    const params = form({
      colors: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['red', 'blue', 'green'] } },
      features: { type: 'array', items: { anyOf: [{ const: 'f1', title: 'Feature 1' }, { const: 'f2', title: 'Feature 2' }] } },
      plain: { type: 'string', enum: ['r', 'b'], enumNames: ['Red', 'Blue'] },
    }, ['colors'])
    const ask = askFor(answer('colors', 'green', 'red'), answer('features', 'Feature 2'), answer('plain', 'Red'))
    expect(await answerElicitation(params, ask, signal())).toEqual(accept({ colors: ['green', 'red'], features: ['f2'], plain: 'r' }))
    expect(ask).toHaveBeenCalledWith(expect.arrayContaining([
      { id: 'colors', question: 'Configure\ncolors', multiSelect: true, options: [{ label: 'red' }, { label: 'blue' }, { label: 'green' }] },
    ]), expect.any(AbortSignal))
    for (const values of [[], ['red', 'blue', 'green'], ['red', 'red'], ['unknown']]) {
      expect(await answerElicitation(params, askFor(answer('colors', ...values)), signal())).toEqual(decline)
    }
  })

  it.each([
    [{ type: 'integer', minimum: 1, maximum: 5 }, '9'],
    [{ type: 'integer', minimum: 1, maximum: 5 }, '0'],
    [{ type: 'integer' }, '9007199254740992'],
    [{ type: 'integer' }, '0x10'],
    [{ type: 'number' }, ' '],
    [{ type: 'number' }, 'Infinity'],
    [{ type: 'string', minLength: 3 }, 'x'],
    [{ type: 'string', maxLength: 1 }, '猫🐈'],
    [{ type: 'string', oneOf: [{ const: 'a', title: 'A' }] }, 'b'],
    [{ type: 'string', oneOf: [{ const: 'a', title: 'A' }] }, 'a'],
  ])('declines a value violating its declared field: %j %s', async (field, value) => {
    expect(await answerElicitation(form({ q: field }, ['q']), askFor(answer('q', value)), signal())).toEqual(decline)
  })

  it('rejects unsupported, ambiguous, secret and malformed schemas before exposing any card', async () => {
    const ask = askFor(answer('q', 'A'))
    const base = form({ q: { type: 'string' } }, ['q'])
    const badSchemas = [
      { ...base, mode: 'openai/form' }, { ...base, mode: 'unknown' },
      { ...base, requestedSchema: { ...base.requestedSchema, additionalProperties: true } },
      { ...base, requestedSchema: { ...base.requestedSchema, required: ['unknown'] } },
      { ...base, requestedSchema: { ...base.requestedSchema, required: ['q', 'q'] } },
      form({ safe: { type: 'string' }, secret: { type: 'string', format: 'password', description: 'SYNTHETIC_PASSWORD' } }),
      form({ safe: { type: 'string' }, secret: { type: 'string', isSecret: true, title: 'SYNTHETIC_SECRET' } }),
      form(JSON.parse('{"__proto__":{"type":"string"},"q":{"type":"string"}}')),
      form({ constructor: { type: 'string' } }),
      ...[
        { type: 'array', items: { type: 'string' } }, { type: 'object' }, { type: 'string', format: 'unknown' },
        { type: 'integer', minimum: 5, maximum: 1 }, { type: 'string', minLength: 1.5 },
        { type: 'string', pattern: '^x' }, { type: 'string', enum: ['A'], oneOf: [{ const: 'A', title: 'A' }] },
        { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'a', title: 'B' }] },
        { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'A' }] },
      ].map(q => form({ q }, ['q'])),
    ]
    for (const params of badSchemas) expect(await answerElicitation(params, ask, signal())).toEqual(decline)
    expect(ask).not.toHaveBeenCalled()
  })

  it('does not manufacture defaults or accept foreign, duplicate, malformed or ambiguous user responses', async () => {
    const params = form({ q: { type: 'string', default: 'not user input' } }, ['q'])
    for (const response of [
      [answer('q', 'A'), answer('foreign', 'B')], [answer('q', 'A'), answer('q', 'B')],
      [answer('q', 'A', 'B')], [{ id: 'q', selected: ['A'], custom: 'B' }],
      [answer('q', 'A'), answer('prototype', 'x')], [answer('q')],
    ]) expect(await answerElicitation(params, askFor(...response), signal())).toEqual(decline)
    expect(await answerElicitation(params, async () => undefined, signal())).toEqual(decline)
    expect(await answerElicitation(params, async () => ({ answers: [{ id: 'q', selected: 'A' }] } as unknown as DshAnswer), signal())).toEqual(decline)
    expect(await answerElicitation(form({ q: { type: 'string', default: 'not user input' } }), askFor(answer('q')), signal())).toEqual(decline)
  })

  it('does not prompt once aborted or accept a response returned after the supplied signal aborts', async () => {
    const params = form({ q: { type: 'string' } }, ['q'])
    const aborted = new AbortController()
    const lateAsk = vi.fn(async () => { aborted.abort(); return { answers: [answer('q', 'Late reply')] } })
    expect(await answerElicitation(params, lateAsk, aborted.signal)).toEqual(decline)
    expect(await answerElicitation(params, lateAsk, aborted.signal)).toEqual(decline)
    expect(lateAsk).toHaveBeenCalledOnce()
  })

  it('URL mode shows no query, fragment, path, message or metadata and only accepts an explicit completion choice', async () => {
    const params = { mode: 'url', message: 'SYNTHETIC_MESSAGE', elicitationId: 'SYNTHETIC_ID', _meta: { value: 'SYNTHETIC_META' },
      url: 'https://example.invalid/SYNTHETIC_PATH?token=SYNTHETIC_QUERY#SYNTHETIC_FRAGMENT' }
    const ask = askFor(answer('url', '已完成'))
    expect(await answerElicitation(params, ask, signal())).toEqual(accept(null))
    expect(ask).toHaveBeenCalledWith([expect.objectContaining({ id: 'url', options: [{ label: '已完成' }, { label: '取消' }] })], expect.any(AbortSignal))
    expect(JSON.stringify(ask.mock.calls)).not.toContain('SYNTHETIC_')
    for (const response of [
      [answer('url', '取消')], [answer('url', '已完成', '取消')], [{ id: 'url', selected: [], custom: '已完成' }],
      [answer('url', '已完成'), answer('url', '取消')], [answer('url', '已完成'), answer('other', 'X')],
    ]) expect(await answerElicitation(params, askFor(...response), signal())).toEqual(decline)
    for (const url of ['javascript:void(0)', 'https://user:synthetic@example.invalid/', '/relative']) {
      const blocked = askFor(answer('url', '已完成'))
      expect(await answerElicitation({ ...params, url }, blocked, signal())).toEqual(decline)
      expect(blocked).not.toHaveBeenCalled()
    }
  })
})
