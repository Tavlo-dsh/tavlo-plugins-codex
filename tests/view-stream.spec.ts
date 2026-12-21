import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { initialNativeState, nativeStateProjectionWithDefaults, type NativeView } from '../src/native-state.ts'
import { viewFrameSchema, viewRemote, viewSessionIdSchema, type ViewFrame, type ViewRemote } from '../src/view-contract.ts'
import { viewBinding, ViewStream } from '../src/view-stream.ts'

// Use the actual package graph of the pinned DSH SDK; neither the plugin nor
// this harness reaches into pnpm's cache or starts a DSH server.
const remotes = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-remotes/package.json'))
const sdk = createRequire(remotes.resolve('@deepseek-ai/dsh-api-gateway/package.json'))
const { TypertRegistry } = sdk('@deepseek-ai/dsh-typert-registry')
const { TypertGatewayService } = sdk('@deepseek-ai/dsh-api-gateway')
const client = sdk('@deepseek-ai/dsh-api-gateway/client')
const endpoint = 'tavloCodex/watch'
const cwd = process.cwd()
const secret = 'SYNTHETIC-PRIVATE-MARKER'

function session(id = 's1', createdAt = 10, dir = cwd): Session {
  return { id: SessionId(id), header: { id: SessionId(id), createdAt, cwd: dir }, inheritedEventCount: 0 } as Session
}
function view(total = 17): NativeView {
  const state = initialNativeState()
  state.usage.consumed.totalTokens = total
  state.usage.lastTurn = { turnId: 'turn', durationMs: 1000, outputTokens: 2 }
  state.usage.model = 'gpt-5.4'
  state.speed = { selected: 'fast', capability: 'supported', effectiveTier: 'fast', error: secret }
  state.threadId = 'thread'
  state.turnId = 'turn'
  state.compaction.itemId = secret
  state.tools[`tavlo_${'a'.repeat(64)}`] = {
    threadId: 'thread', turnId: 'turn', itemId: secret, type: 'fileChange', status: 'completed',
    output: secret, truncated: false, messages: [secret], patch: secret,
  }
  state.goal = { threadId: 'thread', objective: secret, status: 'active', tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 }
  state.diff = { turnId: 'turn', text: secret, truncated: false }
  return nativeStateProjectionWithDefaults(false).wire.view(state)
}

const roots: Context[] = []
afterEach(async () => {
  for (const ctx of roots.splice(0).reverse()) await ctx.fiber.dispose()
})
async function fixture(read: ConstructorParameters<typeof ViewStream>[1] = () => view()) {
  const host = new Context(), page = new Context()
  roots.push(host, page)
  const live = new Map<string, Session>()
  const release = vi.fn(), observeSession = vi.fn(async (id: string, _options: unknown) => ({
    header: session(id).header, inheritedEventCount: 0, [Symbol.dispose]: release,
  }))
  const decide = vi.fn().mockReturnValue({ kind: 'deny', reason: 'resource-invalid' })
  host.provide('remoteAccess' as string, { decide })
  host.provide('sessions' as string, live)
  host.provide('sessionQuery' as string, { observeSession })
  await host.plugin(TypertRegistry)
  await host.plugin(TypertGatewayService)
  host.typert.resources.register('session', { field: 'sessionId' })
  let views!: ViewStream
  class TestService extends Service {
    readonly typertRemote = viewBinding(this)
    constructor(ctx: Context) {
      super(ctx, 'tavloCodex')
      views = new ViewStream(ctx, read)
    }
    protected async [Service.init]() { views.register() }
    watch(id: string, signal: AbortSignal) { return views.watch(id, signal, this.ctx) }
  }
  const service = await host.plugin(TestService)
  expect(host.typert.local.get(endpoint)).toEqual(viewRemote.descriptors[0])
  const controller = new AbortController(), owner = { principal: { kind: 'owner' }, signal: controller.signal, interactions: 'none' }
  const gateway = host.get('typertGateway' as string)
  const open = vi.fn(async function* (channel: string, name: string, payload: unknown, signal: AbortSignal, uplink: AsyncIterable<unknown>) {
    expect([channel, name]).toEqual(['/api', endpoint])
    yield* await gateway.wireStream.open(name, payload, uplink, owner, signal)
  })
  await page.plugin(TypertRegistry)
  page.provide('connection' as string, { interactions: 'none', rpc: { open }, openWebSocket: () => { throw new Error('No network') } })
  await page.plugin(client)
  await page.remote.$mount(viewRemote)
  const remote = page.get('remote.tavloCodex') as ViewRemote
  const watch = (id = 's1', signal?: AbortSignal) => remote.watch(id, signal)[Symbol.asyncIterator]()
  return { views, watch, open, observeSession, release, decide, live, controller, gateway, owner, host, service }
}

