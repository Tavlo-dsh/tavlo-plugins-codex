// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply } from '../src/client/index.ts'
import { FastToggle, type FastToggleInjected, type FastToggleProps } from '../src/client/FastToggle.tsx'
import { StatsWithFileChanges } from '../src/client/file-tool.tsx'
import { zh } from '../src/client/locales.ts'
import { initialNativeState, type NativeView } from '../src/native-state.ts'

// The registration suite owns CSS injection; this suite only exercises data and controls.
vi.mock('../src/client/styles.ts', () => ({ FAST_STYLES: '' }))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Toast: () => null, Tooltip: ({ children }: { children: unknown }) => children,
  IconDatabaseOutlineRegular: () => null, IconGaugeOutlineRegular: () => null, useDismissOnOutsidePointer: () => {},
}))

// Exercise the pinned Gateway's real cancellation/retry loop with an in-memory opener, never a socket.
const fromController = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller/package.json'))
const { RemoteStream, RemoteStreamCarrierError } = fromController('@deepseek-ai/dsh-api-gateway/client')
const { RemoteError } = fromController('@deepseek-ai/dsh-typert-protocol')
const first = SessionId('session-1'), second = SessionId('session-2')
const teardown: (() => Promise<void>)[] = []
afterEach(async () => {
  cleanup()
  for (const dispose of teardown.splice(0)) await dispose()
})

function sample(tokens: number, fast = true): NativeView {
  const { usage, speed, compaction } = initialNativeState()
  usage.consumed.totalTokens = tokens
  speed.selected = fast ? 'fast' : 'standard'
  return { usage, speed, compaction, goal: null, hostGoal: null }
}
const file = { callId: `tavlo_${'a'.repeat(64)}`, turnId: 'turn', status: 'completed', truncated: false }
const frame = (rev: number, view: NativeView | null, sessionId = first, createdAt = 123) =>
  ({ version: 1, sessionId, createdAt, rev, view })

function fixture(mount: 'ready' | 'pending' | 'failed' = 'ready') {
  const effects: (() => unknown)[] = []
  const entries = new Map<string, { inject(id: string): FastToggleInjected }>()
  const calls: { id: string; signal: AbortSignal; next: PromiseWithResolvers<unknown> }[] = []
  const watch = vi.fn(async function* (id: string, signal: AbortSignal) {
    const call = { id, signal, next: Promise.withResolvers<unknown>() }
    calls.push(call)
    signal.addEventListener('abort', () => call.next.resolve(undefined), { once: true })
    while (!signal.aborted) {
      const value = await call.next.promise
      call.next = Promise.withResolvers<unknown>()
      if (value === undefined) return
      yield value
    }
  })
  const tokens = { current: null, pending: null }
  const store = { subscribe: () => () => {}, getSnapshot: () => tokens }
  const unmount = vi.fn(async () => {})
  const mounted = Promise.withResolvers<void>()
  const $mount = vi.fn(async () => {
    if (mount === 'failed') throw new Error('private mount error')
    if (mount === 'pending') await mounted.promise
    return unmount
  })
  const $stream = vi.fn((options: unknown) => new RemoteStream({ generation: { getSnapshot: () => ({ id: 1 }) } }, options))
  const execute = vi.fn(async () => ({ ok: true, value: { result: { kind: 'success' } } }))
  const t: FastToggleProps['t'] = (key, args) => (zh[key as keyof typeof zh] ?? key)
    .replace(/\{(\w+)\}/g, (_, name: string) => String(args?.[name] ?? ''))
  apply({
    effect: (setup: () => () => unknown) => { effects.push(setup()) },
    locale: { register: () => () => {}, bind: () => t },
    slots: { inject: (_key: string, cb: () => void) => cb(), register: (entry: { id: string; inject(id: string): FastToggleInjected }) => entries.set(entry.id, entry) },
    get: (key: string) => key === 'remote.tavloCodex' ? { watch } : undefined,
    remote: { commands: { execute }, $mount, $stream },
    modelDirectories: { directoryFor: () => ({ store }) },
  } as unknown as Context)
  const dispose = async () => { for (const release of effects.splice(0).reverse()) await release() }
  teardown.push(dispose)
  let allowed = true, open = true, legacy: NativeView | undefined = sample(12, false)
  const useSession: FastToggleProps['useSession'] = select => select({ openState: open ? 'open' : 'loading', subagent: null, removed: false } as never)
  const useProjection = ((key: string) => key === 'tavloCodex' ? legacy : { next: { provider: 'codex', model: 'default' } }) as FastToggleProps['useProjection']
  const useAccess = vi.fn((action: string) => action === 'commands/execute' || (allowed && action === 'tavloCodex/watch'))
  const ui = (sessionId = first, binding = useSession, dock = true) => {
    const props = { sessionId, useSession: binding, useProjection, useAccess, t }
    return <StrictMode>
      <FastToggle {...props} {...entries.get('tavlo-codex-fast')!.inject(sessionId)} />
      {dock && <StatsWithFileChanges {...props} {...entries.get('tavlo-codex-stats')!.inject(sessionId)} />}
    </StrictMode>
  }
  const send = async (value: unknown, index = calls.length - 1) => {
    await act(async () => { calls[index]!.next.resolve(value) })
  }
  return { calls, send, ui, $mount, $stream, execute, dispose, unmount, mounted, useAccess, useSession,
    access(value: boolean) { allowed = value }, open(value: boolean) { open = value },
    projected(value?: NativeView) { legacy = value } }
}

