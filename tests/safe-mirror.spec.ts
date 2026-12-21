import { describe, expect, it } from 'vitest'
import { itemOutcome } from '../src/events.ts'
import { mirrorArgs } from '../src/mirror-args.ts'
import type { NativeItem } from '../src/protocol.ts'

const secret = 'PRIVATE_FIXTURE_NOT_FOR_DISPLAY'
const hidden = { arguments: { query: secret }, _meta: { trace: secret }, params: { nested: secret } }
const mcp = { id: 'm', type: 'mcpToolCall', server: 'docs', tool: 'search', status: 'completed', ...hidden }

describe('safe tool results', () => {
  it('M01: bounds MCP text including the truncation marker and retains allowed structured results', () => {
    const content = [{ type: 'text', text: 'x'.repeat(70_000) + 'END' }]
    const outcome = itemOutcome({ ...mcp, result: { content, structuredContent: { answer: 9 }, _meta: hidden } })
    expect(outcome.isError).toBe(false)
    expect(outcome.text.length).toBeLessThanOrEqual(65_536)
    expect(outcome.text.startsWith('[Earlier output truncated]')).toBe(true)
    expect(outcome.text).toContain('END')
    expect(outcome.text).toContain('"answer":9')
    expect(outcome.text).not.toContain(secret)
  })

  it('retains exact-limit content, bounds multiple blocks, and never splits a surrogate pair', () => {
    const content = (text: string) => ({ type: 'text', text })
    const exact = 'x'.repeat(65_536)
    expect(itemOutcome({ ...mcp, result: { content: [content(exact)] } }).text === exact).toBe(true)
    const tail = '😀'.repeat(35_000) + 'tail'
    const long = itemOutcome({ ...mcp, result: { content: [content(exact), content(tail)] } })
    expect(long.text.length).toBeLessThanOrEqual(65_536)
    expect(long.text.endsWith('tail')).toBe(true)
    expect(long.text.isWellFormed()).toBe(true)
    const command = itemOutcome({ id: 'c', type: 'commandExecution', aggregatedOutput: tail, exitCode: 0 })
    expect(command.text.length).toBeLessThanOrEqual(65_536)
    expect(command.text.endsWith('tail')).toBe(true)
  })

  it('M02: extracts only approved scalar fields from structuredContent without serializing the envelope', () => {
    const structuredContent = { n: 2, ok: false, summary: 'public', answer: { nested: secret }, token: secret, ...hidden }
    const outcome = itemOutcome({ ...mcp, result: { content: [], structuredContent, _meta: hidden } })
    expect(outcome.text).toContain('"n":2')
    expect(outcome.text).toContain('"ok":false')
    expect(outcome.text).toContain('public')
    expect(outcome.text).not.toMatch(/PRIVATE_FIXTURE|_meta|arguments|params|token|nested/)
    expect(outcome.isError).toBe(false)
  })

  it('does not traverse arbitrary structures or return raw error messages when no output is safe', () => {
    const nested: Record<string, unknown> = { ...hidden, password: secret }
    nested.self = nested
    const result = { content: [], structuredContent: nested, _meta: hidden }
    const restricted = itemOutcome({ ...mcp, result })
    expect(restricted.text).toMatch(/未展示|无法展示|无可展示/)
    expect(restricted.text).not.toContain(secret)
    const failed = itemOutcome({ ...mcp, status: 'failed', result: null, error: { message: secret } })
    expect(failed.isError).toBe(true)
    expect(failed.text).toMatch(/失败|failed/)
    expect(failed.text).not.toContain(secret)
  })

  it('marks deferred output and limits escaped structured strings without exposing private siblings', () => {
    const delayed = itemOutcome({ ...mcp, outputDeferred: true, result: { content: [{ type: 'text', text: secret }] } })
    expect(delayed.text).toContain('尚未取回')
    expect(delayed.text).not.toContain(secret)
    const escaped = '\0'.repeat(70_000) + secret
    const result = { structuredContent: { answer: escaped, summary: escaped, _meta: secret } }
    const outcome = itemOutcome({ ...mcp, result })
    expect(outcome.text.length).toBeLessThanOrEqual(65_536)
    expect(outcome.text).toContain('已截断')
    expect(outcome.text).not.toContain(secret)
  })

  it('uses each tool’s text block type and ignores lookalike or binary fields', () => {
    const content = [{ type: 'text', text: 'first', ...hidden }, { type: 'image', text: secret, data: secret },
      { type: 'inputText', text: 'dynamic' }, { text: secret }, { type: 'text', text: 'last' }]
    const outcome = itemOutcome({ ...mcp, aggregatedOutput: secret, result: { content } })
    expect(outcome.text).toBe('first\nlast')
    const dynamic = itemOutcome({ type: 'dynamicToolCall', id: 'd', ...hidden, success: false, contentItems: content })
    expect(dynamic).toEqual({ text: 'dynamic', isError: true })
  })

  it('does not display secret-marked blocks or inline image results disguised as text', () => {
    const content = [{ type: 'text', text: secret, isSecret: true }, { type: 'text', text: `data:image/png;base64,${secret}` }]
    const outcome = itemOutcome({ ...mcp, result: { content, structuredContent: { isSecret: true, answer: secret } } })
    expect(outcome.text).not.toContain(secret)
    expect(outcome.text).toContain('无可展示')
  })

  it('distinguishes command outcomes with empty output, absent output and absent exit code', () => {
    const cmd = { id: 'c', type: 'commandExecution', command: secret, status: 'completed', ...hidden }
    const empty = itemOutcome({ ...cmd, aggregatedOutput: '', exitCode: 0 })
    const absent = itemOutcome({ ...cmd, aggregatedOutput: null, exitCode: 0 })
    expect(empty.text).not.toBe(absent.text)
    expect(empty.text).toContain('0')
    expect(absent.text).not.toContain(secret)
    expect(itemOutcome({ ...cmd, exitCode: null }).text).toContain('未提供退出码')
    expect(itemOutcome({ ...cmd, status: 'declined' })).toMatchObject({ isError: true, text: expect.stringMatching(/拒绝|declined/) })
  })

  it.each(['fileChange', 'webSearch', 'collabAgentToolCall', 'mcpToolCall', 'dynamicToolCall', 'futureTool'])('does not serialize %s without a body', type => {
    const item = { type, id: 'i', ...hidden, status: 'completed', result: null, prompt: secret, changes: [{ diff: secret }] }
    const outcome = itemOutcome(item)
    expect(outcome.text).not.toContain(secret)
    expect(outcome.text).toMatch(/未展示|未提供|无法展示|无可展示/)
  })

  it('keeps image failure distinct from successful generation without displaying image data', () => {
    const image = { type: 'imageGeneration', id: 'i', status: 'completed', result: secret }
    expect(itemOutcome(image)).toEqual({ isError: false, text: 'Codex image generation completed.' })
    expect(itemOutcome({ ...image, failure: { message: secret } })).toEqual({ isError: true, text: 'Codex image generation failed.' })
    expect(itemOutcome({ ...image, status: 'failed' }).isError).toBe(true)
  })
})

