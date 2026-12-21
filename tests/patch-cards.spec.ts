import { describe, expect, it } from 'vitest'
import { fileChangeMirror, mirrorArgs, summarizeFilePatch } from '../src/mirror-args.ts'

function change(kind: Record<string, unknown>, diff: unknown, path = 'demo.txt') {
  return { id: 'edit', type: 'fileChange', changes: [{ path, kind, diff }] }
}

describe('file patch mirror arguments', () => {
  it('P01: keeps the existing unified update and the terminal command arguments', () => {
    expect(mirrorArgs(change({ type: 'update' }, '@@ -1 +1 @@\n-old\n+new\n same')).diffs)
      .toEqual([{ path: 'demo.txt', oldText: 'old\nsame', newText: 'new\nsame' }])
    expect(mirrorArgs({ id: 'cmd', type: 'commandExecution', command: 'pwd' }))
      .toMatchObject({ kind: 'execute', command: 'pwd', input: {} })
  })

  it.each(['+added', 'alpha\nbeta\n', '---keep\r\n+++keep\n\n', '   ', '',
    '@@ -0,0 +1 @@\n+this is file text, not a patch\n'])('P01/P02: retains create payload exactly: %j', diff => {
    const args = mirrorArgs(change({ type: 'add' }, diff))
    expect(args.diffs).toEqual([{ path: 'demo.txt', oldText: null, newText: diff }])
    expect(args.input).toEqual({ changes: [{ path: 'demo.txt', kind: { type: 'add' }, diff }] })
  })

  it('P01-extra: decodes a confirmed unified creation, preserving literal plus and no-newline marker semantics', () => {
    const diff = 'diff --git a/demo.txt b/demo.txt\nnew file mode 100644\n--- /dev/null\n+++ b/demo.txt\n@@ -0,0 +1 @@\n++added\n\\ No newline at end of file\n'
    expect(mirrorArgs(change({ type: 'add' }, diff)).diffs)
      .toEqual([{ path: 'demo.txt', oldText: null, newText: '+added' }])
  })

  it('P04: preserves body markers, blank lines and the changed line ending in unified patches', () => {
    const markerLines = '@@ -1 +1 @@\n---x\n+++x'
    expect(mirrorArgs(change({ type: 'update' }, markerLines)).diffs)
      .toEqual([{ path: 'demo.txt', oldText: '--x', newText: '++x' }])
    const withHead = '--- a/demo.txt\n+++ b/demo.txt\n@@ -1,2 +1,3 @@\n-old\r\n+new\r\n \r\n+\n'
    expect(mirrorArgs(change({ type: 'update' }, withHead)).diffs)
      .toEqual([{ path: 'demo.txt', oldText: 'old\r\n\r\n', newText: 'new\r\n\r\n\n' }])
    const explicitOldNoNewline = '@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n'
    expect(mirrorArgs(change({ type: 'update' }, explicitOldNoNewline)).diffs)
      .toEqual([{ path: 'demo.txt', oldText: 'old', newText: 'new\n' }])
  })

  it('retains all supplied hunks without inventing the omitted lines between them', () => {
    const diff = '@@ -1 +1 @@\n-first\n+changed\n@@ -10 +10 @@ heading\n-last\n+end\n'
    expect(mirrorArgs(change({ type: 'update' }, diff)).diffs)
      .toEqual([{ path: 'demo.txt', oldText: 'first\nlast\n', newText: 'changed\nend\n' }])
  })

  it('retains plain and unified deletion bodies, placing the deletion only on the old side', () => {
    const diff = '--- a/demo.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n---old\n-\n'
    expect(mirrorArgs(change({ type: 'delete' }, diff))).toMatchObject({
      kind: 'delete', diffs: [{ path: 'demo.txt', oldText: '--old\n\n', newText: '' }],
    })
    expect(mirrorArgs(change({ type: 'delete' }, '-literal\nrest\n')).diffs)
      .toEqual([{ path: 'demo.txt', oldText: '-literal\nrest\n', newText: '' }])
  })

  it('reports both move paths without reading a file or presenting an empty synthetic edit', () => {
    const kind = { type: 'update', move_path: 'renamed.txt' }
    const move = mirrorArgs(change(kind, ''))
    expect(move.title).toContain('demo.txt → renamed.txt')
    expect(move.kind).toBe('move')
    expect(move.diffs?.length ?? 0).toBe(0)
    expect(move.input).toEqual({ changes: [{ path: 'demo.txt', kind, diff: '' }] })
    const edited = mirrorArgs(change(kind, '@@ -1 +1 @@\n-before\n+after'))
    expect(edited.title).toContain('demo.txt → renamed.txt')
    expect(edited.diffs).toEqual([{ path: 'demo.txt', oldText: 'before', newText: 'after' }])
  })

  it.each([
    ['update', 'literal\n---old\n+++new\n'],
    ['update', '@@ invalid @@\n-old\n+new\n'],
    ['update', '@@ -1 +1 @@\n-old\n+new\nunknown suffix\n'],
    ['update', '@@ -1,2 +1 @@\n-old\n\\ No newline at end of file\n-impossible\n+new\n'],
    ['future', '+unknown\n'],
  ])('retains an unrecognized %s payload in the raw view instead of simulating a diff: %j', (type, diff) => {
    const args = mirrorArgs(change({ type }, diff))
    expect(args.diffs?.length ?? 0).toBe(0)
    expect(args.input).toMatchObject({ changes: [{ path: 'demo.txt', diff }] })
  })

  it('does not present missing or malformed data as an explicitly empty new file', () => {
    const args = mirrorArgs(change({ type: 'add' }, { token: 'PRIVATE_FIELD' }))
    expect(args.diffs?.length ?? 0).toBe(0)
    expect(JSON.stringify(args)).not.toContain('PRIVATE_FIELD')
  })

  it('P05: bounds the file display, labels the slice, and retains the original patch only in allowed inputs', () => {
    const diff = '😀'.repeat(33_000)
    const args = mirrorArgs(change({ type: 'add' }, diff))
    const summary = args.diffs?.[0]?.newText ?? ''
    expect(summary.length).toBeGreaterThan(0)
    expect(summary.length).toBeLessThanOrEqual(65_536)
    expect(summary.isWellFormed()).toBe(true)
    expect(`${args.title}\n${summary}`).toMatch(/截断|truncat/i)
    expect(args.input).toMatchObject({ changes: [{ diff }] })
  })

  it('bounds the generic raw preview without altering the source or hiding other changes', () => {
    const diff = 'future-raw\n' + 'x'.repeat(66_000)
    const item = change({ type: 'future' }, diff)
    item.changes.push(change({ type: 'add' }, 'kept\n', 'other.txt').changes[0]!)
    const file = fileChangeMirror(item)
    expect(file?.diffs).toBeUndefined()
    expect(file?.truncated).toBe(true)
    expect(file?.input.changes[0]?.diff).toBe(diff)
    expect(file?.previewInput.changes[0]?.diff?.length).toBeLessThanOrEqual(65_536)
    expect(file?.previewInput.changes[0]?.diff).toMatch(/^future-raw\n.*truncated/s)
    expect(file?.previewInput.changes[1]?.diff).toBe('kept\n')
    const atLimit = 'x'.repeat(65_536)
    expect(summarizeFilePatch(atLimit)).toEqual({ text: atLimit, truncated: false })
  })

  it('keeps moderation and secret decisions ahead of every file argument display', () => {
    const item = change({ type: 'update', move_path: 'PRIVATE_FIELD' }, 'PRIVATE_FIELD', 'PRIVATE_FIELD')
    for (const restricted of [
      { ...item, isSecret: true },
      { ...item, moderation: { display: { mode: 'hide' } } },
      { ...item, result: { isSecret: true } },
      { ...item, changes: [{ ...item.changes[0], isSecret: true }] },
    ]) {
      expect(fileChangeMirror(restricted)).toBeUndefined()
      const args = mirrorArgs(restricted)
      expect(args).toMatchObject({ input: {} })
      expect(JSON.stringify(args)).not.toContain('PRIVATE_FIELD')
    }
  })
})
