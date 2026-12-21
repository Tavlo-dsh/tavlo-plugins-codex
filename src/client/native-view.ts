/** One Gateway stream per active Client Session binding, shared by the composer slots. */
import { useMemo, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NativeView } from '../native-state.ts'
import { viewFrameSchema, viewRemote, viewSessionIdSchema, type ViewFrame, type ViewRemote } from '../view-contract.ts'

type Session = PropsRuntime<'conversation.composer.dock'>
type Binding = Session['useSession']
type Subscription = {
  listeners: Set<() => void>
  value: NativeView | null | undefined
  stream?: ReturnType<Context['remote']['$stream']>
}
type NativeViewProps = Pick<Session, 'useSession' | 'useProjection'> & Partial<Pick<Session, 'sessionId' | 'useAccess'>> & {
  views?: ReturnType<typeof mountNativeViews>
}

function publish(subscription: Subscription, value: Subscription['value']): void {
  if (subscription.value === value) return
  subscription.value = value
  for (const notify of subscription.listeners) notify()
}

async function mount(ctx: Context) {
  try { return await ctx.remote.$mount(viewRemote) }
  catch { return undefined }
}

export function mountNativeViews(ctx: Context) {
  const mounted = mount(ctx)
  const active = new Map<Binding, Map<string, Subscription>>()
  let disposed = false

  async function follow(id: string, sub: Subscription): Promise<void> {
    // Even an already mounted descriptor yields here. A StrictMode probe or an
    // abandoned binding must not open a second stream after unsubscribing.
    if (!await mounted || disposed || !sub.listeners.size) return
    const remote = ctx.get('remote.tavloCodex') as ViewRemote | undefined
    if (typeof remote?.watch !== 'function') return
    const clear = () => publish(sub, undefined)
    const stream = ctx.remote.$stream<ViewFrame>({
      name: 'tavloCodex', open: signal => remote.watch(id, signal),
      ended: () => new Error('Codex view stream ended'), carrierFailed: clear,
    })
    sub.stream = stream
    let instance: number | undefined, generation = 0, rev = 0
    try {
      for await (const item of stream) {
        if (disposed || !sub.listeners.size || stream.signal.aborted) break
        if (item.signal.aborted || item.generation < generation) continue
        const frame = viewFrameSchema.safeParse(item.value).data
        if (!frame || frame.sessionId !== id || (instance !== undefined && frame.createdAt !== instance)) {
          clear()
          break
        }
        if (item.generation !== generation) {
          instance = frame.createdAt
          generation = item.generation
          rev = 0
          item.signal.addEventListener('abort', clear, { once: true })
          item.accept()
        }
        if (frame.rev <= rev) continue
        rev = frame.rev
        publish(sub, frame.view)
      }
    } finally {
      clear()
      await stream.dispose()
    }
  }

  ctx.effect(() => async () => {
    disposed = true
    const closing: Promise<void>[] = []
    for (const sessions of active.values()) for (const sub of sessions.values()) {
      publish(sub, undefined)
      if (sub.stream) closing.push(sub.stream.dispose())
    }
    active.clear()
    await Promise.allSettled(closing)
    const unmount = await mounted
    await unmount?.()
  }, 'tavlo-codex: session view streams')

  // The renderer binds useSession once per Session object. A replacement with
  // the same string id gets a fresh binding; never hand it the old snapshot.
  return (binding: Binding, id: string) => ({
    getSnapshot: () => active.get(binding)?.get(id)?.value,
    subscribe(notify: () => void) {
      if (disposed || !viewSessionIdSchema.safeParse(id).success) return () => {}
      const sessions = active.get(binding) ?? new Map<string, Subscription>()
      active.set(binding, sessions)
      const sub: Subscription = sessions.get(id) ?? { listeners: new Set(), value: undefined }
      sub.listeners.add(notify)
      if (!sessions.has(id)) {
        sessions.set(id, sub)
        // The Gateway owns retry policy. Never retry a denial or echo its payload.
        void follow(id, sub).catch(() => {})
      }
      return () => {
        if (!sub.listeners.delete(notify) || sub.listeners.size) return
        sessions.delete(id)
        if (!sessions.size) active.delete(binding)
        void sub.stream?.dispose().catch(() => {})
      }
    },
  })
}

const inactive = { getSnapshot: () => undefined, subscribe: () => () => {} }
const deny = () => false
export function useNativeView({ views, sessionId, useSession, useProjection, useAccess = deny }: NativeViewProps): NativeView | undefined {
  const legacy = useProjection('tavloCodex')
  const open = useSession(s => s.subagent === null && !s.removed && s.openState === 'open'
    && (!s.sessionId || !sessionId || s.sessionId === sessionId))
  const allowed = useAccess('tavloCodex/watch')
  const source = useMemo(() => views && sessionId && open && allowed ? views(useSession, sessionId) : inactive,
    [views, sessionId, open, allowed, useSession])
  const live = useSyncExternalStore(source.subscribe, source.getSnapshot)
  // Only an explicit null from this authorized generation selects the older
  // projection. Standalone projection-only components have no stream injected.
  if (!open) return undefined
  return !views || live === null ? legacy : live
}
