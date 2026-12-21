import { describe, expect, it } from 'vitest'
import { HostGoalBridge, type HostGoal, type HostGoalRef } from '../src/host-goal.ts'
import { NativeControls } from '../src/native-controls.ts'
import { initialNativeState, nativeStateSchema, type NativeGoal, type NativeState } from '../src/native-state.ts'

const round = { id: 'dsh', revision: 1, round: 1 }
const initial = { id: 'dsh', revision: 1, objective: 'task', createdAt: 12345, phase: 'active', activation: 'armed', roundsStarted: 1 } as const
function goal(changes: Partial<NativeGoal> = {}): NativeGoal {
  return { threadId: 'thread', objective: 'task', createdAt: 1, updatedAt: 2, status: 'paused', tokensUsed: 4, tokenBudget: 10, timeUsedSeconds: 3, ...changes }
}

// Only the official native fields cross this boundary. DSH ids, revisions and
// admitted rounds belong to the bridge, not thread/goal/set.
function fixture(native: NativeGoal | null = null, host?: HostGoal) {
  let state: NativeState = { ...initialNativeState(), threadId: 'thread' }
  const calls: string[] = [], writes: Record<string, unknown>[] = []
  const settled: { ref: HostGoalRef; phase: string; message?: string }[] = []
  const peer = {
    host, native,
    read: () => Promise.resolve(peer.native) as Promise<NativeGoal | null>,
    onSet: () => {},
  }
  const request = async (method: string, params: Record<string, unknown>) => {
    calls.push(method)
    if (method === 'thread/goal/get') return { goal: await peer.read() }
    if (method === 'thread/goal/clear') { peer.native = null; return { cleared: true } }
    if (method !== 'thread/goal/set') throw new Error(`unexpected request: ${method}`)
    writes.push(params)
    const { origin, ...mutation } = params
    const prev = peer.native ?? goal({ tokensUsed: 0, tokenBudget: null })
    peer.native = goal({ ...prev, ...mutation, updatedAt: prev.updatedAt + 1 })
    const result = { goal: peer.native }
    peer.onSet()
    return result
  }
  const deps = { state: () => state, request, update: (patch: Partial<NativeState>) => { state = { ...state, ...patch } }, canEditGoal: () => !peer.host }
  const controls = new NativeControls(deps)
  const bridge = new HostGoalBridge({ ...deps, controls, bind: hostGoal => deps.update({ hostGoal }), host: {
    current: () => peer.host, settle: (ref, phase, reason) => {
      settled.push({ ref, phase, message: reason?.message })
      if (peer.host) peer.host = { ...peer.host, phase, activation: 'disarmed', revision: peer.host.revision + 1 }
    },
  } })
  return { peer, calls, writes, settled, controls, bridge, state: deps.state, update: deps.update }
}