describe('Typert read-only native summaries', () => {
  it('reconstructs cold owner identity, releases observations and sends only the allowlist', async () => {
    const read = vi.fn(() => view())
    const h = await fixture(read), stream = h.watch()
    const item = await stream.next()
    expect(h.observeSession).toHaveBeenCalledTimes(2)
    expect(h.observeSession).toHaveBeenCalledWith('s1', { projectionMode: 'none', signal: expect.any(AbortSignal) })
    expect(h.release).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenCalledWith({ sessionId: 's1', createdAt: 10, cwd }, expect.any(AbortSignal), false)
    const frame = viewFrameSchema.parse(item.value)
    expect(frame).toMatchObject({ version: 1, sessionId: 's1', createdAt: 10, rev: 1,
      view: { fastModeDefault: false, speed: { selected: 'fast', effectiveTier: 'fast' },
        usage: { consumed: { totalTokens: 17 }, lastTurn: { outputTokens: 2 } },
        goal: null, hostGoal: null, files: [{ callId: `tavlo_${'a'.repeat(64)}`, status: 'completed' }],
        diff: { turnId: 'turn', text: '', truncated: true } } })
    expect(JSON.stringify(frame)).not.toContain(secret)
    expect(frame).not.toHaveProperty('cwd')
    expect(viewFrameSchema.safeParse({ ...frame, view: { ...frame.view, tools: {} } }).success).toBe(false)
    expect(viewFrameSchema.safeParse({ ...frame, view: { ...frame.view, diff: { ...frame.view?.diff, text: secret } } }).success).toBe(false)
    await stream.return?.()
  })

  it('keeps one latest detached value per reader, without a log event, cross-session or stale publisher', async () => {
    const h = await fixture(() => undefined), current = session(), other = session('s2')
    h.live.set('s1', current).set('s2', other)
    const slow = h.watch(), fast = h.watch(), unrelated = h.watch('s2')
    for (const it of [slow, fast, unrelated]) expect((await it.next()).value).toMatchObject({ rev: 1, view: null })
    const waiting = fast.next()
    h.views.publish(other, view(50))
    h.views.publish(current, view(2))
    h.views.publish(session(), view(888))
    expect((await waiting).value).toMatchObject({ rev: 2, view: { usage: { consumed: { totalTokens: 2 } } } })
    for (let i = 3; i < 300; i++) h.views.publish(current, view(i))
    const final = view(300)
    h.views.publish(current, final)
    final.usage.consumed.totalTokens = 999
    const slowFrame = (await slow.next()).value as ViewFrame
    expect(slowFrame).toMatchObject({ rev: 2, view: { usage: { consumed: { totalTokens: 300 } } } })
    slowFrame.view!.usage.consumed.totalTokens = 888
    expect((await fast.next()).value).toMatchObject({ rev: 3, view: { usage: { consumed: { totalTokens: 300 } } } })
    expect((await unrelated.next()).value).toMatchObject({ rev: 2, view: { usage: { consumed: { totalTokens: 50 } } } })
    expect(h.observeSession).not.toHaveBeenCalled()
    expect(h.open).toHaveBeenCalledTimes(3)
    const end = fast.next()
    h.views.close()
    expect((await end).done).toBe(true)
    expect(h.host.typert.local.get(endpoint)).toBeUndefined()
  })

  it('delivers the first live publication before a pending disk read without a late rollback', async () => {
    const pending = Promise.withResolvers<NativeView>(), started = Promise.withResolvers<AbortSignal>()
    const h = await fixture((_, signal) => { started.resolve(signal); return pending.promise })
    const stream = h.watch(), first = stream.next(), cold = await started.promise
    const current = session()
    h.live.set('s1', current)
    h.views.publish(current, view(40))
    expect((await first).value).toMatchObject({ rev: 1, view: { usage: { consumed: { totalTokens: 40 } } } })
    expect(cold.aborted).toBe(true)
    pending.resolve(view(1))
    h.views.publish(current, view(41))
    expect((await stream.next()).value).toMatchObject({ rev: 2, view: { usage: { consumed: { totalTokens: 41 } } } })
    const end = stream.next()
    await h.service.dispose()
    expect((await end).done).toBe(true)
    expect(h.host.typert.local.get(endpoint)).toBeUndefined()
  })

  it('rejects cold and queued snapshots when the Session is replaced under the same id', async () => {
    const h = await fixture()
    h.observeSession.mockResolvedValueOnce({ header: session().header, inheritedEventCount: 0, [Symbol.dispose]: h.release })
      .mockResolvedValueOnce({ header: session('s1', 10, 'different').header, inheritedEventCount: 0, [Symbol.dispose]: h.release })
    await expect(h.watch().next()).rejects.toThrow('Session view unavailable')
    expect(h.release).toHaveBeenCalledTimes(2)
    const stream = h.watch(), current = session()
    h.live.set('s1', current)
    await stream.next()
    h.views.publish(current, view(51))
    h.live.set('s1', session('s1', 11))
    await expect(stream.next()).rejects.toThrow('Session view unavailable')
  })

  it('never invents a domain owner, and does not turn access or storage failures into a legacy fallback', async () => {
    const read = vi.fn(() => { throw new Error(secret) })
    const h = await fixture(read)
    h.observeSession.mockResolvedValueOnce({ header: session('wrong').header, inheritedEventCount: 0, [Symbol.dispose]: h.release })
    await expect(h.watch().next()).rejects.toThrow(/^Session view unavailable$/)
    expect(h.release).toHaveBeenCalledTimes(1)
    h.live.set('s1', session('s1', 10, ''))
    const stream = h.watch()
    expect((await stream.next()).value).toMatchObject({ view: null })
    await stream.return?.()
    expect(read).not.toHaveBeenCalled()
    h.live.clear()
    await expect(h.watch().next()).rejects.toThrow(/^Session view unavailable$/)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('never enables a parent projection fallback on a cold fork without a live Session', async () => {
    const read = vi.fn<ConstructorParameters<typeof ViewStream>[1]>(() => undefined)
    const h = await fixture(read)
    for (const count of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0']) {
      h.observeSession.mockResolvedValueOnce({ header: session().header, inheritedEventCount: count as number, [Symbol.dispose]: h.release })
      await expect(h.watch().next()).rejects.toThrow('Session view unavailable')
    }
    expect(h.release).toHaveBeenCalledTimes(6)
    expect(read).not.toHaveBeenCalled()
    h.observeSession.mockResolvedValue({ header: session().header, inheritedEventCount: 7, [Symbol.dispose]: h.release })
    await expect(h.watch().next()).rejects.toThrow('Session view unavailable')
    expect(read).toHaveBeenCalledWith({ sessionId: 's1', createdAt: 10, cwd }, expect.any(AbortSignal), true)
    read.mockReturnValue(nativeStateProjectionWithDefaults(true).wire.view(initialNativeState()))
    expect((await h.watch().next()).value).toMatchObject({ view: { fastModeDefault: true, speed: { selected: 'inherit' } } })
    h.observeSession.mockResolvedValueOnce({ header: session().header, inheritedEventCount: 6, [Symbol.dispose]: h.release })
    await expect(h.watch().next()).rejects.toThrow('Session view unavailable')
  })

  it('aborts a pending cold read on shutdown and never yields its late result', async () => {
    const pending = Promise.withResolvers<NativeView>(), started = Promise.withResolvers<AbortSignal>()
    const h = await fixture((_, signal) => { started.resolve(signal); return pending.promise })
    const stream = h.watch(), first = stream.next(), signal = await started.promise
    h.views.close()
    expect(signal.aborted).toBe(true)
    expect((await first).done).toBe(true)
    pending.resolve(view())
    expect((await stream.next()).done).toBe(true)
    expect(h.release).toHaveBeenCalledTimes(1)
  })

  it('enforces resource policy, owner identity, strict arguments and stream-only dispatch before reading data', async () => {
    const h = await fixture()
    const request = { namespace: 'tavloCodex', method: 'watch', args: { sessionId: 's1' }, peer: h.owner }
    const guest = { ...request, peer: { ...h.owner, principal: { kind: 'test-guest' } } }
    await expect(h.gateway.stream(guest)).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(h.decide).toHaveBeenCalledWith(expect.objectContaining({ action: endpoint, resources: [{ kind: 'session', id: 's1' }] }))
    h.decide.mockReturnValue({ kind: 'allow' })
    const granted = await h.gateway.stream(guest)
    await expect(granted[Symbol.asyncIterator]().next()).rejects.toThrow('View access denied')
    for (const sessionId of ['', 'a/b', '..', 's 1', 'x'.repeat(257)]) {
      expect(viewSessionIdSchema.safeParse(sessionId).success).toBe(false)
      await expect(h.gateway.stream({ ...request, args: { sessionId } })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    }
    await expect(h.gateway.stream({ ...request, args: { sessionId: 's1', cwd: secret } })).rejects.toMatchObject({ code: 'gateway/arguments-invalid' })
    await expect(h.gateway.invoke(request)).rejects.toMatchObject({ code: 'gateway/signature-invalid' })
    expect(h.observeSession).not.toHaveBeenCalled()
  })

  it('bounds waiting readers and releases capacity on cancellation, EOF and Peer disposal', async () => {
    const h = await fixture(), cancel = new AbortController()
    const readers = Array.from({ length: 8 }, () => h.watch('s1', cancel.signal))
    await Promise.all(readers.map(it => it.next()))
    await expect(h.watch().next()).rejects.toThrow('Too many view subscriptions')
    cancel.abort()
    await Promise.all(readers.map(it => it.return?.()))
    const next = h.watch()
    const frame: ViewFrame = (await next.next()).value
    expect(frame.rev).toBe(1)
    const pending = next.next()
    h.controller.abort()
    // Revocation is reported by the real Gateway as cancellation, not clean EOF.
    await expect(pending).rejects.toMatchObject({ code: 'gateway/cancelled' })
  })
})
