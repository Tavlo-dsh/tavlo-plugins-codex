export interface DshQuestion {
  id: string
  question: string
  header?: string
  options?: { label: string; description?: string }[]
  multiSelect?: boolean
}
export interface DshAnswer { answers: readonly { id: string; selected: readonly string[]; custom?: string }[] }
export type AskQuestions = (questions: DshQuestion[], signal: AbortSignal) => Promise<DshAnswer | undefined>

type Fields = Record<string, unknown>
type CodexAnswers = { answers: Record<string, { answers: string[] }> }
type Submitted = { selected: string[]; custom?: string }

// Only inspect own JSON data. Do not interpret inherited fields or invoke accessors.
function object(value: unknown): Fields | undefined {
  if (!value || typeof value !== 'object') return
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return
  const fields: Fields = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    const entry = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !entry || !('value' in entry)) return
    fields[key] = entry.value
  }
  return fields
}

const plainText = (value: unknown): string => typeof value === 'string' ? value : ''
const nonblank = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const safeId = (id: unknown): id is string => nonblank(id) && id === id.trim() &&
  !/[\u0000-\u001f\u007f]/.test(id) && id !== 'prototype' && !Object.hasOwn(Object.prototype, id)
const hasOnly = (value: Fields, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key))

// Bind to the questions Tavlo actually projected, not to fields returned by DSH.
// Keep protocol-only flags out of the host's visible/persisted question objects.
const nativePolicies = new WeakMap<DshQuestion, { id: string; labels: ReadonlySet<string>; allowCustom: boolean }>()

export function toDshQuestions(input: Record<string, unknown>): DshQuestion[] {
  const raw = object(input)?.questions
  if (!Array.isArray(raw)) return []
  const rows = raw.map(object)
  const seen = new Set<string>(), ambiguous = new Set<string>()
  for (const q of rows) {
    if (!safeId(q?.id)) continue
    if (seen.has(q.id)) ambiguous.add(q.id)
    seen.add(q.id)
  }
  return rows.flatMap(q => {
    if (!q || !safeId(q.id) || ambiguous.has(q.id) || !nonblank(q.question) ||
      (q.isSecret !== undefined && q.isSecret !== false) ||
      (q.isOther !== undefined && typeof q.isOther !== 'boolean')) return []
    const labels = new Set<string>()
    const options: NonNullable<DshQuestion['options']> = []
    if (q.options != null) {
      if (!Array.isArray(q.options)) return []
      for (const rawOption of q.options) {
        const option = object(rawOption)
        if (!option || !nonblank(option.label)) continue // Legacy requests can include unavailable choices.
        if (labels.has(option.label)) return []
        labels.add(option.label)
        options.push({ label: option.label, description: plainText(option.description) })
      }
      if (q.options.length && !options.length) return []
    }
    const question = { id: q.id, question: q.question, header: plainText(q.header), ...(options.length ? { options } : {}) }
    nativePolicies.set(question, { id: q.id, labels, allowCustom: q.isOther !== false })
    return [question]
  })
}

function submitted(row: Fields): Submitted | undefined {
  if (!Array.isArray(row.selected) || (row.custom !== undefined && typeof row.custom !== 'string')) return
  const selected: string[] = []
  for (const value of row.selected) {
    if (typeof value !== 'string') return
    selected.push(value)
  }
  return { selected, custom: row.custom }
}

function indexAnswers(answer: unknown, allowed?: ReadonlySet<string>, strict = false): Map<string, Submitted> | undefined {
  const response = object(answer)
  if (!response || (strict && !hasOnly(response, ['answers'])) || !Array.isArray(response.answers)) return
  const entries = new Map<string, Submitted>(), seen = new Set<string>()
  for (const entry of response.answers) {
    const row = object(entry)
    if (!row || !safeId(row.id) || (allowed && !allowed.has(row.id))) {
      if (strict) return
      continue
    }
    if (seen.has(row.id)) {
      if (strict) return
      entries.delete(row.id)
      continue
    }
    seen.add(row.id)
    if (strict && !hasOnly(row, ['id', 'selected', 'custom'])) return
    const values = submitted(row)
    if (values) entries.set(row.id, values)
    else if (strict) return
  }
  return entries
}

