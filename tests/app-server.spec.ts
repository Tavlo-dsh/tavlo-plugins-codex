import { getEventListeners } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { AppServerClient, RpcError } from '../src/app-server.ts'

function connection(timeout = 1000) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let end!: (outcome: SubprocessOutcome) => void
  const done = new Promise<SubprocessOutcome>(resolve => { end = resolve })
  const terminate = vi.fn(() => { end({ exitCode: 0, signal: null } as SubprocessOutcome) })
  const handlers = { notification: vi.fn(), request: vi.fn(), failure: vi.fn() }
  const requests: Record<string, unknown>[] = []
  let input = ''
  stdin.on('data', chunk => {
    input += chunk.toString()
    let newline: number
    while ((newline = input.indexOf('\n')) >= 0) {
      requests.push(JSON.parse(input.slice(0, newline))); input = input.slice(newline + 1)
    }
  })
  const client = new AppServerClient({ stdin, stdout, stderr, done, terminate } as unknown as SubprocessHandle, handlers, timeout, () => {})
  return { client, stdout, stderr, requests, handlers, terminate, end }
}
describe('app-server wire transport', () => {
  it('handles fragmented and batched lines and out-of-order responses', async () => {
    const c = connection()
    const first = c.client.request('first', {}), second = c.client.request('second', {})
    c.stdout.write('{"id":2,"result":{"value":2}}\n{"id":1,')
    c.stdout.write('"result":{"value":1}}\n')
    expect(await first).toEqual({ value: 1 }); expect(await second).toEqual({ value: 2 })
    c.stdout.write('{"method":"event","params":{"text":"中"}}\r\n{"id":"approval","method":"ask","params":{}}\n')
    expect(c.handlers.notification).toHaveBeenCalledWith({ method: 'event', params: { text: '中' } })
    expect(c.handlers.request).toHaveBeenCalledWith({ id: 'approval', method: 'ask', params: {} })
    c.client.respond('approval', { decision: 'accept' })
    expect(c.requests.at(-1)).toEqual({ id: 'approval', result: { decision: 'accept' } })
    expect(c.requests[0]).not.toHaveProperty('jsonrpc')
    await c.client.close()
  })
  it('distinguishes RPC rejection from a process failure', async () => {
    const c = connection()
    const response = c.client.request('turn/start', {})
    const rejected = expect(response).rejects.toBeInstanceOf(RpcError)
    c.stdout.write('{"id":1,"error":{"code":-32600,"message":"invalid model"}}\n')
    await rejected
    expect(c.handlers.failure).not.toHaveBeenCalled()
    await c.client.close()
  })
  it.each([
    ['null error with success', '{"id":1,"error":null,"result":{"turn":{"id":"t1"}}}'],
    ['valid-looking error with success', '{"id":1,"error":{"code":-32600,"message":"rejected"},"result":null}'],
    ['null error', '{"id":1,"error":null}'],
    ['array error', '{"id":1,"error":[]}'],
    ['missing error code', '{"id":1,"error":{"message":"rejected"}}'],
    ['fractional error code', '{"id":1,"error":{"code":-1.5,"message":"rejected"}}'],
    ['non-string error message', '{"id":1,"error":{"code":-32600,"message":false}}'],
    ['invalid method on an error response', '{"id":1,"method":null,"error":{"code":-32600,"message":"rejected"}}'],
  ])('does not treat %s as a definitive rejection of a sent write', async (_, frame) => {
    const c = connection()
    const outcome = c.client.request('turn/start', {}).catch(error => error)
    try {
      expect(c.requests).toEqual([{ id: 1, method: 'turn/start', params: {} }])
      c.stdout.write(`${frame}\n`)
      const error = await outcome
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(RpcError)
      expect(error).toHaveProperty('message', expect.stringContaining('Invalid Codex RPC'))
      expect(c.handlers.failure).toHaveBeenCalledOnce()
    } finally { await c.client.close() }
  })
  it.each(['null', 'true', '{}', '1.5', '1e309'])('does not dispatch a method with malformed id %s', async id => {
    const c = connection()
    const outcome = c.client.request('turn/steer', {}).catch(error => error)
    try {
      c.stdout.write(`{"id":${id},"method":"error","params":{"error":{"message":"not a notification"}}}\n`)
      expect(c.handlers.request).not.toHaveBeenCalled()
      expect(c.handlers.notification).not.toHaveBeenCalled()
      expect(c.handlers.failure).toHaveBeenCalledOnce()
      const error = await outcome
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(RpcError)
    } finally { await c.client.close() }
  })
  it('routes a normal error notification separately from a pending response', async () => {
    const c = connection()
    const outcome = c.client.request('turn/start', {})
    try {
      const params = { error: { message: 'native event' } }
      c.stdout.write(`${JSON.stringify({ method: 'error', params })}\n`)
      expect(c.handlers.notification).toHaveBeenCalledExactlyOnceWith({ method: 'error', params })
      expect(c.handlers.request).not.toHaveBeenCalled()
      expect(c.client['pending'].size).toBe(1)
      c.stdout.write('{"id":1,"result":null}\n')
      await expect(outcome).resolves.toBeNull()
      expect(c.handlers.failure).not.toHaveBeenCalled()
    } finally { await c.client.close() }
  })
  it('rejects every waiter and terminates on malformed JSON', async () => {
    const c = connection()
    const rejected = expect(c.client.request('pending', {})).rejects.toThrow('Invalid Codex RPC')
    c.stdout.write('not json\n')
    await rejected
    expect(c.handlers.failure).toHaveBeenCalledOnce()
    expect(c.terminate).toHaveBeenCalledOnce()
    await c.client.close()
  })
  it('times out a silent server instead of hanging forever', async () => {
    const c = connection(10)
    await expect(c.client.request('initialize', {})).rejects.toThrow('timed out: initialize')
    expect(c.terminate).toHaveBeenCalledOnce()
    await c.client.close()
  })
  it.each(['thread/name/set', 'thread/backgroundTerminals/list', 'thread/backgroundTerminals/terminate'])(
    'does not terminate an unrelated turn when %s times out or replies late', async method => {
    vi.useFakeTimers()
    const c = connection(1000)
    try {
      const lost = expect(c.client.request(method, { threadId: 't' })).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(500)
      const turn = c.client.request('turn/start', { threadId: 't' }).catch(error => error)
      await vi.advanceTimersByTimeAsync(500); await lost
      expect(c.terminate).not.toHaveBeenCalled()
      c.stdout.write('{"id":1,"result":{}}\n{"id":2,"result":{"turn":{"id":"one"}}}\n')
      expect(await turn).toEqual({ turn: { id: 'one' } })
      expect(c.handlers.failure).not.toHaveBeenCalled()
      expect(c.requests).toHaveLength(2)
      expect(c.client['pending'].size).toBe(0)
    } finally { await c.client.close(); vi.useRealTimers() }
  })
  it('reports bounded stderr diagnostics when a process exits', async () => {
    const c = connection()
    const rejected = expect(c.client.request('pending', {})).rejects.toThrow('fatal: test error')
    c.stderr.write('fatal: test error\n')
    c.end({ exitCode: 7, signal: null } as SubprocessOutcome)
    await rejected
    expect(c.handlers.failure).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('7') }))
    await c.client.close()
    expect(c.terminate).not.toHaveBeenCalled()
  })
})