describe('safe mirror arguments', () => {
  it('Q06: never records a secret question, option, form schema or answer in rawInput', () => {
    const args = mirrorArgs({ id: 'q', type: 'requestUserInput', ...hidden, questions: [
      { id: secret, isSecret: true, question: secret, options: [{ label: secret }] },
    ], requestedSchema: { properties: { [secret]: { type: 'string' } } }, answers: { password: secret } })
    expect(args.title).toBe('Codex 向用户提问')
    expect(JSON.stringify(args)).not.toMatch(/PRIVATE_FIXTURE|questions|isSecret|requestedSchema|answers/)
  })

  it('preserves display titles but never passes the original item or nested payloads to the host', () => {
    const cases: [NativeItem, string][] = [
      [mcp, 'docs · search'],
      [{ id: 'i', type: 'imageGeneration', inputImages: [secret], savedPath: secret }, 'imageGeneration'],
      [{ id: 'i', type: 'imageView', path: '/a.png' }, 'View /a.png'],
      [{ id: 's', type: 'webSearch', query: 'topic' }, 'Search topic'],
      [{ id: 'a', type: 'collabAgentToolCall', tool: 'spawnAgent', prompt: secret }, 'spawnAgent'],
      [{ id: 'a', type: 'approval', reason: 'approve edit' }, 'approve edit'],
      [{ id: 'c', type: 'commandExecution', command: 'pwd' }, 'pwd'],
    ]
    for (const [item, title] of cases) {
      const raw = { ...item, ...hidden, result: secret, imageMetadata: { bytes: secret }, aggregatedOutput: secret }
      const args = mirrorArgs(raw)
      expect(args.title).toBe(title)
      expect(args.input).not.toBe(raw)
      expect(JSON.stringify(args)).not.toContain(secret)
    }
  })

  it('keeps explicit patch fragments and raw patch text, not private change metadata', () => {
    const diff = '@@ -1 +1 @@\n-old\n+new'
    const change = { path: '/a', diff, kind: { type: 'update', move_path: '/b', ...hidden }, ...hidden }
    const args = mirrorArgs({ type: 'fileChange', id: 'f', changes: [change], ...hidden })
    expect(args.diffs).toEqual([{ path: '/a', oldText: 'old', newText: 'new' }])
    expect(args.input).toEqual({ changes: [{ path: '/a', diff, kind: { type: 'update', move_path: '/b' } }] })
    expect(JSON.stringify(args)).not.toContain(secret)
  })

  it('does not turn an inline image masquerading as a path into a title or location', () => {
    const args = mirrorArgs({ id: 'image', type: 'imageView', path: ` DATA:image/png;base64,${secret}` })
    expect(args.path).toBeUndefined()
    expect(JSON.stringify(args)).not.toContain(secret)
  })
})
