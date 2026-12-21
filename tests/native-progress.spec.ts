import { describe, expect, it } from 'vitest'
import { itemOutcome } from '../src/events.ts'
import { MAX_TOOL_OUTPUT, NativeProgress } from '../src/native-progress.ts'
import { initialNativeState, nativeStateSchema } from '../src/native-state.ts'

describe('bounded native tool progress', () => {
  function setup() {
    let state = initialNativeState()
    state.threadId = 'thread'
    state.agents['thread:x'] = { threadId: 'thread:x', parentThreadId: 'thread', status: 'running' }
    const progress = new NativeProgress(() => state, patch => { state = { ...state, ...patch } })
    const emit = (method: string, params: Record<string, unknown>, key?: string, enrich?: boolean) => progress.notification({ method, params: { threadId: 'thread', turnId: 'turn', ...params } }, key, enrich)
    const tool = (itemId: string, turnId = 'turn', threadId = 'thread') => Object.values(state.tools).find(t => t.itemId === itemId && t.turnId === turnId && t.threadId === threadId)
    return { emit, progress, tool, state: () => state }
  }
  it('bounds streamed command output and replaces it with final output instead of duplicating it', () => {
    const t = setup()
    t.emit('item/started', { item: { type: 'commandExecution', id: 'cmd', status: 'inProgress' } })
    t.emit('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'x'.repeat(MAX_TOOL_OUTPUT + 100) })
    expect(t.tool('cmd')).toMatchObject({ output: 'x'.repeat(MAX_TOOL_OUTPUT), truncated: true })
    t.emit('item/completed', { item: { type: 'commandExecution', id: 'cmd', status: 'completed', aggregatedOutput: 'final' } })
    t.emit('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'late' })
    expect(t.tool('cmd')).toMatchObject({ output: 'final', status: 'completed', truncated: false })
  })
  it('keeps MCP messages, patch updates and turn diffs separate; cancellation settles only open tools', () => {
    const t = setup()
    t.emit('item/mcpToolCall/progress', { itemId: 'mcp', message: 'working' })
    t.emit('item/mcpToolCall/progress', { itemId: 'mcp', message: 'working' })
    t.emit('item/fileChange/patchUpdated', { itemId: 'edit', changes: [{ path: 'a', diff: '+new' }] })
    t.emit('turn/diff/updated', { diff: 'combined diff' })
    expect(t.tool('mcp')?.messages).toEqual(['working'])
    expect(t.tool('edit')?.patch).toBe('a\n+new')
    expect(t.state().diff?.text).toBe('combined diff')
    t.progress.stop('interrupted')
    expect(t.tool('mcp')?.status).toBe('interrupted')
  })

  const command = (id: string, status = 'inProgress') => ({ type: 'commandExecution', id, status })

  it('uses a structured key without a mirror ID and leaves legacy rows readable and untouched', () => {
    const t = setup()
    const legacy = { threadId: 'thread:x', turnId: 'earlier', itemId: 'y', type: 'commandExecution', status: 'completed', output: 'legacy', messages: [], truncated: false }
    t.state().tools['thread:x:y'] = legacy
    t.emit('item/started', { item: command('x:y') })
    t.emit('item/started', { threadId: 'thread:x', item: command('y') })
    t.emit('item/completed', { threadId: 'thread:x', item: { ...command('y', 'completed'), aggregatedOutput: 'child' } })
    t.emit('item/started', { turnId: 'next', item: command('x:y') })
    expect(t.tool('x:y')).toMatchObject({ status: 'inProgress' })
    expect(t.tool('x:y', 'next')).toMatchObject({ status: 'inProgress' })
    expect(t.tool('y', 'turn', 'thread:x')).toMatchObject({ status: 'completed', output: 'child' })
    expect(nativeStateSchema.parse(t.state()).tools['thread:x:y']).toEqual(legacy)
    expect(Object.keys(t.state().tools)).toHaveLength(4)
  })

  it('preserves a mirror row’s identity; corrects waiting or unknown only with its own terminal notification', () => {
    const t = setup()
    const key = 'tavlo_first', unknownKey = 'tavlo_unknown', nextKey = 'tavlo_next'
    t.emit('item/started', { item: command('same') }, key)
    t.emit('item/started', { item: command('other') }, unknownKey)
    t.progress.mark(key, 'waiting', '等待结果')
    t.progress.mark(unknownKey, 'unknown', '结果未知，先核查')
    t.progress.mark('tavlo_missing', 'waiting', '不能新增记录')
    t.emit('item/started', { turnId: 'next', item: command('same') }, nextKey)
    t.emit('item/completed', { turnId: 'next', item: command('same', 'completed') }, key)
    t.emit('item/completed', { item: command('same') }, key)
    t.emit('item/completed', { item: { ...command('same', 'completed'), outputDeferred: true } }, key)
    t.emit('item/completed', { itemId: 'same', item: { type: 'commandExecution', status: 'completed' } }, key)
    t.emit('item/completed', { itemId: 'different', item: command('same', 'completed') }, key)
    expect(t.state().tools[key]).toMatchObject({ turnId: 'turn', status: 'waiting', messages: ['等待结果'] })
    t.progress.mark(unknownKey, 'waiting', '重复回合通知不能使未知倒退为等待')
    expect(t.state().tools[unknownKey]).toMatchObject({ status: 'unknown', messages: ['结果未知，先核查'] })
    const end = (id: string) => ({ item: { ...command(id, 'completed'), aggregatedOutput: 'verified' } })
    t.emit('item/completed', end('same'), key)
    t.emit('item/completed', end('same'), key)
    t.emit('item/completed', end('other'), unknownKey)
    for (const corrected of [key, unknownKey]) {
      expect(t.state().tools[corrected]).toMatchObject({ turnId: 'turn', status: 'completed', output: 'verified' })
      expect(t.state().tools[corrected]?.messages.filter(message => message.includes('更正'))).toHaveLength(1)
    }
    expect(t.state().tools[nextKey]?.status).toBe('inProgress')
    expect(Object.keys(t.state().tools)).toHaveLength(3)
  })

  it('lets conflict override a completed status, bounds notices, and preserves unresolved rows on stop', () => {
    const t = setup()
    for (const [id, key] of [['wait', 'tavlo_wait'], ['unknown', 'tavlo_unknown'], ['open', 'tavlo_open']] as const) {
      t.emit('item/started', { item: command(id) }, key)
    }
    t.emit('item/completed', { item: command('done', 'completed') }, 'tavlo_done')
    t.progress.mark('tavlo_wait', 'waiting', '等待结果')
    t.progress.mark('tavlo_unknown', 'unknown', '结果未知')
    for (let i = 0; i < 40; i++) t.progress.mark('tavlo_done', 'conflict', `${i}:` + 'x'.repeat(5000))
    t.progress.mark('tavlo_done', 'conflict', '39:' + 'x'.repeat(5000))
    t.progress.mark('tavlo_done', 'unknown', '不应降级冲突')
    t.emit('item/completed', { item: command('done', 'completed') }, 'tavlo_done')
    t.progress.stop('connectionLost')
    expect(t.state().tools.tavlo_wait?.status).toBe('waiting')
    expect(t.state().tools.tavlo_unknown?.status).toBe('unknown')
    expect(t.state().tools.tavlo_open?.status).toBe('connectionLost')
    expect(t.state().tools.tavlo_done?.status).toBe('conflict')
    const messages = t.state().tools.tavlo_done?.messages ?? []
    expect(messages).toHaveLength(32)
    expect(messages[0]).toMatch(/^8:/)
    expect(messages.at(-1)).toMatch(/^39:/)
    expect(Math.max(...messages.map(message => message.length))).toBe(4000)
  })

  it('tracks the five extra item types without keeping raw status text or payload fields', () => {
    const t = setup()
    for (const type of ['imageGeneration', 'imageView', 'webSearch', 'collabAgentToolCall', 'dynamicToolCall']) {
      const item = { id: `item-${type}`, type, result: 'secret-result', arguments: { credential: 'secret-argument' }, query: 'secret-query', savedPath: 'secret-path', aggregatedOutput: 'secret-output', changes: [{ path: 'secret-patch' }] }
      t.emit('item/started', { item }, `tavlo_${type}`)
      expect(t.tool(item.id)).toMatchObject({ status: 'inProgress' })
      t.emit('item/completed', { item: { ...item, status: 'secret-invalid-status' } }, `tavlo_${type}`)
      expect(t.tool(item.id)).toMatchObject({ status: 'inProgress' })
      t.emit('item/completed', { item: { ...item, ...(type === 'dynamicToolCall' ? { success: false } : {}) } }, `tavlo_${type}`)
      expect(t.tool(item.id)).toEqual({ threadId: 'thread', turnId: 'turn', itemId: item.id, type, status: type === 'dynamicToolCall' ? 'failed' : 'completed', output: '', truncated: false, messages: [] })
    }
    expect(JSON.stringify(t.state().tools)).not.toContain('secret-')
  })

  it('only enriches missing command output after an explicit, same-mirror, same-status completion', () => {
    const t = setup()
    const key = 'tavlo_complete', failedKey = 'tavlo_failed', report = (id: string, status: string, aggregatedOutput: string) => ({ ...command(id, status), aggregatedOutput })
    t.emit('item/completed', { item: command('cmd', 'completed') }, key)
    t.emit('item/completed', { item: command('err', 'failed') }, failedKey)
    t.emit('item/completed', { item: command('plain', 'completed') })
    t.emit('item/completed', { item: report('cmd', 'completed', 'unapproved') }, key)
    t.emit('item/completed', { item: report('cmd', 'failed', 'wrong status') }, key, true)
    t.emit('item/completed', { turnId: 'next', item: report('cmd', 'completed', 'wrong turn') }, key, true)
    t.emit('item/completed', { threadId: 'thread:x', item: report('cmd', 'completed', 'wrong thread') }, key, true)
    t.emit('item/completed', { item: report('other', 'completed', 'wrong item') }, key, true)
    t.emit('item/completed', { item: report('plain', 'completed', 'no mirror key') }, undefined, true)
    t.emit('item/completed', { item: report('unexpected', 'completed', 'no prior row') }, 'tavlo_missing', true)
    expect(t.tool('cmd')).toMatchObject({ output: '', messages: [] })
    expect(t.tool('plain')).toMatchObject({ output: '', messages: [] })
    expect(t.tool('unexpected')).toBeUndefined()

    t.emit('item/completed', { item: report('cmd', 'completed', 'confirmed') }, key, true)
    t.emit('item/completed', { item: report('cmd', 'completed', 'must not overwrite') }, key, true)
    t.emit('item/completed', { item: report('err', 'failed', 'confirmed failed output') }, failedKey, true)
    expect(t.tool('cmd')).toMatchObject({ status: 'completed', output: 'confirmed', messages: [expect.stringContaining('更正')] })
    expect(t.tool('err')).toMatchObject({ status: 'failed', output: 'confirmed failed output' })
    expect(Object.keys(t.state().tools)).toHaveLength(3)
  })

  it('replaces partial deltas only after the first terminal frame omitted aggregated output', () => {
    const t = setup()
    const key = 'tavlo_partial', item = { ...command('partial', 'completed'), exitCode: 0 }
    t.emit('item/commandExecution/outputDelta', { itemId: item.id, delta: 'PARTIAL' }, key)
    t.emit('item/completed', { item: { ...item, aggregatedOutput: null } }, key)
    expect(t.tool(item.id)).toMatchObject({ status: 'completed', output: 'PARTIAL' })
    t.emit('item/completed', { item: { ...item, aggregatedOutput: 'PARTIAL + REAL COMPLETE' } }, key, true)
    expect(t.tool(item.id)).toMatchObject({ status: 'completed', output: 'PARTIAL + REAL COMPLETE', messages: [expect.stringContaining('更正')] })

    const key2 = 'tavlo_truncated', item2 = { ...item, id: 'truncated' }
    t.emit('item/commandExecution/outputDelta', { itemId: item2.id, delta: 'x'.repeat(MAX_TOOL_OUTPUT + 1) }, key2)
    t.emit('item/completed', { item: item2 }, key2)
    expect(t.tool(item2.id)).toMatchObject({ truncated: true })
    t.emit('item/completed', { item: { ...item2, aggregatedOutput: 'final bounded content' } }, key2, true)
    expect(t.tool(item2.id)).toMatchObject({ output: 'final bounded content', truncated: false })
  })

  it('never overwrites an explicitly empty aggregate or guesses the provenance of a restored empty row', () => {
    const t = setup()
    const empty = { ...command('empty', 'completed'), exitCode: 0 }
    t.emit('item/completed', { item: { ...empty, aggregatedOutput: '' } }, 'tavlo_empty')
    t.emit('item/completed', { item: { ...empty, aggregatedOutput: 'not a supplement' } }, 'tavlo_empty', true)
    expect(t.tool(empty.id)).toMatchObject({ output: '', messages: [] })

    const restore = { ...command('restore', 'completed'), exitCode: 0 }
    t.emit('item/completed', { item: restore }, 'tavlo_restore')
    let state = nativeStateSchema.parse(t.state())
    const progress = new NativeProgress(() => state, patch => { state = { ...state, ...patch } })
    progress.notification({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { ...restore, aggregatedOutput: 'no live evidence' } } }, 'tavlo_restore', true)
    expect(state.tools.tavlo_restore).toMatchObject({ output: '', messages: [] })
  })

  it('does not enrich unresolved/conflicting rows, or persist non-command aggregatedOutput', () => {
    const t = setup()
    const key = 'tavlo_test'
    t.emit('item/started', { item: command('cmd') }, key)
    t.progress.mark(key, 'waiting', '等待')
    t.emit('item/completed', { item: { ...command('cmd', 'completed'), aggregatedOutput: 'unsettled' } }, key, true)
    expect(t.tool('cmd')).toMatchObject({ status: 'waiting', output: '' })
    t.progress.mark(key, 'conflict', '冲突')
    t.emit('item/completed', { item: { ...command('cmd', 'completed'), aggregatedOutput: 'conflict' } }, key, true)
    expect(t.tool('cmd')).toMatchObject({ status: 'conflict', output: '' })

    t.emit('item/fileChange/outputDelta', { itemId: 'edit', delta: 'file stream' }, 'tavlo_edit')
    t.emit('item/completed', { item: { type: 'fileChange', status: 'completed', id: 'edit', aggregatedOutput: 'non-protocol-file' } }, 'tavlo_edit')
    t.emit('item/completed', { item: { type: 'mcpToolCall', status: 'completed', id: 'mcp', aggregatedOutput: 'non-protocol-mcp' } }, 'tavlo_mcp')
    t.emit('item/completed', { item: { type: 'mcpToolCall', status: 'completed', id: 'mcp', aggregatedOutput: 'non-protocol-enrich' } }, 'tavlo_mcp', true)
    expect(t.tool('edit')).toMatchObject({ output: 'file stream', status: 'completed' })
    expect(t.tool('mcp')).toMatchObject({ output: '', status: 'completed' })
    expect(JSON.stringify(t.state().tools)).not.toContain('non-protocol-')
  })

  it.each(['mcpToolCall', 'dynamicToolCall'] as const)('keeps late verified %s result text separate from progress notices', type => {
    const t = setup(), key = 'tavlo_late'
    const isError = type === 'dynamicToolCall'
    const blockType = isError ? 'inputText' : 'text'
    const blocks = [{ type: blockType, text: 'approved body' }, { type: blockType, text: 'secret-block', isSecret: true },
      { type: 'image', data: 'secret-image' }]
    const item = { id: 'late', type, status: 'completed', arguments: { credential: 'secret-argument' },
      ...(isError ? { success: false, contentItems: blocks } : { result: { content: blocks,
        structuredContent: { credentials: 'secret-structure' }, _meta: { token: 'secret-meta' } } }) }
    t.emit('item/started', { item: { id: item.id, type } }, key)
    if (!isError) t.emit('item/mcpToolCall/progress', { itemId: item.id, message: 'working' }, key)
    t.progress.mark(key, 'unknown', '等待超时')
    t.progress.correct(key, itemOutcome(item))
    const corrected = t.state().tools[key]
    expect(corrected).toMatchObject({ threadId: 'thread', turnId: 'turn', itemId: item.id, type,
      status: isError ? 'failed' : 'completed', output: 'approved body', truncated: false })
    expect(corrected?.messages).toEqual([...(isError ? [] : ['working']), '等待超时', expect.stringMatching(/更正.*迟到/)])
    expect(JSON.stringify(t.state())).not.toContain('secret-')
    t.progress.correct(key, { text: 'must not overwrite', isError })
    expect(t.state().tools[key]).toBe(corrected)
  })

  it('marks a bounded late result as truncated without placing the body in a notice', () => {
    const t = setup(), key = 'tavlo_long'
    const item = { id: 'long', type: 'mcpToolCall', status: 'completed',
      result: { content: [{ type: 'text', text: 'discarded-head' + 'x'.repeat(MAX_TOOL_OUTPUT) + 'verified-tail' }] } }
    t.emit('item/started', { item: { id: item.id, type: item.type } }, key)
    t.progress.mark(key, 'unknown', '等待超时')
    t.progress.correct(key, itemOutcome(item))
    const corrected = t.state().tools[key]
    expect(corrected?.truncated).toBe(true)
    expect(corrected?.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT)
    expect(corrected?.output.endsWith('verified-tail')).toBe(true)
    expect(corrected?.output).not.toContain('discarded-head')
    expect(corrected?.messages.join('\n')).not.toMatch(/x{100}|verified-tail/)
  })

  it('keeps late restricted data hidden and does not correct an active, conflicting, or unmirrored row', () => {
    const t = setup(), key = 'tavlo_restricted_late', type = 'mcpToolCall'
    t.emit('item/mcpToolCall/progress', { itemId: 'restricted', message: 'prior progress now restricted' }, key)
    t.progress.mark(key, 'unknown', '等待超时')
    const restricted = itemOutcome({ id: 'restricted', type, status: 'completed', isSecret: true,
      result: { content: [{ type: 'text', text: 'restricted result' }] } })
    t.progress.correct(key, restricted)
    expect(t.tool('restricted')).toMatchObject({ status: 'completed', output: expect.stringContaining('受限内容未展示') })
    expect(JSON.stringify(t.state())).not.toMatch(/prior progress now restricted|restricted result/)

    t.emit('item/started', { item: { id: 'active', type } }, 'tavlo_active')
    t.emit('item/started', { item: { id: 'conflict', type } }, 'tavlo_conflict')
    t.progress.mark('tavlo_conflict', 'conflict', '终态冲突')
    t.emit('item/started', { threadId: 'thread:x', item: { id: 'child', type } })
    const unverified = { text: 'do not project', isError: false }
    t.progress.correct('tavlo_active', unverified)
    t.progress.correct('tavlo_conflict', unverified)
    t.progress.correct(JSON.stringify(['thread:x', 'turn', 'child']), unverified)
    expect(t.tool('active')).toMatchObject({ status: 'inProgress', output: '' })
    expect(t.tool('conflict')).toMatchObject({ status: 'conflict', output: '' })
    expect(t.tool('child', 'turn', 'thread:x')).toMatchObject({ status: 'inProgress', output: '' })
    expect(t.state().diagnostics).toEqual([])
  })

  it('diagnoses an unavailable mirror row once, without storing the result or creating a row', () => {
    const t = setup(), key = 'tavlo_missing_result'
    t.emit('item/completed', { item: { id: 'old', type: 'mcpToolCall', status: 'completed' } }, key)
    for (let i = 0; i < 128; i++) t.emit('item/started', { item: command(`active-${i}`) })
    expect(t.state().tools[key]).toBeUndefined()
    const outcome = { text: 'body not retained', isError: false }
    t.progress.correct(key, outcome)
    t.progress.correct(key, outcome)
    t.progress.correct(JSON.stringify(['thread', 'turn', 'no-mirror']), outcome)
    expect(Object.keys(t.state().tools)).toHaveLength(128)
    expect(t.state().tools[key]).toBeUndefined()
    expect(t.state().diagnostics.filter(entry => entry.message.includes(key))).toEqual([
      expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/迟到.*原进度.*不可查/) }),
    ])
    expect(JSON.stringify(t.state())).not.toMatch(/body not retained|no-mirror/)
  })

  it('records a stop request without claiming interruption and accepts a later confirmed result', () => {
    const t = setup()
    t.emit('item/started', { item: command('cmd') }, 'tavlo_cmd')
    t.progress.mark('tavlo_cmd', 'interruptRequested', '客户端已发出中止请求')
    expect(t.tool('cmd')).toMatchObject({ status: 'interruptRequested', messages: ['客户端已发出中止请求'] })
    t.emit('item/completed', { item: { ...command('cmd', 'completed'), aggregatedOutput: 'actually finished' } }, 'tavlo_cmd')
    expect(t.tool('cmd')).toMatchObject({ status: 'completed', output: 'actually finished' })
    t.progress.mark('tavlo_cmd', 'interruptRequested', '状态不可倒退')
    expect(t.tool('cmd')?.status).toBe('completed')
    t.emit('item/started', { item: command('stop') }, 'tavlo_stop')
    t.progress.mark('tavlo_stop', 'interruptRequested', '客户端已发出中止请求')
    t.progress.stop('interrupted')
    expect(t.tool('stop')?.status).toBe('interrupted')
  })

  it('retains unresolved rows on saturation and makes omitted progress visible without unbounded diagnostics', () => {
    const t = setup()
    t.emit('item/completed', { item: command('first-finished', 'completed') })
    for (let i = 0; i < 127; i++) t.emit('item/started', { item: command(`open-${i}`) }, `tavlo_${i}`)
    t.progress.mark('tavlo_0', 'waiting', '等待结果')
    t.progress.mark('tavlo_1', 'unknown', '结果未知')
    t.progress.mark('tavlo_2', 'conflict', '结果互相冲突')
    t.emit('item/started', { item: command('replacement') })
    expect(t.tool('first-finished')).toBeUndefined()
    expect(t.tool('replacement')).toMatchObject({ status: 'inProgress' })
    expect(t.state().diagnostics).toEqual([expect.objectContaining({ message: expect.stringContaining('已回收') })])
    for (let i = 0; i < 4; i++) t.emit('item/started', { item: command(`omitted-${i}`) })
    expect(t.tool('omitted-0')).toBeUndefined()
    expect(t.state().tools.tavlo_0?.status).toBe('waiting')
    expect(t.state().tools.tavlo_1?.status).toBe('unknown')
    expect(t.state().tools.tavlo_2?.status).toBe('conflict')
    expect(Object.keys(t.state().tools)).toHaveLength(128)
    expect(t.state().diagnostics).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringContaining('128') })])
  })

  it('records a conflict against a reclaimed mirror key without regenerating a tool row', () => {
    const t = setup(), key = 'tavlo_reclaimed'
    t.emit('item/completed', { item: command('old', 'completed') }, key)
    for (let i = 0; i < 128; i++) t.emit('item/started', { item: command(`open-${i}`) })
    expect(t.state().tools[key]).toBeUndefined()
    t.progress.mark(key, 'conflict', 'irrelevant raw detail')
    t.progress.mark(key, 'conflict', 'irrelevant duplicate detail')
    expect(t.state().tools[key]).toBeUndefined()
    expect(Object.keys(t.state().tools)).toHaveLength(128)
    expect(t.state().diagnostics.filter(entry => entry.message.includes(key))).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/结果冲突/) })])
    expect(JSON.stringify(t.state().diagnostics)).not.toContain('irrelevant')
  })
})