async function start(f: ReturnType<typeof fixture>) {
  const root = render(f.ui())
  await act(async () => {})
  expect(f.calls.map(c => c.id)).toEqual([first])
  return root
}

describe('session-scoped live Codex readings', () => {
  it('shares one watch across both slots, falls back only on an explicit empty snapshot, and replaces whole views', async () => {
    const f = fixture(), root = await start(f)
    expect(f.$mount).toHaveBeenCalledTimes(1)
    expect(f.useAccess).toHaveBeenCalledWith('tavloCodex/watch')
    expect(screen.queryByRole('switch')).toBeNull()
    await f.send(frame(1, null))
    expect(screen.getByRole('button', { name: /12 tok/ })).toBeTruthy()
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
    await f.send(frame(2, { ...sample(45), files: [file] }))
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('button', { name: /45 tok/ })).toBeTruthy()
    expect(screen.getByDisplayValue(`/codex patch ${file.callId}`)).toBeTruthy()
    f.projected(sample(88, false)); root.rerender(f.ui())
    await f.send(frame(1, null)); await f.send(frame(2, sample(10)))
    expect(screen.getByRole('button', { name: /45 tok/ })).toBeTruthy()
    expect(f.execute).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('switch')) })
    expect(f.execute).toHaveBeenCalledExactlyOnceWith(first, '/codex fast off', [])
    f.projected(); root.rerender(f.ui())
    await f.send(frame(3, sample(56, false)))
    expect(screen.getByRole('button', { name: /56 tok/ })).toBeTruthy()
    expect(screen.queryByText('文件变更')).toBeNull()
    root.rerender(f.ui(first, f.useSession, false))
    expect(f.calls[0]!.signal.aborted).toBe(false)
    root.unmount()
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]!.signal.aborted).toBe(true)
  })

  it('drops an old subscription before exposing a different session or same-id replacement binding', async () => {
    const f = fixture(), root = await start(f)
    await f.send(frame(1, sample(45)))
    fireEvent.click(screen.getByRole('button', { name: /45 tok/ }))
    await act(async () => {
      f.calls[0]!.next.resolve(frame(2, sample(99)))
      root.rerender(f.ui(second))
    })
    expect(f.calls[0]!.signal.aborted).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    await f.send(frame(1, sample(55), second))
    expect(screen.getByRole('button', { name: /55 tok/ })).toBeTruthy()
    await act(async () => { root.rerender(f.ui(second, select => f.useSession(select))) })
    expect(f.calls[1]!.signal.aborted).toBe(true)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(f.calls.map(c => c.id)).toEqual([first, second, second])
    await f.send(frame(1, sample(65), second, 456))
    expect(screen.getByRole('button', { name: /65 tok/ })).toBeTruthy()
  })

  it('clears disconnected data, accepts a new generation baseline and stops on terminal denial', async () => {
    const f = fixture(); await start(f)
    await f.send(frame(1, null)); await f.send(frame(2, sample(45)))
    await act(async () => { f.calls[0]!.next.reject(new RemoteStreamCarrierError('lost')) })
    expect(f.calls).toHaveLength(2)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    await f.send(frame(1, sample(60)))
    expect(screen.getByRole('button', { name: /60 tok/ })).toBeTruthy()
    await act(async () => { f.calls[1]!.next.reject(new RemoteError('gateway/cancelled', 'private denial', {})) })
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(document.body.textContent).not.toContain('private')
    expect(f.calls).toHaveLength(2)
  })

  it('does not accept a replacement instance on the same logical watch after a reconnect', async () => {
    const f = fixture(); await start(f)
    await f.send(frame(1, sample(45)))
    await act(async () => { f.calls[0]!.next.reject(new RemoteStreamCarrierError('lost')) })
    await f.send(frame(1, sample(60), first, 456))
    expect(f.calls[1]!.signal.aborted).toBe(true)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('does not spin on repeated pre-baseline carrier failures', async () => {
    const f = fixture(), root = await start(f)
    for (const i of [0, 1]) await act(async () => { f.calls[i]!.next.reject(new RemoteStreamCarrierError('lost')) })
    root.rerender(f.ui())
    expect(f.calls).toHaveLength(2)
    expect(f.$stream).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it.each([frame(2, sample(70), second), frame(2, sample(80), first, 456), { version: 1 }, undefined])(
    'withdraws current data on an inconsistent session, instance, malformed frame or end: %#', async invalid => {
      const f = fixture(); await start(f)
      await f.send(frame(1, sample(45)))
      await f.send(invalid)
      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.queryByRole('switch')).toBeNull()
      expect(f.calls[0]!.signal.aborted).toBe(true)
      expect(f.$stream).toHaveBeenCalledTimes(1)
    })

  it('opens only while authorized and active, and retires the mount on plugin disposal', async () => {
    const f = fixture(); f.access(false)
    const root = render(f.ui()); await act(async () => {})
    expect(screen.queryByRole('switch')).toBeNull()
    expect(f.calls).toHaveLength(0)
    f.access(true); f.open(false); await act(async () => { root.rerender(f.ui()) })
    expect(f.calls).toHaveLength(0)
    f.open(true); await act(async () => { root.rerender(f.ui()) })
    await f.send(frame(1, sample(45)))
    f.access(false); root.rerender(f.ui())
    expect(screen.queryByRole('switch')).toBeNull()
    expect(f.calls[0]!.signal.aborted).toBe(true)
    f.access(true); await act(async () => { root.rerender(f.ui()) })
    await f.send(frame(1, sample(66)))
    await act(f.dispose)
    expect(f.calls[1]!.signal.aborted).toBe(true)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(f.unmount).toHaveBeenCalledTimes(1)
  })

  it('fails closed without retries when the descriptor cannot mount', async () => {
    const f = fixture('failed')
    render(f.ui()); await act(async () => {})
    expect(f.$mount).toHaveBeenCalledTimes(1)
    expect(f.calls).toHaveLength(0)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(document.body.textContent).not.toContain('private')
  })

  it('unwinds a late mount without starting a watch after plugin disposal', async () => {
    const f = fixture('pending')
    render(f.ui())
    await act(async () => {
      const disposing = f.dispose()
      f.mounted.resolve()
      await disposing
    })
    expect(f.$stream).not.toHaveBeenCalled()
    expect(f.unmount).toHaveBeenCalledTimes(1)
  })
})
