import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NativeImageStore } from '../src/native-images.ts'
import { NativeProgress } from '../src/native-progress.ts'
import { initialNativeState, type NativeState } from '../src/native-state.ts'
import type { NativeItem } from '../src/protocol.ts'
import { terminalItem, ToolResults, type Receipt } from '../src/tool-results.ts'

const THREAD = 'fixture-thread'
const WAIT_MS = 25_000
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const ATTACHMENT = { attachmentId: AttachmentId('fixture-image'), mediaType: 'image/png' as const, bytes: Buffer.from(PNG, 'base64').length, width: 1, height: 1 }

const command = (id: string, output: string | null): NativeItem => ({ id, type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: output })
const mcp = (id: string, body: string): NativeItem => ({ id, type: 'mcpToolCall', status: 'completed', result: { content: [{ type: 'text', text: body }] }, error: null })
const image = (id: string): NativeItem => ({ id, type: 'imageGeneration', status: 'completed', result: PNG })

const registries: ToolResults[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  try {
    for (const results of registries.splice(0)) results.dispose()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

function setup({ imageStore, failFinal = false }: { imageStore?: NativeImageStore; failFinal?: boolean } = {}) {
  let state: NativeState = { ...initialNativeState(), threadId: THREAD }
  const publish = vi.fn((patch: Partial<NativeState>, final: boolean) => {
    if (failFinal && final) throw new Error('fixture final projection failed')
    state = { ...state, ...patch }
  })
  const progress = new NativeProgress(() => state, publish)
  const notify = vi.spyOn(progress, 'notification')
  const mark = vi.spyOn(progress, 'mark')
  const wake = vi.fn(), warn = vi.fn()
  const results = new ToolResults('fixture-owner', {
    progress, output: key => state.tools[key], imageStore: () => imageStore, wake, warn,
  })
  registries.push(results)

  function turn(turnId: string) {
    const signal = new AbortController().signal
    const announce = (item: NativeItem) => {
      const key = results.key(THREAD, turnId, item.id)
      const existing = results.get(key)
      if (existing) return { call: existing, isNew: false }
      const call = results.register(key, signal, item.type)
      // Same lookup/register boundary as CodexSession before it enqueues a mirror.
      progress.notification({ method: 'item/started', params: { threadId: THREAD, turnId, item: { id: item.id, type: item.type } } }, key)
      return { call, isNew: true }
    }
    const complete = (call: Receipt, item: NativeItem, snapshot = false) => {
      if (terminalItem(item, snapshot)) results.complete(call, THREAD, turnId, item)
    }
    return { signal, announce, complete, finish: () => results.finishTurn(signal) }
  }

  return { results, turn, publish, notify, mark, wake, progressFor: (call: Receipt) => state.tools[call.key] }
}

describe('ToolResults terminal evidence', () => {
  it('settles a trusted result even if publishing the final progress projection throws', () => {
    const f = setup({ failFinal: true }), turn = f.turn('one')
    const final = command('command', 'trusted stdout')
    const { call } = turn.announce(final)

    expect(() => turn.complete(call, final)).not.toThrow()
    expect(f.publish.mock.calls.some(([, isFinal]) => isFinal), 'the failing final projection was exercised').toBe(true)
    expect(call.outcome).toEqual({ isError: false, text: 'trusted stdout' })
    expect(f.wake).toHaveBeenCalledTimes(1)

    turn.complete(call, final)
    turn.finish()
    expect(f.wake).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([undefined, 'completed'])('does not accept an MCP completion with no result or error and status %s', status => {
    const f = setup(), turn = f.turn('one')
    const bare = { id: 'mcp', type: 'mcpToolCall', status, result: null, error: null, arguments: { input: 'not a result' } }
    const { call } = turn.announce(bare)

    expect.soft(terminalItem(bare, false), 'item/completed alone is not trusted evidence').toBe(false)
    turn.complete(call, bare)
    expect.soft(call.outcome).toBeUndefined()
    expect.soft(f.progressFor(call)?.status).toBe('inProgress')

    turn.finish()
    vi.advanceTimersByTime(WAIT_MS)
    expect(call.outcome).toMatchObject({ isError: true, text: expect.stringContaining('结果未知') })
  })

  it.each([
    ['missing command exit code', { ...command('invalid', 'not proof of exit'), exitCode: undefined }],
    ['string command exit code', { ...command('invalid', 'not proof of exit'), exitCode: '9' }],
    ['null dynamic success', { id: 'invalid', type: 'dynamicToolCall', status: 'completed', success: null, contentItems: [{ type: 'inputText', text: 'not proof of success' }] }],
  ] as const)('does not report success based on %s', (_label, item) => {
    const f = setup(), turn = f.turn('one')
    const { call } = turn.announce(item)
    expect(terminalItem(item, false)).toBe(false)
    expect(terminalItem(item, true)).toBe(false)
    turn.complete(call, item)
    turn.complete(call, item, true)
    expect(call.outcome).toBeUndefined()
    turn.finish()
    vi.advanceTimersByTime(WAIT_MS)
    expect(call.outcome).toMatchObject({ isError: true, text: expect.stringContaining('结果未知') })
  })

  it('treats two distinct MCP result bodies as conflicting and identical retransmissions as no-ops', () => {
    const f = setup(), turn = f.turn('one')
    const first = mcp('mcp', 'first body'), second = mcp('mcp', 'different body')
    const { call } = turn.announce(first)
    expect(terminalItem(first, false)).toBe(true)
    turn.complete(call, first)
    expect(call.outcome).toEqual({ isError: false, text: 'first body' })
    const delivered = call.outcome
    call.consumed = true

    turn.complete(call, mcp('mcp', 'first body'))
    expect(f.wake).toHaveBeenCalledTimes(1)
    turn.complete(call, second)
    expect(call.outcome).toMatchObject({ isError: true, text: expect.stringContaining('冲突') })
    expect(delivered).toEqual({ isError: false, text: 'first body' })
    expect(f.progressFor(call)?.status).toBe('conflict')

    const wakesAfterConflict = f.wake.mock.calls.length
    turn.complete(call, second)
    turn.complete(call, first)
    expect(f.notify.mock.calls.filter(([event]) => event.method === 'item/completed')).toHaveLength(1)
    expect(f.mark).toHaveBeenCalledTimes(1)
    expect(f.wake).toHaveBeenCalledTimes(wakesAfterConflict)
  })

  it.each(['actual stdout', ''])('fills in missing command output from its own completed result: %j', output => {
    const f = setup(), turn = f.turn('one')
    const bare = command('command', null), full = command('command', output)
    const { call } = turn.announce(bare)

    expect(terminalItem(bare, false), 'a valid exit code is trusted even when stdout is absent').toBe(true)
    turn.complete(call, bare)
    const delivered = call.outcome
    const placeholder = { isError: false, text: expect.stringMatching(/(?:退出码|exit code)\D*0\b/iu) }
    expect(delivered).toMatchObject(placeholder)
    call.consumed = true
    turn.finish()
    vi.advanceTimersByTime(WAIT_MS - 1)

    turn.complete(call, full)
    expect(call.outcome).toEqual({ isError: false, text: output })
    expect(f.progressFor(call)).toMatchObject({ status: 'completed', output })
    expect(delivered).toMatchObject(placeholder)

    const wakesAfterEnrichment = f.wake.mock.calls.length
    turn.complete(call, bare)
    turn.complete(call, full)
    expect(call.outcome).toEqual({ isError: false, text: output })
    expect(f.wake).toHaveBeenCalledTimes(wakesAfterEnrichment)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not let a full terminal snapshot override contradictory already-delivered command output', () => {
    const f = setup(), turn = f.turn('one')
    const first = command('command', 'not the snapshot'), snapshot = command('command', 'snapshot body')
    const { call } = turn.announce(first)
    turn.complete(call, first)
    const delivered = call.outcome
    call.consumed = true

    expect(terminalItem(snapshot, true)).toBe(true)
    turn.complete(call, snapshot, true)
    turn.finish()
    expect(call.outcome).toMatchObject({ isError: true, text: expect.stringContaining('冲突') })
    expect(f.progressFor(call)?.status).toBe('conflict')
    expect(delivered).toEqual({ isError: false, text: 'not the snapshot' })
  })

  it('flags a failed status paired with exit zero but respects a nonzero exit when the status is completed', () => {
    const f = setup(), turn = f.turn('one')
    const contradictory = { ...command('contradictory', null), status: 'failed' }
    const failed = { ...command('nonzero', null), exitCode: 9 }
    const conflict = turn.announce(contradictory).call, failure = turn.announce(failed).call

    turn.complete(conflict, contradictory)
    turn.complete(failure, failed)

    expect.soft(conflict.outcome).toMatchObject({ isError: true, text: expect.stringContaining('冲突') })
    expect.soft(f.progressFor(conflict)?.status).toBe('conflict')
    expect(failure.outcome).toMatchObject({ isError: true, text: expect.not.stringContaining('冲突') })
    expect(f.progressFor(failure)?.status).toBe('failed')
  })
})

describe('ToolResults image lifetime and capacity', () => {
  it('uses one deadline per finished turn, does not restart it for image duplicates, and does not import an image twice', async () => {
    const storage = Promise.withResolvers<typeof ATTACHMENT>()
    const save = vi.fn<NativeImageStore['save']>(() => storage.promise)
    const f = setup({ imageStore: { maxBytes: 1024, save } })
    const first = f.turn('first'), later = f.turn('later')
    const picture = image('same-id'), other = command('same-id', null), missing = command('missing-in-first', null)
    const pendingImage = first.announce(picture).call, pendingFirst = first.announce(missing).call
    first.complete(pendingImage, picture)
    first.complete(pendingImage, { ...picture })
    expect(save).toHaveBeenCalledExactlyOnceWith({ data: Buffer.from(PNG, 'base64'), mediaType: 'image/png', name: expect.any(String) })
    first.finish()
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(10_000)
    const pendingLater = later.announce(other).call
    expect(pendingLater.key).not.toBe(pendingImage.key)
    later.finish()
    first.finish()
    first.complete(pendingImage, picture)
    expect(vi.getTimerCount()).toBe(2)
    await vi.advanceTimersByTimeAsync(WAIT_MS - 10_000 - 1)
    for (const call of [pendingImage, pendingFirst, pendingLater]) expect(call.outcome).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)
    expect(pendingImage.outcome).toMatchObject({ isError: false, text: expect.stringContaining('图片预览保存超时') })
    expect(pendingImage.outcome?.images).toBeUndefined()
    expect(pendingFirst.outcome).toMatchObject({ isError: true, text: expect.stringContaining('结果未知') })
    expect(pendingLater.outcome).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)

    first.complete(pendingImage, picture)
    storage.resolve(ATTACHMENT)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(pendingImage.outcome?.images).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(1)
    expect(pendingLater.outcome).toMatchObject({ isError: true, text: expect.stringContaining('结果未知') })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disposes pending deadlines, erases lookups, and ignores attachment delivery after disposal', async () => {
    const storage = Promise.withResolvers<typeof ATTACHMENT>()
    const save = vi.fn<NativeImageStore['save']>(() => storage.promise)
    const f = setup({ imageStore: { maxBytes: 1024, save } })
    const one = f.turn('one'), two = f.turn('two'), picture = image('picture')
    const { call } = one.announce(picture)
    const missing = two.announce(command('missing', null)).call
    one.complete(call, picture)
    one.finish()
    two.finish()
    expect(vi.getTimerCount()).toBe(2)

    f.results.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(f.results.get(call.key)).toBeUndefined()
    expect(f.results.get(missing.key)).toBeUndefined()
    f.wake.mockClear()
    one.complete(call, picture)
    storage.resolve(ATTACHMENT)
    await vi.advanceTimersByTimeAsync(WAIT_MS + 1)
    expect(f.wake).not.toHaveBeenCalled()
    expect(call.outcome).toBeUndefined()
    expect(missing.outcome).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('admits 300 consecutive consumed turns even when every outcome was unknown or conflicted', () => {
    const f = setup()
    for (let i = 0; i < 300; i++) {
      const turn = f.turn(`turn-${i}`), item = command('same-id', `stdout ${i}`)
      const { call, isNew } = turn.announce(item)
      expect(isNew, `new tool in turn ${i}`).toBe(true)
      if (i % 2 === 0) {
        turn.finish()
        vi.advanceTimersByTime(WAIT_MS)
        expect(call.outcome, `unknown result in turn ${i}`).toMatchObject({ isError: true, text: expect.stringContaining('结果未知') })
      } else {
        turn.complete(call, item)
        turn.complete(call, command(item.id, 'contradictory stdout'))
        expect(call.outcome, `conflicting result in turn ${i}`).toMatchObject({ isError: true, text: expect.stringContaining('冲突') })
        turn.finish()
      }
      call.consumed = true
    }
    const next = f.turn('next'), item = command('same-id', 'continues to work')
    const { call } = next.announce(item)
    next.complete(call, item)
    expect(call.outcome).toEqual({ isError: false, text: 'continues to work' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('admits more than 256 serial consumed tools within one active turn without registering old item IDs as new', () => {
    const f = setup(), turn = f.turn('long-turn')
    for (let i = 0; i < 300; i++) {
      const item = command(`tool-${i}`, `stdout ${i}`)
      const { call, isNew } = turn.announce(item)
      expect(isNew, `new item ${i} in the active turn`).toBe(true)
      turn.complete(call, item)
      expect(call.outcome).toEqual({ isError: false, text: `stdout ${i}` })
      call.consumed = true
    }
    for (const i of [0, 128, 255, 299]) {
      const item = command(`tool-${i}`, `stdout ${i}`)
      const { call, isNew } = turn.announce(item)
      expect(isNew, `retransmitted item ${i} must not enqueue another mirror`).toBe(false)
      turn.complete(call, item)
    }
    expect(f.wake).toHaveBeenCalledTimes(300)
    turn.finish()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('limits the retained UTF-8 text of 256 unread tool outcomes to 16 MiB', () => {
    const f = setup(), turn = f.turn('large-output')
    const text = '中'.repeat(65_536)
    const keys: string[] = []
    for (let i = 0; i < 256; i++) {
      const item = command(`large-${i}`, text)
      const { call } = turn.announce(item)
      turn.complete(call, item)
      keys.push(call.key)
    }
    let total = 0, truncated = 0
    for (const key of keys) {
      const receipt = f.results.get(key)
      expect(receipt).toMatchObject({ consumed: false, outcome: { isError: false, text: expect.any(String) } })
      const body = receipt!.outcome!.text
      total += Buffer.byteLength(body, 'utf8')
      if (body.includes('[Earlier output truncated]')) truncated++
    }
    expect(truncated).toBeGreaterThan(0)
    expect(total, `combined UTF-8 size of ${keys.length} unread results`).toBeLessThanOrEqual(16 * 1024 * 1024)
  })

  it('reports a conflicting terminal result for a retired identity without issuing another mirror', () => {
    const f = setup(), turn = f.turn('long-turn')
    const initial = mcp('retired-mcp', 'original body'), conflicting = mcp(initial.id, 'conflicting body')
    const { call } = turn.announce(initial)
    turn.complete(call, initial)
    const delivered = call.outcome
    call.consumed = true

    // Use interaction receipts as filler so the independent progress limit does not evict the MCP row.
    for (let i = 0; i < 256; i++) {
      const key = f.results.key(THREAD, 'long-turn', `filler-${i}`, i)
      const filler = f.results.register(key, turn.signal, 'fixture-interaction', true)
      f.results.answer(key, { isError: false, text: 'answered' })
      filler.consumed = true
    }
    const replay = turn.announce(conflicting)
    expect(replay.isNew).toBe(false)
    expect(replay.call.outcome).not.toEqual(delivered)

    turn.complete(replay.call, conflicting)
    expect(f.results.get(call.key)?.outcome).toMatchObject({ isError: true, text: expect.stringContaining('冲突') })
    expect(f.progressFor(call)?.status).toBe('conflict')
    expect(delivered).toEqual({ isError: false, text: 'original body' })

    const wakesAfterConflict = f.wake.mock.calls.length
    turn.complete(replay.call, conflicting)
    expect(f.wake).toHaveBeenCalledTimes(wakesAfterConflict)
  })
})
