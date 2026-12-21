/** Owner-only Session summaries on the existing Typert stream carrier. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionHeader } from '@deepseek-ai/dsh-session'
import type { NativeView } from './native-state.ts'
import { viewRemote, viewSessionIdSchema, viewSummarySchema, type ViewFrame, type ViewSummary } from './view-contract.ts'

const [descriptor] = viewRemote.descriptors
const MAX_READERS = 128
const MAX_PER_SESSION = 8

/** The public TypertGatewayBinding shape; keep the original Service identity. */
export function viewBinding<T extends object>(service: T) {
  return Object.freeze({ service, serviceKey: descriptor.service, namespace: descriptor.namespace })
}

export interface ViewOwner {
  readonly sessionId: string
  readonly createdAt: number
  readonly cwd: string
}
type ReadView = (owner: ViewOwner, signal: AbortSignal, inherited: boolean) => Promise<NativeView | undefined> | NativeView | undefined
interface SessionIdentity { header: SessionHeader; inheritedEventCount: number }
interface Cut { owner: ViewOwner; inheritedEventCount: number }
interface SessionQuery {
  observeSession(id: SessionId, options: { signal: AbortSignal; projectionMode: 'none' }): Promise<Disposable & SessionIdentity>
}
interface ViewInvocation {
  service: string
  request: { namespace: string; method: string; args: { sessionId: string } }
  peer: { principal: { kind: string }; signal: AbortSignal }
  signal: AbortSignal
}
interface Reader {
  id: SessionId
  stop: AbortController
  wake?: () => void
  latest?: { cut: Cut; view: ViewSummary }
}

function identity(id: SessionId, { header, inheritedEventCount }: SessionIdentity): Cut {
  if (header.id !== id || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0
    || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0
    || (header.cwd !== undefined && typeof header.cwd !== 'string')) throw new Error('Invalid Session identity')
  return { owner: Object.freeze({ sessionId: id, createdAt: header.createdAt, cwd: header.cwd ?? '' }), inheritedEventCount }
}

function sameOwner(a: Cut, b: Cut): boolean {
  return a.owner.sessionId === b.owner.sessionId && a.owner.createdAt === b.owner.createdAt && a.owner.cwd === b.owner.cwd
    && a.inheritedEventCount === b.inheritedEventCount
}

/** Explicitly opt in to display fields. Neither raw NativeState nor errors cross this boundary. */
function summary({ speed, usage, threadId, turnId, fastModeDefault, compaction, files, diff }: NativeView): ViewSummary {
  const tier = viewSummarySchema.shape.speed.shape.effectiveTier.safeParse(speed.effectiveTier)
  const { consumed, turnConsumed, nativeTotal, last, baseline, contextWindow, model, lastTurn } = usage
  return viewSummarySchema.parse({
    ...(threadId && { threadId }), ...(turnId && { turnId }),
    ...(fastModeDefault !== undefined && { fastModeDefault }),
    speed: { selected: speed.selected, capability: speed.capability,
      ...(tier.success && tier.data !== undefined && { effectiveTier: tier.data }) },
    usage: { consumed, turnConsumed, ...(nativeTotal && { nativeTotal }), ...(last && { last }),
      ...(baseline && { baseline }), ...(contextWindow !== undefined && { contextWindow }),
      ...(model && { model }), ...(lastTurn && { lastTurn }) },
    compaction: { status: compaction.status }, goal: null, hostGoal: null,
    ...(files && { files: files.slice(0, 8).map(({ callId, turnId, status, truncated }) => ({ callId, turnId, status, truncated })) }),
    ...(diff && turnId && diff.turnId === turnId && { diff: { turnId, text: '', truncated: true } }),
  })
}

export class ViewStream {
  private readonly readers = new Set<Reader>()
  private closed = false
  private unregister?: () => void

  constructor(private readonly ctx: Context, private readonly read: ReadView) {}

  register(): void {
    // These are optional on non-Web hosts. The child fiber owns registration
    // and withdraws the endpoint when its backing services disappear.
    this.ctx.inject(['typert', 'sessionQuery', 'sessions'], ctx => {
      if (this.closed) return
      const contribution = {
        package: viewRemote.package, face: 'host' as const, schemas: [],
        model: { services: [], events: [], objects: [] }, invocations: viewRemote.descriptors,
      }
      // The Host registry contributes register() via a declaration merge;
      // the client-only protocol types in this plugin do not include it.
      const typert = ctx.get('typert') as { register(value: typeof contribution): () => void } | undefined
      if (typeof typert?.register !== 'function') return
      const unregister = typert.register(contribution)
      this.unregister = unregister
      ctx.effect(() => () => {
        if (this.unregister !== unregister) return
        this.unregister = undefined
        this.stopReaders()
      }, 'tavloCodex.views')
    })
  }

  close(): void {
    this.closed = true
    this.stopReaders()
    this.unregister?.()
    this.unregister = undefined
  }

  private stopReaders(): void {
    for (const reader of this.readers) reader.stop.abort()
  }

