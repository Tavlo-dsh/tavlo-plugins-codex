// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement, type ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply } from '../src/client/index.ts'
import { FileChanges, StatsWithFileChanges, patchQuery } from '../src/client/file-tool.tsx'
import { zh } from '../src/client/locales.ts'
import { initialNativeState, type NativeView } from '../src/native-state.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Toast: () => null,
  Tooltip: ({ children }: { children: unknown }) => children,
  IconDatabaseOutlineRegular: () => null,
  IconGaugeOutlineRegular: () => null,
  useDismissOnOutsidePointer: () => {},
}))

const id = (n: number) => `tavlo_${n.toString(16).padStart(64, '0')}`
const t: ComponentProps<typeof FileChanges>['t'] = (key, args) =>
  (zh[key as keyof typeof zh] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(args?.[name] ?? ''))
const file = (n: number, status: string, truncated = false) => ({ callId: id(n), turnId: '同一轮', status, truncated })
const turnText = 'diff --git a/项目 文件_一.txt b/项目 文件_一.txt\n-旧字\n+终态内容 <safe>\n'
const diff = { turnId: '回合-对照', text: turnText, truncated: true }
let restorers: (() => void)[]

function replace(target: object, property: PropertyKey, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, property)
  Object.defineProperty(target, property, { value, configurable: true })
  restorers.push(() => {
    if (previous) Object.defineProperty(target, property, previous)
    else Reflect.deleteProperty(target, property)
  })
}

beforeEach(() => {
  restorers = []
  // The test DOM does not lay out or supply a native browser modal top layer.
  replace(HTMLDialogElement.prototype, 'showModal', function (this: HTMLDialogElement) { this.open = true })
  replace(HTMLDialogElement.prototype, 'close', function (this: HTMLDialogElement) { this.open = false })
})
afterEach(() => {
  cleanup()
  for (const restore of restorers.reverse()) restore()
})

function open() {
  fireEvent.click(screen.getByRole('button', { name: '文件变更' }))
  return screen.getByRole('dialog', { name: 'Codex 最近的文件变更' })
}

