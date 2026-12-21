/**
 * The model menu for Codex. The list comes from Codex itself
 * (`model/list`), is saved under DSH's home so the menu is complete right
 * after a restart, and offers the native default until it is known.
 * @module tavlo-plugins-codex/models
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { EffortLevel, ModelInfo } from './protocol.ts'
import type { AppServer } from './app-server.ts'
import { record, text } from './protocol.ts'
import { LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm'
import { DEFAULT_MODEL_ID } from './constants.ts'
import { isContextWindow } from './context-window.ts'

/** One menu entry. */
export interface CodexModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly efforts?: readonly EffortLevel[]
  readonly inputModalities?: readonly ('text' | 'image')[]
}

const EFFORT_LEVELS: readonly EffortLevel[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const MAX_MODEL_PAGES = 256

const EFFORT_NAMES: Readonly<Record<EffortLevel, string>> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}

/** Fetch Codex's complete native model catalog without creating a thread. */
export async function fetchCodexModels(server: Pick<AppServer, 'request'>): Promise<ModelInfo[]> {
  const models = new Map<string, ModelInfo>()
  let cursor: string | undefined
  const cursors = new Set<string>()
  for (let page = 0; page < MAX_MODEL_PAGES; page++) {
    const result = record(await server.request('model/list', { ...(cursor ? { cursor } : {}) }))
    if (!Array.isArray(result.data)) throw new Error('Codex returned invalid model-list data')
    for (const raw of result.data) {
      const model = record(raw)
      const id = text(model.model)
      const hidden = model.hidden === true
      const previous = models.get(id)
      // Do not merge conflicting capability lists. Prefer a visible record to a hidden duplicate.
      if (!id || previous && (!previous.hidden || hidden)) continue
      models.set(id, {
        model: id, displayName: text(model.displayName), description: text(model.description), hidden,
        ...(Array.isArray(model.inputModalities) ? { inputModalities: model.inputModalities.filter((m): m is string => typeof m === 'string') } : {}),
        ...(Array.isArray(model.supportedReasoningEfforts) ? {
          supportedReasoningEfforts: model.supportedReasoningEfforts.map(raw => ({ reasoningEffort: text(record(raw).reasoningEffort) })),
        } : {}),
      })
    }
    if (result.nextCursor != null && typeof result.nextCursor !== 'string') throw new Error('Codex returned an invalid model-list cursor')
    cursor = text(result.nextCursor) || undefined
    if (cursor === undefined) return [...models.values()]
    if (cursors.has(cursor)) throw new Error('Codex returned a repeated model-list cursor')
    cursors.add(cursor)
  }
  throw new Error(`Codex exceeded the model-list page limit (${MAX_MODEL_PAGES})`)
}

/** Narrow a DSH effort id to one Codex accepts. */
export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value)
}

function modelEfforts(options: ModelInfo['supportedReasoningEfforts']): EffortLevel[] | undefined {
  return options?.map(option => option.reasoningEffort).filter(isEffortLevel)
}

/** Resolve once for both the native turn and collaboration settings. Null leaves the choice to Codex. */
export function resolveCodexEffort(
  explicit: string | null | undefined,
  nativeDefault: string | null | undefined,
  model?: Pick<ModelInfo, 'model' | 'supportedReasoningEfforts'>,
): EffortLevel | null {
  // The thread's reported default is authoritative for that model, not a user override.
  if (explicit == null) return isEffortLevel(nativeDefault) ? nativeDefault : null
  if (!isEffortLevel(explicit)) throw new LlmError(`Tavlo 不支持推理档位 ${JSON.stringify(explicit)}。`, 'UNSUPPORTED_OPTION')
  const supported = modelEfforts(model?.supportedReasoningEfforts)
  // A missing list is unknown; an empty list explicitly advertises no efforts.
  if (model && supported && !supported.includes(explicit)) throw new LlmError(`Codex 模型 ${model.model} 不支持推理档位 ${explicit}。`, 'UNSUPPORTED_OPTION')
  return explicit
}

const FALLBACK_MODEL: CodexModel = { id: DEFAULT_MODEL_ID, name: 'Default', description: 'Codex 设置里的模型' }
/** Shown until Codex has reported its own list. */
export const FALLBACK_MODELS: readonly CodexModel[] = [FALLBACK_MODEL]

function orderedCatalog(entries: readonly CodexModel[]): CodexModel[] {
  const unique = new Map<string, CodexModel>()
  for (const entry of entries) if (!unique.has(entry.id)) unique.set(entry.id, entry)
  const first = unique.get(DEFAULT_MODEL_ID) ?? FALLBACK_MODEL
  unique.delete(DEFAULT_MODEL_ID)
  return [first, ...unique.values()]
}

