const MAX_PATCH_UNITS = 65_536
const PATCH_TRUNCATED = '\n[Patch truncated; see original patch]'
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/
const PREAMBLE = /^(?:diff --git .+|index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?|(?:new file|deleted file|old|new) mode \d+|(?:dis)?similarity index \d+%|rename (?:from|to) .+)$/
const NO_NEWLINE = '\\ No newline at end of file'

export function summarizeFilePatch(value: string): { text: string; truncated: boolean } {
  if (value.length <= MAX_PATCH_UNITS) return { text: value, truncated: false }
  const end = MAX_PATCH_UNITS - PATCH_TRUNCATED.length
  const last = value.charCodeAt(end - 1), next = value.charCodeAt(end)
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  return { text: value.slice(0, splitsPair ? end - 1 : end) + PATCH_TRUNCATED, truncated: true }
}

type Operation = 'add' | 'delete' | 'update'
interface Fragment { readonly text: string; noNewline?: true }
interface Fragments { oldText: string; newText: string }

/** CR may be part of a body line; strip it only while recognizing patch control lines. */
function control(line: string): string { return line.endsWith('\r') ? line.slice(0, -1) : line }

/** Decode only identifiable single-file unified patches. Never reconstruct omitted file context. */
function unifiedFragments(diff: string, operation: Operation): Fragments | undefined {
  const rows = diff.split('\n')
  const trailingNewline = rows.at(-1) === ''
  if (trailingNewline) rows.pop()
  let i = 0
  while (PREAMBLE.test(control(rows[i] ?? ''))) i++
  const oldHeader = control(rows[i] ?? ''), newHeader = control(rows[i + 1] ?? '')
  const hasHeaders = oldHeader.startsWith('--- ') && oldHeader.length > 4
    && newHeader.startsWith('+++ ') && newHeader.length > 4
  if (hasHeaders) {
    const fromNull = /^--- \/dev\/null(?:\t.*)?$/.test(oldHeader)
    const toNull = /^\+\+\+ \/dev\/null(?:\t.*)?$/.test(newHeader)
    if (fromNull !== (operation === 'add') || toNull !== (operation === 'delete')) return
    i += 2
  } else if (i > 0 || operation !== 'update') {
    // A create/delete body can literally start with a diff-like line. Require its file headers.
    return
  }

  const old: Fragment[] = [], next: Fragment[] = []
  while (i < rows.length) {
    const hunk = HUNK.exec(control(rows[i++]!))
    if (!hunk) return
    let oldCount = Number(hunk[1] ?? 1), nextCount = Number(hunk[2] ?? 1)
    if (!Number.isSafeInteger(oldCount) || !Number.isSafeInteger(nextCount)) return
    let previous: Fragment | undefined
    let hasBody = false
    while (i < rows.length && !HUNK.test(control(rows[i]!))) {
      const line = rows[i++]!
      if (control(line) === NO_NEWLINE) {
        if (!previous) return
        previous.noNewline = true
        previous = undefined
        continue
      }
      const mark = line[0]
      if (mark !== '-' && mark !== '+' && mark !== ' ') return
      const fragment: Fragment = { text: line.slice(1) }
      // Keep Codex's existing hunk-only shape, which can append unchanged context
      // after its quoted row counts. Do not extend that tolerance to signed lines.
      if (mark === ' ' && !hasHeaders && oldCount === 0 && nextCount === 0) {
        old.push(fragment)
        next.push(fragment)
      } else {
        if (mark !== '+') {
          if (--oldCount < 0) return
          old.push(fragment)
        }
        if (mark !== '-') {
          if (--nextCount < 0) return
          next.push(fragment)
        }
      }
      previous = fragment
      hasBody = true
    }
    if (!hasBody || oldCount !== 0 || nextCount !== 0) return
  }
  if ((old.length === 0 && next.length === 0)
    || old.some((line, index) => line.noNewline && index < old.length - 1)
    || next.some((line, index) => line.noNewline && index < next.length - 1)) return

  function join(lines: Fragment[]): string {
    // A compact payload without a final separator cannot establish a trailing LF.
    return lines.map((line, index) => line.text + (!line.noNewline && (index < lines.length - 1 || trailingNewline) ? '\n' : '')).join('')
  }
  return { oldText: join(old), newText: join(next) }
}

export function filePatchFragments(diff: string, operation: Operation): { oldText: string | null; newText: string } | undefined {
  const parsed = unifiedFragments(diff, operation)
  if (operation === 'add') return { oldText: null, newText: parsed?.newText ?? diff }
  if (operation === 'delete') return { oldText: parsed?.oldText ?? diff, newText: '' }
  return parsed
}