describe('standalone native goal safety', () => {
  it.each([10, 11])('does not resume a paused goal after %i of 10 tokens', async tokensUsed => {
    const f = fixture(goal({ tokensUsed }))
    await expect(f.controls.changeGoal('resume')).rejects.toThrow(/预算/)
    expect(f.calls).toEqual(['thread/goal/get'])
    expect(f.state().goal).toEqual(f.peer.native)
  })

  it('refuses a resume if DSH took ownership during the read', async () => {
    const f = fixture(goal())
    f.peer.read = async () => { f.peer.host = initial; return f.peer.native }
    await expect(f.controls.changeGoal('resume')).rejects.toThrow(/归属|DSH/)
    expect(f.writes).toEqual([])
  })

  it('does not declare a successful resume if DSH preempts the acknowledgement', async () => {
    const f = fixture(goal())
    f.peer.onSet = () => { f.peer.host = initial }
    await expect(f.controls.changeGoal('resume')).rejects.toThrow(/归属|DSH/)
    expect(f.writes.filter(p => p.status === 'active')).toHaveLength(1)
    expect(f.writes.at(-1)).toEqual({ origin: 'automatic', status: 'paused' })
    expect(f.peer.native?.status).toBe('paused')
    expect(f.calls).not.toContain('turn/start')
  })

  it('does not revive a goal paused by the native executor before the resume reply', async () => {
    const f = fixture(goal())
    f.peer.onSet = () => {
      f.peer.native = goal({ status: 'paused', updatedAt: 4 })
      f.controls.observeGoal(f.peer.native)
    }
    await expect(f.controls.changeGoal('resume')).rejects.toThrow()
    expect(f.state().goal).toEqual(f.peer.native)
    expect(f.writes).toEqual([{ origin: 'user', status: 'active' }])
  })

  it.each(['active', 'complete'] as const)('reads through an equal-time %s notification instead of trusting its order', async status => {
    const f = fixture(goal({ status: 'complete' }))
    f.controls.observeGoal(goal({ status: status === 'active' ? 'complete' : 'active' }))
    const verify = f.controls.observeGoal(goal({ status }))
    if (status === 'active') expect(f.state().goal?.status).toBe('complete')
    await verify
    expect(f.calls).toEqual(['thread/goal/get'])
    expect(f.state().goal?.status).toBe('complete')
  })

  it('preserves completion if verification fails and clears the diagnostic only on recovery', async () => {
    const f = fixture(goal({ status: 'complete' }))
    f.controls.observeGoal(f.peer.native)
    const read = f.peer.read
    f.peer.read = async () => { throw new Error('unavailable') }
    await f.controls.observeGoal(goal({ status: 'active' }))
    expect(f.state().goal?.status).toBe('complete')
    expect(f.state().goalControl.error).toContain('unavailable')
    f.peer.read = read
    await f.controls.getGoal()
    expect(f.state().goalControl.error).toBeUndefined()
  })

  it('does not let a delayed verification restore a cleared goal', async () => {
    const f = fixture(goal({ status: 'complete' }))
    f.controls.observeGoal(f.peer.native)
    const deferred = Promise.withResolvers<NativeGoal | null>()
    f.peer.read = () => deferred.promise
    const verification = f.controls.observeGoal(goal({ status: 'active' }))
    f.controls.observeGoal(null)
    deferred.resolve(goal({ status: 'active' }))
    await verification
    expect(f.calls).toEqual(['thread/goal/get'])
    expect(f.state().goal).toBeNull()
  })

  it('accepts an explicit same-second resume acknowledgement without resubmitting the objective or budget', async () => {
    const f = fixture(goal())
    f.peer.onSet = () => { f.peer.native!.updatedAt = 2 }
    await f.controls.changeGoal('resume')
    expect(f.writes).toEqual([{ origin: 'user', status: 'active' }])
    expect(f.state().goal).toEqual(goal({ status: 'active' }))
  })

  it('does not spend the same budget twice if a same-time read rolls usage back', async () => {
    const f = fixture(goal({ tokensUsed: 10 }))
    await f.controls.getGoal()
    f.peer.native = goal({ tokensUsed: 0 })
    await expect(f.controls.changeGoal('resume')).rejects.toThrow(/用量|预算|冲突/)
    expect(f.state().goal?.tokensUsed).toBe(10)
    expect(f.writes).toEqual([])
  })

  it('waits for an equal-time conflicting notification before acknowledging a resume', async () => {
    const f = fixture(goal())
    f.peer.onSet = () => {
      f.peer.native = goal({ status: 'complete' })
      void f.controls.observeGoal(f.peer.native)
    }
    await expect(f.controls.changeGoal('resume')).rejects.toThrow()
    expect(f.state().goal?.status).toBe('complete')
    expect(f.writes).toHaveLength(1)
  })

  it('does not pause a replacement discovered during a standalone boundary read', async () => {
    const f = fixture(goal({ status: 'active' }))
    await f.controls.getGoal()
    f.peer.native = goal({ status: 'active', createdAt: 50, updatedAt: 51 })
    await f.controls.changeGoal('pause', undefined, 'automatic')
    expect(f.writes).toEqual([])
    expect(f.peer.native.status).toBe('active')
  })

  it('preserves the configured native budget across explicit edits', async () => {
    const f = fixture(goal())
    await f.controls.setGoal('new task')
    expect(f.writes).toEqual([{ origin: 'user', status: 'paused', objective: 'new task', tokenBudget: 10 }])
    expect(f.peer.native).toMatchObject({ objective: 'new task', status: 'paused', tokenBudget: 10 })
  })

  it('does not redirect a resume to a different same-name native goal', async () => {
    const f = fixture(goal())
    await f.controls.getGoal()
    f.peer.native = goal({ createdAt: 50, updatedAt: 51 })
    await expect(f.controls.changeGoal('resume')).rejects.toThrow(/归属|改变/)
    expect(f.writes).toEqual([])
  })

  it('pauses a verified active acknowledgement that has already spent its budget', async () => {
    const f = fixture(goal())
    f.peer.onSet = () => { f.peer.native!.tokensUsed = 10 }
    await expect(f.controls.changeGoal('resume')).rejects.toThrow(/预算/)
    expect(f.writes.map(p => p.status)).toEqual(['active', 'paused'])
    expect(f.peer.native).toMatchObject({ status: 'paused', tokenBudget: 10, tokensUsed: 10 })
  })
})