/** Codex's answer → menu entries. `default` always stays first. */
export function fromModelInfo(models: readonly ModelInfo[]): CodexModel[] {
  const entries = models.flatMap((model): CodexModel[] => {
    if (typeof model.model !== 'string' || model.model.length === 0 || model.hidden) return []
    const efforts = [...new Set(modelEfforts(model.supportedReasoningEfforts))]
    return [
      {
        id: model.model,
        name: model.displayName.length > 0 ? model.displayName : model.model,
        ...(model.description.length > 0 ? { description: model.description } : {}),
        ...(efforts.length > 0 ? { efforts } : {}),
        ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities.filter((m): m is 'text' | 'image' => m === 'text' || m === 'image') }),
      },
    ]
  })
  return orderedCatalog(entries)
}

function readModel(value: unknown): CodexModel | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { id, name, description, efforts, inputModalities } = value as Record<string, unknown>
  if (typeof id !== 'string' || id.length === 0 || typeof name !== 'string') return undefined
  const levels = Array.isArray(efforts)
    ? [...new Set(efforts.filter(isEffortLevel))]
    : []
  return {
    id,
    name,
    ...(typeof description === 'string' ? { description } : {}),
    ...(levels.length > 0 ? { efforts: levels } : {}),
    ...(Array.isArray(inputModalities) ? { inputModalities: inputModalities.filter((m): m is 'text' | 'image' => m === 'text' || m === 'image') } : {}),
  }
}

const CACHE_VERSION = 2

/** Parse the cache file; anything malformed reads as no cache. */
export function parseModelCache(text: string): CodexModel[] | undefined {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null) return undefined
  const { version, models } = data as Record<string, unknown>
  if (version !== CACHE_VERSION || !Array.isArray(models)) return undefined
  const read = models.map(readModel)
  if (read.length === 0 || read.some((model) => model === undefined)) return undefined
  return orderedCatalog(read.filter((model) => model !== undefined))
}

/** The model list for one provider route. */
export class ModelCatalog {
  private models: readonly CodexModel[] = FALLBACK_MODELS
  private learned = false
  private defaultModel: string | undefined
  private readonly contextWindows = new Map<string, number>()
  private writing: Promise<void> = Promise.resolve()

  constructor(
    private readonly provider: string,
    private readonly cachePath: string,
    private readonly onUpdated: () => void,
    private readonly warn: (message: string) => void,
  ) {}

  /** Whether Codex's own list has been seen, in this run or a saved one. */
  get known(): boolean {
    return this.learned
  }

  /** Fill the menu from the saved list, unless Codex already answered. */
  async restore(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.cachePath, 'utf8')
    } catch (error: unknown) {
      if ((error as { code?: unknown }).code !== 'ENOENT') this.warn(`could not read model cache: ${String(error)}`)
      return
    }
    const models = parseModelCache(text)
    if (models === undefined || this.learned) return
    this.models = models
    this.learned = true
    this.onUpdated()
  }

  /** Take Codex's list; saves and notifies only when it changed. */
  update(info: readonly ModelInfo[]): void {
    const models = fromModelInfo(info)
    if (models.length === 0) return
    const changed = JSON.stringify(models) !== JSON.stringify(this.models)
    this.models = models
    this.learned = true
    if (!changed) return
    this.onUpdated()
    this.save(models)
  }

  list(): LlmModelInfo[] {
    return this.models.map((model) => ({
      provider: this.provider,
      id: model.id,
      name: model.name,
      ...(model.description === undefined ? {} : { description: model.description }),
      inputModalities: this.modalities(model.id),
    }))
  }

  name(id: string): string {
    return this.models.find((model) => model.id === id)?.name ?? id
  }
  modalities(id: string): readonly ('text' | 'image')[] {
    return this.models.find(model => model.id === (id === DEFAULT_MODEL_ID ? this.defaultModel : id))?.inputModalities ?? ['text']
  }
  setDefault(model: string): void {
    if (this.defaultModel === model) return
    this.defaultModel = model
    this.onUpdated()
  }

  reasoning(id: string): LlmModelReasoningInfo | undefined {
    const efforts = this.models.find((model) => model.id === (id === DEFAULT_MODEL_ID ? this.defaultModel : id))?.efforts
    if (efforts === undefined || efforts.length === 0) return undefined
    return { efforts: efforts.map((level) => ({ id: ReasoningEffortId(level), name: EFFORT_NAMES[level] })) }
  }

  /** Context capacity learned from Codex's native context report. */
  contextWindow(id: string): number | undefined {
    return this.contextWindows.get(id)
  }

  /** Store a provider route's actual context capacity and notify consumers. */
  updateContextWindow(id: string, contextWindow: number): void {
    if (!isContextWindow(contextWindow) || this.contextWindows.get(id) === contextWindow) return
    this.contextWindows.set(id, contextWindow)
    this.onUpdated()
  }

  private save(models: readonly CodexModel[]): void {
    const text = JSON.stringify({ version: CACHE_VERSION, models })
    this.writing = this.writing
      .then(async () => {
        const temporary = `${this.cachePath}.${randomUUID()}.tmp`
        await mkdir(dirname(this.cachePath), { recursive: true })
        try {
          await writeFile(temporary, text, 'utf8')
          await rename(temporary, this.cachePath)
        } catch (error: unknown) {
          await rm(temporary, { force: true })
          throw error
        }
      })
      .catch((error: unknown) => this.warn(`could not save model cache: ${String(error)}`))
  }
}
