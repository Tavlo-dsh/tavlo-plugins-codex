import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { GoalId } from '@deepseek-ai/dsh-goal'
import { describe, expect, it, vi } from 'vitest'
import { unseenUserInput } from '../src/request-input.ts'

const fixture = (role: string, id: string | undefined, kind: string | undefined, content: readonly object[]): RequestMessage =>
  ({ role, ...(id === undefined ? {} : { id }), ...(kind === undefined ? {} : { source: { kind } }), content }) as unknown as RequestMessage
const text = (text: string) => ({ type: 'text' as const, text })
const user = (id: string, ...content: object[]) => fixture('user', id, 'user', content)
const select = (messages: readonly RequestMessage[], ids: readonly string[] = ['u1', 'u2'], seen: readonly string[] = []) =>
  unseenUserInput(messages, new Set(seen), new Set(ids))

describe('Codex input selection safety', () => {
  it('deduplicates equal copies of the same message, not distinct IDs with equal text', () => {
    const first = user('u1', text('first'), text('second block'))
    const followup = user('u2', text('first'))
    expect(select([first, followup, structuredClone(first)])).toEqual({
      ids: ['u1', 'u2'], blocks: [text('first'), text('second block'), text('first')],
    })
  })

  it('rejects a repeated ID with different content without exposing that content in the error', () => {
    expect(() => select([user('u1', text('private-original')), user('u1', text('private-conflict'))])).toThrow(/相同.*编号.*不同/)
    expect(() => select([user('u1', text('private-original')), user('u1', text('private-conflict'))])).not.toThrow(/private-/)
  })

  it('rejects a repeated ID with different input sources', () => {
    expect(() => select([user('u1', text('same')), fixture('user', 'u1', 'schedule', [text('same')])])).toThrow(/相同.*编号.*不同/)
  })

  it('compares full attachment metadata rather than treating matching image IDs as enough', () => {
    const ref = { attachmentId: 'sha256:image', mediaType: 'image/png', bytes: 69, width: 1, height: 1, name: 'a.png' }
    const first = user('u1', { type: 'image', attachment: ref })
    const { blocks } = select([first, structuredClone(first)])
    expect(blocks).toEqual([{ type: 'image', ref }])
    expect(blocks[0]?.type === 'image' && blocks[0].ref).toBe(ref)
    expect(() => select([first, user('u1', { type: 'image', attachment: { ...ref, name: 'b.png' } })])).toThrow(/相同.*编号.*不同/)
  })

  it('rejects uncommitted inputs even beside a valid message and rejects an ID without a source', () => {
    const transient = fixture('user', undefined, undefined, [text('request-local input')])
    expect(() => select([transient])).toThrow(/无法提交.*持久/)
    expect(() => select([user('u1', text('committed')), transient])).toThrow(/无法提交.*持久/)
    expect(() => select([fixture('user', '', 'user', [text('empty ID')])], [''])).toThrow(/无法提交.*持久/)
    expect(() => select([fixture('user', 'u1', undefined, [text('unknown source')])])).toThrow(/无法提交.*来源/)
  })

  it('keeps previously seen and historical messages out of input selection', () => {
    const first = user('u1', text('prior input'))
    const followup = user('u2', text('follow-up'))
    expect(select([first], ['u1', 'u2'], ['u1'])).toEqual({ ids: [], blocks: [] })
    expect(select([first, followup], ['u1', 'u2'], ['u1'])).toEqual({ ids: ['u2'], blocks: [text('follow-up')] })
    expect(select([first, followup], ['u2'], ['u1'])).toEqual({ ids: ['u2'], blocks: [text('follow-up')] })
  })

  it('keeps a read-only file path verbatim and reports each unsent block kind separately', () => {
    const path = '  请只读 C:\\copy with spaces\\文件.txt\n'
    expect(select([user('u1', text(path), { type: 'audio' }, { type: 'file' }, { type: 'audio' }, {
      type: 'image', attachment: { attachmentId: 'missing' },
    })])).toEqual({ ids: ['u1'], blocks: [text(path)], omitted: ['audio', 'file', 'image'] })
  })

  it.each(['audio', 'file', 'image'])('flags %s-only input with no dispatchable blocks', type => {
    expect(select([user('u1', { type })])).toEqual({ ids: ['u1'], blocks: [], omitted: [type] })
  })

  it('ignores host system and plan updates without discarding real schedule and plan text', () => {
    const notices = [
      fixture('system', 's', 'system-prompt', [text('system update')]),
      fixture('developer', 'd', 'user', [text('developer update')]),
      fixture('user', 'p', 'plan-update', [text('plan update')]),
      fixture('user', 'n', 'schedule', [text('[SCHEDULE CHANGE] changed')]),
    ]
    const current = ['s', 'd', 'p', 'n', 'u1', 'u2']
    expect(select(notices, current)).toEqual({ ids: [], blocks: [] })
    const prompt = user('u1', text('[SCHEDULE CHANGE] is just text in this plan prompt'))
    const reminder = fixture('user', 'u2', 'schedule', [text('admitted reminder')])
    expect(select([...notices, prompt, reminder], current)).toEqual({ ids: ['u1', 'u2'], blocks: [...prompt.content, ...reminder.content] })
  })

  it('admits a verified goal round once and never treats a mirrored tool continuation as new input', () => {
    const goal = createUserMessage({ content: [text('Continue the plan')],
      source: { kind: 'goal', goalId: GoalId('g'), revision: 3, round: 2 } })
    const accept = vi.fn(({ id, revision, round }: { id: string; revision: number; round: number }) => id === 'g' && revision === 3 && round === 2)
    const current = new Set([goal.id, 'u1'])
    expect(unseenUserInput([goal, structuredClone(goal)], new Set(), current, accept)).toEqual({
      ids: [goal.id], blocks: [text('Continue the plan')], goalRound: { id: 'g', revision: 3, round: 2 },
    })
    expect(accept).toHaveBeenCalledOnce()
    expect(unseenUserInput([goal], new Set(), current, () => false)).toEqual({ ids: [], blocks: [] })
    const mirror = fixture('tool', 't', 'tool', [text('mirror result')])
    expect(unseenUserInput([goal, mirror], new Set(), current, accept)).toEqual({ ids: [], blocks: [] })
    expect(unseenUserInput([goal, mirror, user('u1', text('new input'))], new Set([goal.id]), current, accept)).toEqual({
      ids: ['u1'], blocks: [text('new input')],
    })
  })
})