describe('DSH binding and admission', () => {
  it.each(['paused', 'budgetLimited', 'complete'] as const)('does not claim an independent same-name %s goal', async status => {
    const native = goal({ status, tokensUsed: 10 }), f = fixture(native, initial)
    await expect(f.bridge.prepare(round).catch(() => false)).resolves.toBe(false)
    expect(f.calls).toEqual(['thread/goal/get'])
    expect(f.state().hostGoal).toBeNull()
    expect(f.state().goal).toEqual(native)
    expect(f.settled[0]?.message).toMatch(/冲突|归属|独立/)
  })

  it.each(['id', 'hostCreated', 'nativeCreated', 'revision', 'changedWithoutEdit', 'missing'] as const)('refuses a mismatched %s binding without replacing it', async mismatch => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round); await f.bridge.finish()
    const binding = f.state().hostGoal
    f.peer.native = { ...f.peer.native!, tokenBudget: 10, tokensUsed: 4 }
    f.peer.host = { ...initial, roundsStarted: 2 }
    if (mismatch === 'id') f.peer.host.id = 'another'
    if (mismatch === 'hostCreated') f.peer.host = { ...f.peer.host, createdAt: 99999 }
    if (mismatch === 'nativeCreated') f.peer.native.createdAt++
    if (mismatch === 'revision') { f.peer.host.revision = 2; await f.bridge.sync(); f.peer.host.revision = 1 }
    if (mismatch === 'changedWithoutEdit') f.peer.host.objective = 'unversioned edit'
    if (mismatch === 'missing') f.peer.native = null
    const before = f.writes.length, previous = f.state().hostGoal
    const source = { id: f.peer.host.id, revision: f.peer.host.revision, round: 2 }
    expect(await f.bridge.prepare(source).catch(() => false)).toBe(false)
    expect(f.writes).toHaveLength(before)
    expect(f.state().hostGoal).toEqual(mismatch === 'revision' ? previous : binding)
    expect(f.calls).not.toContain('thread/goal/clear')
  })

  it('keeps the native budget on pause, edit and a newly admitted resume', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round)
    f.peer.native = { ...f.peer.native!, tokenBudget: 10, tokensUsed: 4 }
    f.peer.host = { ...initial, phase: 'paused', activation: 'disarmed', revision: 2 }
    await f.bridge.finish(); await f.bridge.sync()
    f.peer.host = { ...f.peer.host, objective: 'revised', revision: 3 }
    await f.bridge.sync()
    expect(f.peer.native).toMatchObject({ status: 'paused', tokenBudget: 10, tokensUsed: 4, objective: 'revised' })
    f.peer.host = { ...initial, objective: 'revised', revision: 4, roundsStarted: 2 }
    await f.bridge.sync()
    expect(await f.bridge.prepare(round)).toBe(false)
    expect(await f.bridge.prepare({ ...round, revision: 4, round: 2 })).toBe(true)
    expect(f.peer.native).toMatchObject({ status: 'active', tokenBudget: 10, tokensUsed: 4, objective: 'revised' })
    expect(f.writes.filter(p => p.status === 'active')).toHaveLength(2)
    expect(f.settled).toEqual([])
  })

  it('does not edit away a spent paused budget even if the host has more rounds', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round); await f.bridge.finish()
    f.peer.native = { ...f.peer.native!, tokensUsed: 10, tokenBudget: 10 }
    f.peer.host = { ...initial, revision: 2, objective: 'revised', phase: 'paused', activation: 'disarmed' }
    const before = f.writes.length
    await f.bridge.sync()
    f.peer.host = { ...initial, revision: 3, objective: 'revised', roundsStarted: 2 }
    expect(await f.bridge.prepare({ ...round, revision: 3, round: 2 })).toBe(false)
    expect(f.writes).toHaveLength(before)
    expect(f.peer.native).toMatchObject({ tokenBudget: 10, tokensUsed: 10, status: 'paused' })
    expect(f.settled.at(-1)?.phase).toBe('blocked')
  })

  it('stops if Codex resets nonzero budget usage while editing the objective', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round); await f.bridge.finish()
    f.peer.native = { ...f.peer.native!, tokensUsed: 4, tokenBudget: 10 }
    f.peer.host = { ...initial, revision: 2, objective: 'revised', phase: 'paused', activation: 'disarmed' }
    f.peer.onSet = () => { f.peer.native!.tokensUsed = 0 }
    await expect(f.bridge.sync()).rejects.toThrow(/预算用量/)
    expect(f.peer.native).toMatchObject({ status: 'paused', tokenBudget: 10 })
    f.peer.host = { ...initial, revision: 3, objective: 'revised', roundsStarted: 2 }
    expect(await f.bridge.prepare({ ...round, revision: 3, round: 2 })).toBe(false)
    expect(f.writes.filter(p => p.status === 'active')).toHaveLength(1)
  })

  it('blocks a spent active goal at the boundary, before the host can schedule another round', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round)
    f.peer.native = { ...f.peer.native!, tokenBudget: 10, tokensUsed: 10 }
    await f.bridge.finish()
    expect(f.peer.native?.status).toBe('paused')
    expect(f.settled.at(-1)?.phase).toBe('blocked')
    expect(f.settled.at(-1)?.message).toMatch(/预算/)
  })

  it('does not activate the same admitted round twice', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round); await f.bridge.finish()
    expect(await f.bridge.prepare(round)).toBe(false)
    expect(f.writes.filter(p => p.status === 'active')).toHaveLength(1)
  })

  it('verifies the persisted admission after a restart and leaves ordinary user turns passive', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round); await f.bridge.finish()
    const recovered = fixture(f.peer.native, initial)
    recovered.update(nativeStateSchema.parse(f.state()))
    expect(await recovered.bridge.prepare(round)).toBe(false)
    expect(await recovered.bridge.prepare()).toBe(true)
    expect(recovered.writes).toEqual([])
    recovered.peer.host = { ...initial, roundsStarted: 2 }
    expect(await recovered.bridge.prepare({ ...round, round: 2 })).toBe(true)
    expect(recovered.writes).toEqual([{ origin: 'user', status: 'active' }])
  })

  it('revokes an activation if the host changes in flight and pauses only that native instance', async () => {
    const f = fixture(null, initial)
    f.peer.onSet = () => {
      if (f.peer.native?.status === 'active') f.peer.host = { ...initial, revision: 2, phase: 'paused', activation: 'disarmed' }
    }
    expect(await f.bridge.prepare(round)).toBe(false)
    expect(f.peer.native?.status).toBe('paused')
    expect(f.writes.at(-1)).toEqual({ origin: 'automatic', status: 'paused' })
    expect(f.settled).toEqual([])
  })

  it('does not settle an unrelated native instance even if another binding arrives before finish', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round)
    f.update({ hostGoal: { ...f.state().hostGoal!, nativeCreatedAt: 50 } })
    f.peer.native = goal({ createdAt: 50, updatedAt: 51, status: 'complete' })
    expect(f.bridge.invalidated()).toBe(true)
    await f.bridge.finish()
    expect(f.settled).toEqual([])
  })

  it.each(['paused', 'spent', 'replaced', 'cleared'] as const)('revokes the right to append as soon as the admitted native goal is %s', async reason => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round)
    expect(f.bridge.invalidated()).toBe(false)
    const change = reason === 'spent' ? { tokensUsed: 10, tokenBudget: 10 } : reason === 'replaced' ? { createdAt: 50 } : { status: 'paused' }
    await f.controls.observeGoal(reason === 'cleared' ? null : { ...f.peer.native!, ...change, updatedAt: 51 })
    expect(f.bridge.invalidated()).toBe(true)
    expect(f.settled).toEqual([])
  })

  it('withholds append permission until a same-time conflict is resolved', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round)
    const verified = f.controls.observeGoal({ ...f.peer.native!, status: 'complete' })
    expect(f.bridge.invalidated()).toBe(true)
    await verified
    expect(f.bridge.invalidated()).toBe(false)
  })

  it('does not mistake passive synchronization for admission after a same-name revision', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round); await f.bridge.finish()
    f.peer.host = { ...initial, revision: 2 }
    await f.bridge.sync()
    expect(f.state().hostGoal).toMatchObject({ revision: 2, round: 1, admittedRevision: 1 })
    f.peer.native = { ...f.peer.native!, status: 'complete' }
    await f.bridge.sync()
    expect(f.settled).toEqual([])
    expect(f.writes.filter(p => p.status === 'active')).toHaveLength(1)
  })

  it('does not admit a second executor when the bound native goal unexpectedly restarted', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round); await f.bridge.finish()
    f.peer.native = { ...f.peer.native!, status: 'active' }
    f.peer.host = { ...initial, roundsStarted: 2 }
    expect(await f.bridge.prepare({ ...round, round: 2 })).toBe(false)
    expect(f.peer.native?.status).toBe('paused')
    expect(f.writes.at(-1)).toEqual({ origin: 'automatic', status: 'paused' })
    expect(f.writes.filter(p => p.status === 'active')).toHaveLength(1)
  })

  it('does not attribute a completion to a different round in the same revision', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round)
    f.peer.host = { ...initial, roundsStarted: 2 }
    f.peer.native = { ...f.peer.native!, status: 'complete' }
    expect(f.bridge.invalidated()).toBe(true)
    await f.bridge.finish()
    expect(f.settled).toEqual([])
  })

  it('does not automatically pause an unrelated replacement at a stale host boundary', async () => {
    const f = fixture(null, initial)
    await f.bridge.prepare(round)
    f.peer.native = goal({ createdAt: 50, updatedAt: 51, status: 'active' })
    const before = f.writes.length
    await f.bridge.finish()
    expect(f.writes).toHaveLength(before)
    expect(f.settled.some(s => s.phase === 'complete')).toBe(false)
  })
})