/** Legacy mapper. Use filterCodexAnswers for a live reply bound to a question card. */
export function toCodexAnswers(answer: DshAnswer | undefined): CodexAnswers {
  const answers: CodexAnswers['answers'] = Object.create(null)
  for (const [id, { selected, custom }] of indexAnswers(answer) ?? []) {
    const values = [...selected.filter(nonblank), ...(nonblank(custom) ? [custom] : [])]
    if (values.length) answers[id] = { answers: values }
  }
  return { answers }
}

/** A skipped card or a card with no valid answers is not a Codex reply. */
export function filterCodexAnswers(questions: readonly DshQuestion[], answer: DshAnswer | undefined): CodexAnswers | undefined {
  const policies = questions.flatMap(question => {
    const policy = nativePolicies.get(question)
    return policy ? [policy] : []
  })
  const shown = new Set(policies.map(policy => policy.id))
  const entries = indexAnswers(answer, shown)
  if (!entries) return
  const answers: CodexAnswers['answers'] = Object.create(null)
  const counts = new Map<string, number>()
  for (const { id } of policies) counts.set(id, (counts.get(id) ?? 0) + 1)
  for (const { id, labels, allowCustom } of policies) {
    const row = entries.get(id)
    if (!row || counts.get(id) !== 1) continue
    const { selected, custom } = row
    if (selected.length > 1 || selected.some(value => !nonblank(value) || (labels.size > 0 && !labels.has(value))) ||
      (nonblank(custom) && (!allowCustom || (!labels.size && selected.length > 0)))) continue
    const values = [...selected, ...(nonblank(custom) ? [custom] : [])]
    if (values.length) answers[id] = { answers: values }
  }
  if (!Object.keys(answers).length) return
  return { answers }
}

type FieldValue = string | number | boolean | string[]
type Choice = { label: string; value: string | boolean }
type FormField = { question: DshQuestion; parse: (reply: Submitted) => FieldValue | undefined }
const annotations = ['type', 'title', 'description', 'default']
const numberText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const integerText = /^[+-]?\d+$/
const formDialects = new Set([
  'http://json-schema.org/draft-07/schema#',
  'https://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2020-12/schema',
])

function stringChoices(values: unknown, names?: unknown): Choice[] | undefined {
  if (!Array.isArray(values) || !values.length || (names !== undefined &&
    (!Array.isArray(names) || names.length !== values.length))) return
  const choices: Choice[] = []
  for (const [index, value] of values.entries()) {
    const label = names === undefined ? value : names[index]
    if (typeof value !== 'string' || !nonblank(label)) return
    choices.push({ label, value })
  }
  return distinctChoices(choices)
}

function titledChoices(value: unknown): Choice[] | undefined {
  if (!Array.isArray(value) || !value.length) return
  const choices: Choice[] = []
  for (const entry of value) {
    const option = object(entry)
    if (!option || !hasOnly(option, ['const', 'title']) || typeof option.const !== 'string' || !nonblank(option.title)) return
    choices.push({ label: option.title, value: option.const })
  }
  return distinctChoices(choices)
}

function distinctChoices(choices: Choice[]): Choice[] | undefined {
  if (new Set(choices.map(choice => choice.label)).size === choices.length &&
    new Set(choices.map(choice => choice.value)).size === choices.length) return choices
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function cardinality(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value) && value >= 0
}

function range(low: unknown, high: unknown, valid: (value: unknown) => value is number,
  fallbackLow: number, fallbackHigh: number): [number, number] | undefined {
  const min = low === undefined ? fallbackLow : low
  const max = high === undefined ? fallbackHigh : high
  if ((low === undefined || valid(low)) && (high === undefined || valid(high)) &&
    typeof min === 'number' && typeof max === 'number' && min <= max) return [min, max]
}

function scalar(reply: Submitted, allowCustom: boolean): string | undefined {
  if (reply.selected.length > 1 || (reply.custom && (!allowCustom || reply.selected.length))) return
  return reply.selected[0] ?? reply.custom
}