  /** Replace the single pending snapshot, never accumulate deltas or retain a Session. */
  publish(session: Session, value: NativeView): void {
    if (!this.readers.size || this.ctx.get('sessions')?.get(session.id) !== session) return
    let latest: Reader['latest']
    for (const reader of this.readers) {
      if (reader.id !== session.id) continue
      try {
        latest ??= { cut: identity(session.id, session), view: summary(value) }
        reader.latest = latest
        reader.wake?.()
      } catch {
        // A malformed view must not break the turn, nor expose Zod's input in a Remote error.
        reader.stop.abort()
      }
    }
  }

  private async observe(id: SessionId, signal: AbortSignal): Promise<Cut> {
    signal.throwIfAborted()
    const live = this.ctx.get('sessions')?.get(id)
    if (live) return identity(id, live)
    const query: SessionQuery = this.ctx.get('sessionQuery')
    const lease = await query.observeSession(id, { signal, projectionMode: 'none' })
    try { return identity(id, lease) } finally { lease[Symbol.dispose]() }
  }

  private async baseline(id: SessionId, cut: Cut, signal: AbortSignal): Promise<ViewSummary | null> {
    const inherited = cut.inheritedEventCount > 0
    const value = cut.owner.cwd || inherited ? await this.read(cut.owner, signal, inherited) : undefined
    // A legacy fold may contain the parent's state. An inherited Session needs
    // its own snapshot (or a fresh default), never permission to use that fold.
    if (inherited && value === undefined) throw new Error('Inherited Session has no independent baseline')
    // A cold domain read can overlap deletion, replacement or live attachment.
    if (!sameOwner(cut, await this.observe(id, signal))) throw new Error('Session changed')
    return value === undefined ? null : summary(value)
  }

  async *watch(sessionId: string, signal: AbortSignal, call: Context): AsyncGenerator<ViewFrame> {
    // Gateway already checked the declared Session resource. Require the fixed
    // owner Peer as well, even if a future Host policy grants this action more widely.
    const invocation = Reflect.get(call, 'invocation') as ViewInvocation | undefined
    if (invocation?.peer.principal.kind !== 'owner' || invocation.peer.signal.aborted || invocation.signal !== signal
      || invocation.service !== descriptor.service || invocation.request.namespace !== descriptor.namespace
      || invocation.request.method !== descriptor.method || invocation.request.args.sessionId !== sessionId
      || !viewSessionIdSchema.safeParse(sessionId).success) throw new Error('View access denied')
    if (signal.aborted || this.closed || !this.unregister) return
    const id = SessionId(sessionId)
    if (this.readers.size >= MAX_READERS || [...this.readers].filter(r => r.id === id).length >= MAX_PER_SESSION) {
      throw new Error('Too many view subscriptions')
    }
    const reader: Reader = { id, stop: new AbortController() }
    const lifetime = AbortSignal.any([signal, reader.stop.signal])
    const stopped = Promise.withResolvers<void>()
    const release = () => {
      this.readers.delete(reader)
      reader.latest = undefined
      reader.wake?.()
      stopped.resolve()
    }
    // Subscribe before any await. A publication racing a slow disk read takes
    // precedence; each new carrier generation independently opens at rev 1.
    this.readers.add(reader)
    lifetime.addEventListener('abort', release, { once: true })
    const cold = new AbortController()
    try {
      const cut = await Promise.race([this.observe(id, lifetime), stopped.promise])
      if (!cut || lifetime.aborted) return
      let rev = 0
      const frame = (view: ViewSummary | null): ViewFrame => ({ version: 1, sessionId, createdAt: cut.owner.createdAt, rev: ++rev, view })
      if (!reader.latest) {
        const changed = Promise.withResolvers<void>()
        reader.wake = changed.resolve
        const initial = await Promise.race([this.baseline(id, cut, AbortSignal.any([lifetime, cold.signal])), changed.promise])
        reader.wake = undefined
        cold.abort()
        if (lifetime.aborted) return
        if (!reader.latest && initial !== undefined) {
          const live = this.ctx.get('sessions')?.get(id)
          if (live && !sameOwner(cut, identity(id, live))) throw new Error('Session changed')
          yield frame(initial)
        }
      }
      while (!lifetime.aborted) {
        if (!reader.latest) {
          await new Promise<void>(resolve => { reader.wake = resolve })
          reader.wake = undefined
          continue
        }
        const latest = reader.latest
        reader.latest = undefined
        const live = this.ctx.get('sessions')?.get(id)
        if (!live || !cut.owner.cwd || !sameOwner(cut, latest.cut) || !sameOwner(cut, identity(id, live))) {
          throw new Error('Session changed')
        }
        // The in-process carrier need not serialize items. Do not let one
        // consumer mutate a pending snapshot shared by another reader.
        yield frame(structuredClone(latest.view))
      }
    } catch {
      if (!lifetime.aborted) throw new Error('Session view unavailable')
    } finally {
      cold.abort()
      lifetime.removeEventListener('abort', release)
      release()
    }
  }
}
