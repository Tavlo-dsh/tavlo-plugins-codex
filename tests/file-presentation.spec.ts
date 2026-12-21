import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult, ToolResult } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { describe, expect, it, vi } from 'vitest'
import { createCodexTool } from '../src/codex-tool.ts'
import type { ToolOutcome } from '../src/events.ts'
import { fileChangeMirror, mirrorArgs } from '../src/mirror-args.ts'

const add = (diff = '+final\n', path = 'end.txt') => ({ path, kind: { type: 'add' }, diff })
const fileItem = (...changes: unknown[]) => ({ id: 'edit', type: 'fileChange', changes })
const draft = mirrorArgs(fileItem(add('DRAFT', 'draft.txt')))
const PRIVATE = 'SYNTHETIC_PRIVATE_FILE_FIELD'
const checkEntry = /\/codex (?:progress|patch)/

// Use the package's real defineTool, schema validator, projectors and commit
// boundary. Only the policy environment and native outcome are in memory.
async function execute(file: unknown, { args = draft, text = 'result', isError = false } = {}) {
  const waitForTool = vi.fn(async (): Promise<ToolOutcome> => ({ text, isError, file: file as ToolOutcome['file'] }))
  const tool = createCodexTool({ waitForTool })
  const receipts: ToolExecutionResult[] = []
  const pipeline = new ToolExecutionPipeline({
    tools: { checkGuards: () => undefined },
    waterfall: (...args: unknown[]) => (args.at(-1) as () => unknown)(),
    logger: { warn: vi.fn() },
    events: { dispatch: () => [(_: unknown, result: ToolExecutionResult) => { receipts.push(result) }] },
  } as unknown as ConstructorParameters<typeof ToolExecutionPipeline>[0], { get: name => name === tool.name ? tool : undefined })
  const prepared = await pipeline.prepare({ callId: ToolCallId('fixture-id'), name: tool.name, arguments: args, signal: new AbortController().signal })
  const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  const result = await pipeline.complete(prepared.exec, outcome)
  expect(waitForTool).toHaveBeenCalledOnce()
  expect(receipts).toHaveLength(1)
  expect(Object.isFrozen(result)).toBe(true)
  const replay = JSON.parse(JSON.stringify(result)) as ToolResult
  const card = tool.presentResult?.(args, { content: replay.content, isError: replay.isError, meta: replay.meta })
  return { result, card, tool }
}