describe('app-server history isolation', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('keeps an overlapping turn and a later read alive after a history timeout', async () => {
    const c = connection(2000)
    const { signal } = new AbortController()
    const params = { threadId: 't', turnId: 'a', itemIds: ['i'] }
    // Test only: exercise the original single RPC path on baseline builds.
    const history = c.client.requestReadOnly?.('thread/items/read', params, signal, 2000)
      ?? c.client.request('thread/items/read', params)
    const timeout = expect(history).rejects.toThrow('timed out: thread/items/read')
    vi.advanceTimersByTime(500)
    const turn = c.client.request('turn/start', {}).catch(error => error)
    vi.advanceTimersByTime(1499)
    expect(c.client['pending'].size).toBe(2)
    vi.advanceTimersByTime(1)
    await timeout
    expect(c.terminate).not.toHaveBeenCalled()
    expect(c.handlers.failure).not.toHaveBeenCalled()
    expect(c.client['pending'].size).toBe(1)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    const next = c.client.requestReadOnly('thread/items/list', {}, signal, 10)
    expect(c.requests.map(r => r.id)).toEqual([1, 2, 3])
    c.stdout.write('{"id":1,"result":"late","error":null}\n')
    c.stdout.write('{"id":1,"result":"late"}\n{"id":"3","result":"wrong type"}\n{"id":2,"result":"active"}\n')
    expect(await turn).toBe('active')
    c.stdout.write('{"id":3,"result":"fresh"}\n')
    expect(await next).toBe('fresh')
    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    await c.client.close()
  })

  it('terminates only once if failure handling closes the connection', async () => {
    const c = connection()
    c.handlers.failure.mockImplementation(() => { void c.client.close() })
    const rejected = expect(c.client.request('turn/start', {})).rejects.toThrow('pipe failure')
    c.stdout.emit('error', new Error('pipe failure'))
    await rejected
    await c.client.close()
    expect(c.handlers.failure).toHaveBeenCalledOnce()
    expect(c.terminate).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refuses non-history methods, invalid deadlines and pre-cancelled reads before writing', async () => {
    const c = connection()
    const controller = new AbortController(), { signal } = controller
    // @ts-expect-error JavaScript callers must not bypass the method guard.
    await expect(c.client.requestReadOnly('turn/start', {}, signal, 10)).rejects.toThrow(/not allowed/)
    for (const timeout of [0, -1, NaN, Infinity, 1.5, 2001]) {
      await expect(c.client.requestReadOnly('thread/items/list', {}, signal, timeout)).rejects.toThrow(RangeError)
    }
    controller.abort()
    await expect(c.client.requestReadOnly('thread/items/read', {}, signal, 1)).rejects.toMatchObject({ name: 'AbortError' })
    expect(c.requests).toHaveLength(0)
    expect(c.client['pending'].size).toBe(0)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(c.handlers.failure).not.toHaveBeenCalled()
    await c.client.close()
  })

  it('limits history concurrency per connection, not across connections or ordinary RPCs', async () => {
    const a = connection(), b = connection(), { signal } = new AbortController()
    const history = a.client.requestReadOnly('thread/items/list', {}, signal, 10)
    await expect(a.client.requestReadOnly('thread/items/read', {}, signal, 10)).rejects.toThrow(/in progress/)
    const other = b.client.requestReadOnly('thread/items/list', {}, signal, 20)
    const turn = a.client.request('turn/start', {})
    expect(a.requests.map(r => r.method)).toEqual(['thread/items/list', 'turn/start'])
    a.stdout.write('{"id":2,"result":"turn"}\n')
    expect(await turn).toBe('turn')
    await a.client.close()
    await expect(history).rejects.toThrow('connection closed')
    vi.advanceTimersByTime(10)
    expect(getEventListeners(signal, 'abort')).toHaveLength(1)
    b.stdout.write('{"id":1,"result":"independent"}\n')
    expect(await other).toBe('independent')
    expect(b.terminate).not.toHaveBeenCalled()
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    await b.client.close()
  })

  it('unsubscribes on abort and RPC errors; stale results and timers cannot settle another request', async () => {
    const c = connection()
    const controller = new AbortController(), { signal } = controller
    const cancelled = expect(c.client.requestReadOnly('thread/items/list', {}, signal, 5)).rejects.toMatchObject({ name: 'AbortError' })
    expect(getEventListeners(signal, 'abort')).toHaveLength(1)
    controller.abort()
    await cancelled
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(c.client['pending'].size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    const next = new AbortController()
    const rejected = expect(c.client.requestReadOnly('thread/items/read', {}, next.signal, 10)).rejects.toBeInstanceOf(RpcError)
    vi.advanceTimersByTime(5)
    c.stdout.write('{"id":1,"result":"late"}\n{"id":2,"error":{"code":-32601,"message":"unsupported"}}\n')
    await rejected
    expect(getEventListeners(next.signal, 'abort')).toHaveLength(0)
    next.abort()
    vi.advanceTimersByTime(2000)
    expect(c.client['pending'].size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(c.terminate).not.toHaveBeenCalled()
    expect(c.handlers.failure).not.toHaveBeenCalled()
    expect(c.requests).toHaveLength(2)
    await c.client.close()
  })

  it('does not write or fail the channel if a read is cancelled or cannot be serialized', async () => {
    const c = connection(), controller = new AbortController()
    const cyclic: Record<string, unknown> = {}
    cyclic.loop = cyclic
    await expect(c.client.requestReadOnly('thread/items/list', cyclic, controller.signal, 10)).rejects.toThrow(TypeError)
    const params = { toJSON: () => { controller.abort(); return {} } }
    await expect(c.client.requestReadOnly('thread/items/read', params, controller.signal, 10)).rejects.toMatchObject({ name: 'AbortError' })
    expect(c.requests).toHaveLength(0)
    expect(c.client['pending'].size).toBe(0)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(c.handlers.failure).not.toHaveBeenCalled()
    await c.client.close()
  })

  it('does not orphan the waiter if decoding an RPC error throws', async () => {
    const c = connection(), { signal } = new AbortController()
    const rejected = vi.fn()
    void c.client.requestReadOnly('thread/items/read', {}, signal, 10).catch(rejected)
    c.stdout.write('{"id":1,"error":{"message":{"toString":null}}}\n')
    await Promise.resolve()
    expect(c.handlers.failure).toHaveBeenCalledOnce()
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Invalid Codex RPC') }))
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    await c.client.close()
  })

  it('reclaims each timeout without accumulating listeners on a long-lived signal', async () => {
    const c = connection(), { signal } = new AbortController()
    for (let i = 1; i <= 128; i++) {
      const result = expect(c.client.requestReadOnly('thread/items/list', {}, signal, 1)).rejects.toThrow(/timed out/)
      vi.advanceTimersByTime(1)
      await result
      expect(c.client['pending'].size).toBe(0)
      expect(getEventListeners(signal, 'abort')).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(c.requests.at(-1)?.id).toBe(i)
    }
    expect(c.handlers.failure).not.toHaveBeenCalled()
    expect(c.terminate).not.toHaveBeenCalled()
    await c.client.close()
  })

  it.each(['shutdown', 'exit', 'pipe failure', 'turn timeout'])('releases all readers on %s', async cause => {
    const c = connection(10), { signal } = new AbortController()
    const waiting = Promise.allSettled([
      c.client.requestReadOnly('thread/items/read', {}, signal, 100),
      c.client.request('turn/start', {}),
    ])
    if (cause === 'shutdown') await Promise.all([c.client.close(), c.client.close()])
    if (cause === 'exit') c.end({ exitCode: 1, signal: null } as SubprocessOutcome)
    if (cause === 'pipe failure') c.stdout.emit('error', new Error('broken pipe'))
    if (cause === 'turn timeout') vi.advanceTimersByTime(10)
    const failed = await waiting
    expect(failed.map(item => item.status)).toEqual(['rejected', 'rejected'])
    expect(failed[0]).toEqual(failed[1])
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(c.client['pending'].size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await expect(c.client.requestReadOnly('thread/items/list', {}, signal, 100)).rejects.toThrow()
    expect(c.requests).toHaveLength(2)
    await c.client.close()
    expect(c.handlers.failure).toHaveBeenCalledTimes(cause === 'shutdown' ? 0 : 1)
    expect(c.terminate).toHaveBeenCalledTimes(cause === 'exit' ? 0 : 1)
  })

  const frameLimit = 32 * 1024 * 1024
  const prefix = '{"id":1,"result":"中"}'
  it('accepts a fragmented frame of exactly 32 MiB excluding the delimiter', async () => {
    const c = connection()
    const history = c.client.requestReadOnly('thread/items/read', {}, new AbortController().signal, 10)
    c.stdout.write(prefix)
    c.stdout.write(' '.repeat(frameLimit - Buffer.byteLength(prefix)))
    c.stdout.write('\n')
    expect(await history).toBe('中')
    expect(c.handlers.failure).not.toHaveBeenCalled()
    await c.client.close()
  })

  it.each(['complete', 'partial'])('still fails the connection for a late oversized %s frame', async shape => {
    const c = connection()
    const history = expect(c.client.requestReadOnly('thread/items/read', {}, new AbortController().signal, 1)).rejects.toThrow(/timed out/)
    vi.advanceTimersByTime(1)
    await history
    const turn = expect(c.client.request('turn/start', {})).rejects.toThrow('exceeds 32 MiB')
    c.stdout.write(prefix)
    c.stdout.write(' '.repeat(frameLimit + 1 - Buffer.byteLength(prefix)) + (shape === 'complete' ? '\n' : ''))
    await turn
    expect(c.handlers.failure).toHaveBeenCalledOnce()
    expect(c.terminate).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await c.client.close()
  })
})
