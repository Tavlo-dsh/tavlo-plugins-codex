import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import { describe, expect, it, vi } from 'vitest'
import { COMMAND_USAGE, codexCommand } from '../src/commands.ts'
import { NativeProgress } from '../src/native-progress.ts'
import { initialNativeState } from '../src/native-state.ts'

function setup() {
  const state = initialNativeState()
  const item = { threadId: 'thread:sub', turnId: 'round1', itemId: 'same', type: 'commandExecution', output: '', truncated: false, messages: [] }
  state.tools = {
    'tavlo_first': { ...item, status: 'waiting' },
    'tavlo_second': { ...item, turnId: 'round2', status: 'unknown' },
    'tavlo_third': { ...item, turnId: 'round3', status: 'completed', output: 'verified', messages: ['更正：已收到可信工具结果。'] },
    'thread:sub:legacy': { ...item, turnId: 'old', itemId: 'legacy', status: 'failed', patch: 'old patch' },
  }
  const resolve = vi.fn(() => { throw new Error('progress is read-only') })
  const definition = codexCommand({ state: () => state, resolve, rename: () => '' })
  const agent = { status: 'running' } as unknown as Agent
  const invoke = async (argument = '') => definition.handler({ agent, rawInput: `progress ${argument}`, signal: new AbortController().signal, attachments: [] } as unknown as CommandInvocation)
  return { invoke, resolve, state }
}

describe('/codex progress', () => {
  it('selects a real mirror callId and shows the original turn and current settlement status', async () => {
    const t = setup()
    const waiting = await t.invoke('tavlo_first')
    expect(waiting).toMatchObject({ kind: 'success', text: expect.stringMatching(/round1.*callId.*tavlo_first.*等待结果/) })
    expect(waiting).not.toMatchObject({ text: expect.stringContaining('round2') })
    expect(await t.invoke('tavlo_second')).toMatchObject({ kind: 'success', text: expect.stringContaining('结果未知') })
    expect(await t.invoke('tavlo_third')).toMatchObject({ kind: 'success', text: expect.stringMatching(/round3.*callId.*tavlo_third.*\nverified\n更正：/) })
    expect(t.resolve).not.toHaveBeenCalled()
  })

  it('retains the old item and thread:item query forms without guessing a callId', async () => {
    const t = setup()
    const native = await t.invoke('same')
    expect(native).toMatchObject({ text: expect.stringContaining('tavlo_first') })
    expect(native).toMatchObject({ text: expect.stringContaining('tavlo_second') })
    expect(await t.invoke('thread:sub:same')).toEqual(native)
    const legacy = await t.invoke('thread:sub:legacy')
    expect(legacy).toMatchObject({ text: expect.stringMatching(/old.*callId：未记录.*\nold patch/) })
    expect(await t.invoke('legacy')).toEqual(legacy)
  })

  it('reports omitted progress instead of treating a missing row as an execution result', async () => {
    const t = setup()
    t.state.diagnostics = [{ id: 'toolProgressCapacity', kind: 'progress', severity: 'warning', message: '工具进度已达 128 条上限；部分进度未记录。' }]
    expect(await t.invoke('tavlo_missing')).toMatchObject({ text: expect.stringMatching(/尚未观测到工具进度。\n.*128 条上限/) })
  })

  it('shows verified enrichment on the original row and advertises both new and old query forms', async () => {
    const t = setup()
    const key = 'tavlo_enriched'
    t.state.threadId = 'thread:sub'
    const progress = new NativeProgress(() => t.state, patch => { Object.assign(t.state, patch) })
    const complete = (output?: string) => ({ method: 'item/completed', params: { threadId: 'thread:sub', turnId: 'round1', item: {
      type: 'commandExecution', id: 'enriched', status: 'completed', ...(output ? { aggregatedOutput: output } : {}),
    } } })
    progress.notification(complete(), key)
    progress.notification(complete('verified enrichment'), key, true)
    const result = await t.invoke(key)
    expect(result).toMatchObject({ text: expect.stringMatching(/round1.*callId.*tavlo_enriched.*\nverified enrichment\n更正：/) })
    expect(result).toEqual(await t.invoke('enriched'))
    expect(COMMAND_USAGE).toContain('progress [callId|itemId|threadId:itemId]')
  })

  it('points an MCP call without projected output to its result card and distinguishes a stop request', async () => {
    const t = setup()
    const original = t.state.tools.tavlo_first!
    t.state.tools.tavlo_mcp = { ...original, type: 'mcpToolCall', itemId: 'mcp', status: 'completed' }
    t.state.tools.tavlo_requested = { ...original, itemId: 'req', status: 'interruptRequested' }
    t.state.tools.tavlo_interrupted = { ...original, itemId: 'finished', status: 'interrupted' }
    expect(await t.invoke('tavlo_mcp')).toMatchObject({ text: expect.stringMatching(/工具结果卡.*tavlo_mcp/) })
    const requested = await t.invoke('tavlo_requested')
    expect(requested).toMatchObject({ text: expect.stringContaining('已请求中止') })
    expect(requested).not.toMatchObject({ text: expect.stringContaining('已中断') })
    expect(await t.invoke('tavlo_interrupted')).toMatchObject({ text: expect.stringContaining('已中断') })
  })

  it('can find a conflict by an evicted mirror call ID without pretending the old row still exists', async () => {
    const t = setup(), key = 'tavlo_reclaimed'
    t.state.tools['other:item'] = { ...t.state.tools.tavlo_first!, itemId: key, turnId: 'unrelated-row' }
    const progress = new NativeProgress(() => t.state, patch => { Object.assign(t.state, patch) })
    progress.mark(key, 'conflict', 'test evidence')
    const result = await t.invoke(key)
    expect(result).toMatchObject({ text: expect.stringMatching(/tavlo_reclaimed.*结果冲突/) })
    expect(result).not.toMatchObject({ text: expect.stringContaining('unrelated-row') })
    expect(await t.invoke('tavlo_first')).not.toMatchObject({ text: expect.stringContaining(key) })
    expect(t.state.tools[key]).toBeUndefined()
  })
})