function compileField(id: string, raw: unknown, message: string): FormField | undefined {
  const field = object(raw)
  if (!field || (field.title !== undefined && typeof field.title !== 'string') ||
    (field.description !== undefined && typeof field.description !== 'string')) return
  const description = plainText(field.description)
  const question = [message, plainText(field.title) || id, description].filter(Boolean).join('\n')
  let choices: Choice[] | undefined
  let parse: FormField['parse']
  let multiSelect = false

  if (field.type === 'string' && (Object.hasOwn(field, 'enum') || Object.hasOwn(field, 'oneOf'))) {
    if (Object.hasOwn(field, 'oneOf')) {
      if (!hasOnly(field, [...annotations, 'oneOf'])) return
      choices = titledChoices(field.oneOf)
    } else {
      if (!hasOnly(field, [...annotations, 'enum', 'enumNames'])) return
      choices = stringChoices(field.enum, field.enumNames)
    }
    if (!choices || (field.default !== undefined && !choices.some(choice => choice.value === field.default))) return
    const values = new Map(choices.map(choice => [choice.label, choice.value]))
    parse = reply => values.get(scalar(reply, false) ?? '')
  } else if (field.type === 'string') {
    // Formats (including password) and other schema keywords require an external MCP UI.
    if (!hasOnly(field, [...annotations, 'minLength', 'maxLength'])) return
    const bounds = range(field.minLength, field.maxLength, cardinality, 0, Infinity)
    if (!bounds) return
    const [min, max] = bounds
    const valid = (value: unknown): value is string => {
      if (typeof value !== 'string') return false
      if (min === 0 && max === Infinity) return true
      let length = 0
      // JSON Schema counts Unicode code points, not UTF-16 code units.
      for (const _ of value) if (++length > max) return false
      return length >= min
    }
    if (field.default !== undefined && !valid(field.default)) return
    parse = reply => {
      const value = scalar(reply, true)
      if (valid(value)) return value
    }
  } else if (field.type === 'integer' || field.type === 'number') {
    if (!hasOnly(field, [...annotations, 'minimum', 'maximum'])) return
    const bounds = range(field.minimum, field.maximum, finite, -Infinity, Infinity)
    if (!bounds) return
    const [min, max] = bounds
    const integer = field.type === 'integer'
    const valid = (value: unknown): value is number => finite(value) && value >= min && value <= max &&
      (!integer || Number.isSafeInteger(value))
    if ((integer && Math.ceil(Math.max(min, Number.MIN_SAFE_INTEGER)) > Math.floor(Math.min(max, Number.MAX_SAFE_INTEGER))) ||
      (field.default !== undefined && !valid(field.default))) return
    parse = reply => {
      const value = scalar(reply, true)?.trim()
      if (value === undefined || !(integer ? integerText : numberText).test(value)) return
      const parsed = Number(value)
      if (valid(parsed)) return parsed
    }
  } else if (field.type === 'boolean') {
    if (!hasOnly(field, annotations) || (field.default !== undefined && typeof field.default !== 'boolean')) return
    choices = [{ label: 'true', value: true }, { label: 'false', value: false }]
    parse = reply => {
      const value = scalar(reply, false)
      if (value === 'true' || value === 'false') return value === 'true'
    }
  } else if (field.type === 'array') {
    // Codex 0.179.0 declares only homogeneous enum choices here, not arbitrary nested arrays.
    if (!hasOnly(field, [...annotations, 'items', 'minItems', 'maxItems'])) return
    const items = object(field.items)
    if (!items) return
    if (items.type === 'string' && hasOnly(items, ['type', 'enum'])) choices = stringChoices(items.enum)
    else if (hasOnly(items, ['anyOf'])) choices = titledChoices(items.anyOf)
    if (!choices) return
    const bounds = range(field.minItems, field.maxItems, cardinality, 0, choices.length)
    if (!bounds || bounds[0] > choices.length) return
    const [min, max] = bounds
    const values = new Map(choices.map(choice => [choice.label, String(choice.value)]))
    const declared = new Set(values.values())
    const validLength = (values: readonly unknown[]) => values.length >= min && values.length <= max &&
      new Set(values).size === values.length
    if (field.default !== undefined && (!Array.isArray(field.default) || !validLength(field.default) ||
      !Array.from(field.default).every(value => declared.has(value)))) return
    multiSelect = true
    parse = ({ selected, custom }) => {
      if (custom || !validLength(selected)) return
      const output: string[] = []
      for (const label of selected) {
        const value = values.get(label)
        if (value === undefined) return
        output.push(value)
      }
      return output
    }
  } else return

  return { question: { id, question, ...(choices ? { options: choices.map(({ label }) => ({ label })) } : {}),
    ...(multiSelect ? { multiSelect: true } : {}) }, parse }
}

