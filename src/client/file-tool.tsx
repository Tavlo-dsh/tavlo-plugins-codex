/** Read-only file-result index in Tavlo's existing statistics slot. */
import { useId, useRef, useState, type CSSProperties } from 'react'
import type { NativeView } from '../native-state.ts'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { NativeReadings, type NativeStatsProps } from './NativeStats.tsx'
import { useNativeView } from './native-view.ts'
import type { NS } from './locales.ts'

type Copy = PropsLocale<typeof NS>['t']
type ResultRef = NonNullable<NativeView['files']>[number]
type FilePanelProps = Pick<NativeView, 'files' | 'diff'> & PropsLocale<typeof NS>
type StatsProps = NativeStatsProps & Pick<PropsRuntime<'conversation.composer.dock'>, 'sessionId'>

const validCallId = /^tavlo_[0-9a-f]{64}$/
const statusLabels = {
  inProgress: 'files.running', waiting: 'files.waiting', unknown: 'files.unknown', conflict: 'files.conflict',
  interruptRequested: 'files.interruptRequested', completed: 'files.completed', failed: 'files.failed',
  interrupted: 'files.interrupted', declined: 'files.declined', connectionLost: 'files.connectionLost',
} as const

export function patchQuery(callId: string, page = ''): string | undefined {
  if (!validCallId.test(callId) || (page !== '' && !/^[1-9][0-9]{0,4}$/.test(page))) return
  return `/codex patch ${callId}${page ? ` ${page}` : ''}`
}

const wrap: CSSProperties = { overflowWrap: 'anywhere', minInlineSize: 0 }
const modal: CSSProperties = {
  ...wrap, boxSizing: 'border-box', width: '94%', maxWidth: '34rem',
  maxHeight: '85dvh', overflow: 'auto', padding: '1rem',
  background: 'var(--dsw-specific-menu, Canvas)', color: 'var(--dsw-alias-label-primary, CanvasText)',
  border: '1px solid var(--dsw-alias-border-l1, GrayText)', borderRadius: 'var(--dsw-radius-lg, 8px)',
}
const flow: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minInlineSize: 0 }
const commandField: CSSProperties = { boxSizing: 'border-box', width: '100%', minInlineSize: 0, fontFamily: 'monospace' }

function QueryCommand({ command, label, t }: { command: string; label: string; t: Copy }) {
  const input = useRef<HTMLInputElement>(null)
  const [receipt, setReceipt] = useState<{ command: string; copied: boolean }>()
  const copy = async (): Promise<void> => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable')
      await navigator.clipboard.writeText(command)
      setReceipt({ command, copied: true })
    } catch {
      if (input.current?.value !== command) return
      input.current.focus()
      input.current.select()
      setReceipt({ command, copied: false })
    }
  }
  return <div style={wrap}>
    <label>{label}<input style={commandField} readOnly ref={input} value={command} /></label>
    <div style={flow}>
      <button type="button" onClick={() => { void copy() }}>{t('files.copy')}</button>
      {receipt?.command === command && <span role="status">{t(receipt.copied ? 'files.copied' : 'files.copyFallback')}</span>}
    </div>
  </div>
}

function FileResult({ entry, t }: { entry: ResultRef; t: Copy }) {
  const [page, setPage] = useState('')
  const command = patchQuery(entry.callId, page)
  const status = Object.hasOwn(statusLabels, entry.status) ? statusLabels[entry.status as keyof typeof statusLabels] : 'files.unknown'
  return <li style={{ ...wrap, marginBlock: '0.75rem' }}>
    <strong>{t(status)}</strong>{entry.truncated && <> · {t('files.truncated')}</>}
    <div>{t('files.turn', { id: entry.turnId })}</div>
    <div>{t('files.call')}: <code>{entry.callId}</code></div>
    {entry.status === 'completed' ? <>
      <label>{t('files.page')} <input type="text" inputMode="numeric" maxLength={5} size={4}
        value={page} aria-invalid={command === undefined} onChange={event => { setPage(event.currentTarget.value) }} /></label>
      {command === undefined ? <p role="status">{t('files.invalidPage')}</p>
        : <QueryCommand command={command} label={t('files.patchCommand')} t={t} />}
    </> : <QueryCommand command={`/codex progress ${entry.callId}`} label={t('files.recordCommand')} t={t} />}
  </li>
}

/** Render only Host-published identifiers/status and the separate turn-level preview. */
export function FileChanges({ files, diff, t }: FilePanelProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const seen = new Set<string>()
  const recent = (files ?? []).slice(0, 8).filter(entry => {
    if (!validCallId.test(entry.callId) || seen.has(entry.callId)) return false
    seen.add(entry.callId)
    return true
  })
  if (recent.length === 0 && !diff) return null
  return <>
    <button className="tavlo-codex-stat" type="button" aria-haspopup="dialog"
      onClick={() => { if (dialog.current && !dialog.current.open) dialog.current.showModal() }}>
      <span>{t('files.label')}</span>
    </button>
    <dialog ref={dialog} style={modal} aria-labelledby={titleId} data-tavlo-file-results>
      <header style={flow}>
        <h2 id={titleId} style={{ margin: 0, flex: '1 1 auto' }}>{t('files.title')}</h2>
        <button type="button" onClick={() => { dialog.current?.close() }}>{t('files.close')}</button>
      </header>
      <p>{t('files.queryHint')}</p>
      {recent.some(entry => entry.status === 'completed') && <p>{t('files.patchAvailability')}</p>}
      {recent.length !== 0 && <ul style={{ margin: 0, paddingInlineStart: '1.25rem' }}>
        {recent.map(entry => <FileResult key={entry.callId} entry={entry} t={t} />)}
      </ul>}
      {diff && <section>
        <h3>{t('files.turnDiff')}</h3>
        <div>{t('files.turn', { id: diff.turnId })}{diff.truncated && <> · {t('files.truncated')}</>}</div>
        {diff.text === '' ? <p>{t('files.noTurnDiffText')}</p> : <pre style={{ ...wrap, whiteSpace: 'pre-wrap', maxHeight: '15rem', overflowY: 'auto' }}><code>{diff.text}</code></pre>}
        <QueryCommand command="/codex progress" label={t('files.progressCommand')} t={t} />
      </section>}
    </dialog>
  </>
}

export function StatsWithFileChanges(props: StatsProps) {
  const state = useNativeView(props)
  if (!state) return null
  return <>
    <NativeReadings key={`stats:${props.sessionId}`} {...props} state={state} />
    <FileChanges key={props.sessionId} files={state.files} diff={state.diff} t={props.t} />
  </>
}