describe('read-only file result index', () => {
  it('keeps the original slots and never intercepts an atomic tool card or executes a command', () => {
    const cleanupEffects: (() => void)[] = []
    const register = vi.fn(), execute = vi.fn()
    apply({
      effect: (handler: () => () => void) => { cleanupEffects.push(handler()) },
      locale: { register: () => () => {}, bind: () => t },
      slots: { inject: (_name: string, handler: () => void) => handler(), register },
      remote: { commands: { execute } },
    } as unknown as Context)
    try {
      expect(register.mock.calls.map(([record]) => [record.name, record.id])).toEqual([
        ['conversation.input.right', 'tavlo-codex-fast'], ['conversation.composer.dock', 'tavlo-codex-stats'],
      ])
      expect(register.mock.calls[1]?.[1]).toBe(StatsWithFileChanges)
      let state: NativeView = { ...initialNativeState(), threadId: 'tavlo-thread', files: [file(1, 'completed')], diff }
      const models = { current: null, pending: null }
      const useProjection = (key: string) => key === 'tavloCodex' ? state : { next: { provider: 'codex', model: 'default' } }
      const fixture: ComponentProps<typeof StatsWithFileChanges> = {
        useProjection: useProjection as ComponentProps<typeof StatsWithFileChanges>['useProjection'],
        useSession: select => select({ subagent: null, removed: false, openState: 'open' } as never),
        sessionId: SessionId('first'), t,
        directory: { getSnapshot: () => models as never, subscribe: () => () => {}, set: () => {}, update: () => {} },
      }
      const view = render(createElement(StatsWithFileChanges, fixture))
      expect(screen.getByRole('button', { name: /均速/ })).toBeTruthy()
      expect(screen.getByRole('button', { name: /上下文/ })).toBeTruthy()
      const dialog = open()
      fireEvent.change(within(dialog).getByRole('textbox', { name: '补丁页码（可留空）' }), { target: { value: '3' } })
      expect(within(dialog).getByDisplayValue(`/codex patch ${id(1)} 3`)).toBeTruthy()
      state = { ...state, files: [file(7, 'completed')], diff: undefined }
      view.rerender(createElement(StatsWithFileChanges, { ...fixture, sessionId: SessionId('second') }))
      expect(screen.queryByRole('dialog')).toBeNull()
      const second = open()
      expect(within(second).getByDisplayValue(`/codex patch ${id(7)}`)).toBeTruthy()
      expect(second.textContent).not.toContain(id(1))
      fireEvent.click(within(second).getByRole('button', { name: '关闭' }))
      expect(screen.queryByRole('dialog', { name: 'Codex 最近的文件变更' })).toBeNull()
      expect(execute).not.toHaveBeenCalled()
    } finally { for (const dispose of cleanupEffects.reverse()) dispose() }
  })

  it('hides stale UI when no projected record is available and accepts turn-only diffs', () => {
    const view = render(createElement(FileChanges, { t }))
    expect(screen.queryByRole('button', { name: '文件变更' })).toBeNull()
    view.rerender(createElement(FileChanges, { t, diff }))
    const dialog = open()
    expect(within(dialog).queryAllByRole('listitem')).toHaveLength(0)
    expect(within(dialog).getByDisplayValue('/codex progress')).toBeTruthy()
    view.rerender(createElement(FileChanges, { t }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows at most eight newest references with distinct stopped, failed, denied, and unknown states', () => {
    const statuses = ['completed', 'failed', 'interrupted', 'declined', 'unknown', 'conflict', 'interruptRequested', 'waiting', 'connectionLost']
    render(createElement(FileChanges, { t, files: statuses.map((status, i) => file(i, status, i === 4)) }))
    const dialog = open()
    const list = within(dialog).getAllByRole('listitem')
    expect(list).toHaveLength(8)
    for (const [i, status] of ['已完成', '失败', '已停止', '已拒绝', '结果未知，重试前先核查', '结果冲突，重试前先核查', '已请求停止，等待结果', '等待结果'].entries()) {
      expect(list[i]?.textContent).toContain(status)
      expect(list[i]?.textContent).toContain(id(i))
    }
    expect(list[4]?.textContent).toContain('内容已截断')
    expect(within(list[4]!).getByDisplayValue(`/codex progress ${id(4)}`)).toBeTruthy()
    expect(within(list[4]!).queryByLabelText('查询原补丁')).toBeNull()
    expect(dialog.textContent).not.toContain(id(8))
  })

  it('preserves raw turn text at a simulated narrow container: spaces, Chinese, underscores, newlines and escaped markup', () => {
    render(createElement('div', { style: { width: '320px' } }, createElement(FileChanges, { t, diff, files: [file(1, 'completed')] })))
    const dialog = open()
    const preview = dialog.querySelector('pre')!
    expect(preview.textContent).toBe(turnText)
    expect(preview.querySelector('safe')).toBeNull()
    expect(preview.style.whiteSpace).toBe('pre-wrap')
    expect(preview.style.overflowWrap).toBe('anywhere')
    expect(preview.style.minInlineSize).toBe('0')
    expect(dialog.style.width).toBe('94%')
    expect(dialog.style.maxWidth).toBe('34rem')
    expect(dialog.style.overflow).toBe('auto')
  })

  it('copies only explicit selected queries and falls back to selecting text if clipboard access fails', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('clipboard denied'))
    replace(navigator, 'clipboard', { writeText })
    render(createElement(FileChanges, { t, files: [file(1, 'completed')], diff }))
    const dialog = open()
    const commands = within(dialog).getAllByRole('button', { name: '复制命令' })
    expect(writeText).not.toHaveBeenCalled()
    fireEvent.click(commands[0]!)
    await waitFor(() => expect(within(dialog).getByText('已复制。')).toBeTruthy())
    expect(writeText.mock.calls).toEqual([[`/codex patch ${id(1)}`]])
    fireEvent.click(commands[1]!)
    const progress = within(dialog).getByDisplayValue('/codex progress') as HTMLInputElement
    await waitFor(() => expect(within(dialog).getByText('命令已选中，请使用设备的复制操作。')).toBeTruthy())
    expect(document.activeElement).toBe(progress)
    expect(progress.selectionStart).toBe(0)
    expect(progress.selectionEnd).toBe(progress.value.length)
    expect(writeText.mock.calls[1]).toEqual(['/codex progress'])
  })

  it('rejects untrusted ids, notices unknown status, and rejects invalid pages without running anything', () => {
    for (const value of ['0', '-1', '1.2', '01', '1 /codex', '100000', '1\n']) expect(patchQuery(id(1), value)).toBeUndefined()
    expect(patchQuery(`${id(1)}\n`)).toBeUndefined()
    expect(patchQuery('thread:nativeItem')).toBeUndefined()
    const duplicate = { ...file(1, 'completed'), turnId: 'duplicate' }
    render(createElement(FileChanges, { t, files: [file(1, 'futureStatus'), duplicate, { ...file(2, 'failed'), callId: 'old:tool' }, file(3, 'completed')] }))
    const dialog = open()
    const rows = within(dialog).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(dialog).getByText('结果未知，重试前先核查')).toBeTruthy()
    expect(dialog.textContent).not.toContain('old:tool')
    const completed = within(rows[1]!)
    fireEvent.change(completed.getByRole('textbox', { name: '补丁页码（可留空）' }), { target: { value: '-1' } })
    expect(completed.queryByRole('button', { name: '复制命令' })).toBeNull()
    expect(completed.getByRole('status').textContent).toBe('请输入最多五位的正整数页码。')
  })
})