const decline = Object.freeze({ action: 'decline', content: null, _meta: null } as const)
const accept = (content: Fields | null) => ({ action: 'accept', content, _meta: null })

/** A conservative bridge for Codex's flat MCP forms and manual URL acknowledgement. */
export async function answerElicitation(
  params: Record<string, unknown>, ask: AskQuestions, signal: AbortSignal,
): Promise<unknown> {
  const request = object(params)
  if (!request || signal?.aborted) return decline
  if (request.mode === 'url') {
    if (typeof request.url !== 'string' || !/^https?:\/\/[^/\\?#\s@]+(?=[/?#]|$)/i.test(request.url) ||
      /[\s\\\u0000-\u001f\u007f]/.test(request.url) || request.requestedSchema !== undefined || request.challenge !== undefined) return decline
    let target: URL
    try { target = new URL(request.url) } catch { return decline }
    if (target.username || target.password) return decline
    // The original URL may carry credentials in any path, query or fragment. Do not
    // send it, the remote prompt, or metadata into DSH; never open or submit it here.
    const response = await ask([{
      id: 'url', question: `外部服务（${target.origin}）请求你在可信入口自行操作；Tavlo 不会打开链接或代为认证。确认已完成后再选择“已完成”。`,
      options: [{ label: '已完成' }, { label: '取消' }],
    }], signal)
    const result = indexAnswers(response, new Set(['url']), true)?.get('url')
    return !signal?.aborted && result && scalar(result, false) === '已完成' ? accept(null) : decline
  }

  if (request.mode !== 'form' || request.url !== undefined || request.challenge !== undefined ||
    (request.message !== undefined && typeof request.message !== 'string')) return decline
  const schema = object(request.requestedSchema)
  if (!schema || schema.type !== 'object' || !hasOnly(schema, ['$schema', 'type', 'properties', 'required', 'additionalProperties']) ||
    (schema.$schema !== undefined && (typeof schema.$schema !== 'string' || !formDialects.has(schema.$schema))) ||
    (schema.additionalProperties !== undefined && schema.additionalProperties !== false)) return decline
  const props = object(schema.properties)
  if (!props) return decline
  const properties = Object.entries(props)
  if (!properties.length) return decline
  const fields = new Map<string, FormField>()
  for (const [id, raw] of properties) {
    if (!safeId(id)) return decline
    const field = compileField(id, raw, plainText(request.message))
    if (!field) return decline
    fields.set(id, field)
  }
  const required = new Set<string>()
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return decline
    for (const id of schema.required) {
      if (!safeId(id) || !fields.has(id) || required.has(id)) return decline
      required.add(id)
    }
  }

  const response = await ask([...fields.values()].map(field => field.question), signal)
  const entries = indexAnswers(response, new Set(fields.keys()), true)
  if (!entries || signal?.aborted) return decline
  const content: Fields = Object.create(null)
  for (const [id, field] of fields) {
    const reply = entries.get(id)
    if (!reply || (!reply.custom && (!reply.selected.length ||
      (reply.selected.length === 1 && reply.selected[0] === '')))) {
      if (required.has(id)) return decline
      continue
    }
    const parsed = field.parse(reply)
    if (parsed === undefined) return decline
    content[id] = parsed
  }
  return Object.keys(content).length ? accept(content) : decline
}