describe('final file presentation through the DSH tool contract', () => {
  it('P02: keeps the final newline through both the host and in-memory projector paths', async () => {
    const body = 'alpha\nbeta\n', file = { changes: [add(body)] }
    const { tool, result, card } = await execute(file)
    expect(card).toMatchObject({ card: 'diff', diffs: [{ newText: body }] })
    if (result.isError) throw new Error('expected a successful file result')
    const content = tool.output.render(draft, result.value)
    const meta = tool.output.presentationMeta?.(draft, result.value)
    expect(tool.presentResult?.(draft, { content, meta, isError: false })).toEqual(card)
    expect(tool.presentResult?.(draft, { content, isError: false })?.card).toBe('generic')
    expect(tool.presentResult?.(draft, { content, meta, isError: true })?.card).toBe('generic')
  })

  it('P03: commits only final evidence and can restore it without the live receipt or initial diff', async () => {
    const file = { changes: [add()] }
    const { result, card, tool } = await execute(file)
    expect(result.isError).toBe(false)
    expect(tool.presentCall?.(draft)?.title).toMatch(/开始时快照.*最终结果/)
    expect(result.meta).toEqual({ title: 'Create end.txt', diffs: [{ path: 'end.txt', oldText: null, newText: '+final\n' }] })
    expect(result.content).toEqual([{ type: 'text', text: 'result' }])
    expect(card).toMatchObject({ card: 'diff', title: 'Create end.txt', diffs: [{ path: 'end.txt', oldText: null, newText: '+final\n' }] })
    expect(JSON.stringify({ result, card })).not.toContain('DRAFT')
    expect(draft.diffs?.[0]?.newText).toBe('DRAFT')
  })

  it('preserves blank files, deletion, literal signs and the final move destination', async () => {
    const file = { changes: [add('', 'blank'), { path: 'removed', kind: { type: 'delete' }, diff: 'gone\n' },
      { path: 'old', kind: { type: 'update', move_path: 'new' }, diff: '@@ -1 +1 @@\n---x\n+++x' }] }
    const { result, card } = await execute(file)
    expect(result.meta).not.toHaveProperty('file')
    expect(result.meta).toMatchObject({ diffs: [{ path: 'blank' }, { path: 'removed' }, { path: 'old' }] })
    expect(card).toMatchObject({ card: 'diff', diffs: [
      { path: 'blank', oldText: null, newText: '' }, { path: 'removed', oldText: 'gone\n', newText: '' },
      { path: 'old', oldText: '--x', newText: '++x' },
    ] })
    expect(card?.title).toContain('old → new')
  })

  it('keeps the final move or undecodable patch visible without inventing a diff', async () => {
    const moved = { path: 'a', kind: { type: 'update', move_path: 'b' } }
    const { card, result } = await execute({ changes: [moved] })
    expect(result.meta).toEqual({ file: { changes: [moved] } })
    expect(card).toMatchObject({ card: 'generic', title: 'Move a → b' })
    const raw = await execute({ changes: [{ ...moved, diff: 'UNPARSED' }] })
    expect(raw.card?.card).toBe('generic')
    expect(JSON.stringify(raw.card)).toContain('UNPARSED')
    expect(JSON.stringify(raw.card)).not.toContain('DRAFT')
    const mixed = await execute({ changes: [moved, add()] })
    expect(mixed.card?.card).toBe('generic')
    expect(JSON.stringify(mixed.card)).toContain('a → b')
    expect(JSON.stringify(mixed.card)).toContain('+final')
  })

  it('falls back to the bounded raw patch when a parsed hunk duplicates too much unchanged context', async () => {
    const diff = '@@ -1 +1 @@\n ' + 'x'.repeat(33_000)
    const file = { changes: [{ path: 'p', kind: { type: 'update', move_path: null }, diff }] }
    const { result, card } = await execute(file)
    expect(result.meta).not.toHaveProperty('diffs')
    expect(JSON.stringify(result.meta) === JSON.stringify({ file })).toBe(true)
    expect(card?.card).toBe('generic')
  })

  it('P05: preserves bounded previews with a truncation notice', async () => {
    const file = fileChangeMirror(fileItem(add('中'.repeat(66_000))))!.previewInput
    const { result, card } = await execute(file)
    const preview = card?.card === 'diff' ? card.diffs[0]?.newText : undefined
    expect(preview === file.changes[0]?.diff).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(result.meta))).toBeLessThanOrEqual(256 * 1024)
    expect(preview?.slice(-40)).toMatch(/truncat/i)
  })

  it('keeps final failure distinct from success, including on replay', async () => {
    const { result, card } = await execute({ changes: [add(PRIVATE)] }, { text: 'native failure', isError: true })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('native failure')
    expect(JSON.stringify({ result, card })).not.toContain(PRIVATE)
    expect(card?.card).not.toBe('diff')
    expect(JSON.stringify(card)).toMatch(checkEntry)
  })

  it('does not expose a restricted or absent final result as the draft', async () => {
    for (const file of [undefined, { changes: [] }, { changes: [{ ...add(PRIVATE), isSecret: true }] }]) {
      const { result, card } = await execute(file, { text: '受限内容未展示' })
      expect(result.isError).toBe(false)
      expect(result.meta).toBeNull()
      expect(JSON.stringify({ result, card })).not.toMatch(/DRAFT|SYNTHETIC_PRIVATE_FILE_FIELD/)
      expect(card?.card).toBe('generic')
      expect(JSON.stringify(card)).toMatch(checkEntry)
    }
  })

  it('does not trust arbitrary logged metadata even if the call arguments contain a plausible diff', async () => {
    const tool = createCodexTool({ waitForTool: vi.fn() })
    for (const meta of [undefined, null, {}, { file: { changes: [null] } },
      { diffs: [{ path: 'p', oldText: null, newText: PRIVATE, isSecret: true }] },
      { diffs: [{ path: 'p', oldText: null, newText: PRIVATE.repeat(4096) }] },
      { diffs: [{ path: 'p', oldText: null, newText: PRIVATE }, null] },
      { file: { changes: [{ path: 'p', kind: { type: 'update', move_path: true }, diff: PRIVATE }] } },
      { file: { changes: [{ ...add(PRIVATE), kind: { type: 'other' } }] } },
      { file: { changes: [{ ...add(PRIVATE), isSecret: true }] } },
      { file: { changes: [add(PRIVATE.repeat(4096))] } },
    ]) {
      const card = tool.presentResult?.(draft, { content: [], isError: false, meta } as ToolResult)
      expect(card?.card).toBe('generic')
      expect(JSON.stringify(card)).not.toMatch(/DRAFT|SYNTHETIC_PRIVATE_FILE_FIELD/)
      expect(JSON.stringify(card)).toMatch(checkEntry)
    }
  })

  it('bounds count, individual paths, total text, and actual serialized UTF-8 bytes before any result is committed', async () => {
    for (const changes of [Array.from({ length: 129 }, () => add('x')), [add('x', 'p'.repeat(4097))],
      [add('x'.repeat(32_768)), add('x'.repeat(32_769))], [add('\u0001'.repeat(65_536))],
      Array.from({ length: 32 }, () => add('', '路'.repeat(4096))),
    ]) {
      const { result, card } = await execute({ changes })
      expect(result.isError).toBe(false)
      expect(result.meta).toBeNull()
      expect(JSON.stringify(result).length).toBeLessThan(1024)
      expect(card?.card).toBe('generic')
      expect(JSON.stringify(card)).toMatch(checkEntry)
    }
  })

  it('does not let metadata change an unrelated terminal card', async () => {
    const args = mirrorArgs({ type: 'commandExecution', id: 'command', command: 'example' })
    const { result, card } = await execute({ changes: [add(PRIVATE)] }, { args, text: 'terminal text' })
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result)).not.toContain(PRIVATE)
    expect(card).toEqual({ card: 'terminal', output: 'terminal text' })
  })
})
