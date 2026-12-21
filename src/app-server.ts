/** JSONL, bidirectional JSON-RPC connection over a DSH-owned subprocess. */
import { addAbortListener } from 'node:events'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { RpcId, RpcNotification, RpcRequest } from './protocol.ts'
import { record } from './protocol.ts'

type HistoryMethod = 'thread/items/read' | 'thread/items/list'
export interface AppServer {
  request(method: string, params: Record<string, unknown>): Promise<unknown>
  /** Only isolates the waiter. Unbounded replies can still exceed the shared frame limit. */
  requestReadOnly?(method: HistoryMethod, params: Record<string, unknown>, signal: AbortSignal, timeoutMs: number): Promise<unknown>
  notify(method: string, params?: Record<string, unknown>): void
  respond(id: RpcId, result: unknown): void
  reject(id: RpcId, message: string): void
  close(): Promise<void>
}
export interface ServerHandlers {
  notification(message: RpcNotification): void
  request(message: RpcRequest): void
  failure(error: Error): void
}
/** A definitive RPC rejection: the caller may release input that was never accepted. */
export class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); this.name = 'RpcError' }
}
interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
  abortListener?: ReturnType<typeof addAbortListener>
}
const MAX_LINE_BYTES = 32 * 1024 * 1024
const MAX_HISTORY_TIMEOUT_MS = 2_000

export class AppServerClient implements AppServer {
  private sequence = 0
  private pending = new Map<RpcId, Pending>()
  private historyId: RpcId | undefined
  private buffer = ''
  private stderr = ''
  private failed: Error | undefined

  constructor(
    private readonly child: SubprocessHandle,
    private readonly handlers: ServerHandlers,
    private readonly timeoutMs: number,
    onStderr: (line: string) => void,
  ) {
    if (child.stdin === undefined || child.stdout === undefined) throw new Error('Codex requires piped stdin/stdout')
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.receive(chunk))
    child.stdout.on('error', (error: Error) => this.fail(error))
    child.stdin.on('error', (error: Error) => this.fail(error))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-16_384)
      onStderr(chunk.trimEnd())
    })
    void child.done.then(
      outcome => this.fail(new Error(`Codex app-server exited (${outcome.exitCode ?? outcome.signal ?? 'unknown'}).${this.stderr.length > 0 ? `\n${this.stderr}` : ''}`), 'exited'),
      error => this.fail(error instanceof Error ? error : new Error(String(error))),
    )
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.issue(method, params, this.timeoutMs)
  }
  requestReadOnly(method: HistoryMethod, params: Record<string, unknown>, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
    if (method !== 'thread/items/read' && method !== 'thread/items/list') return Promise.reject(new Error('Codex history method not allowed'))
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_HISTORY_TIMEOUT_MS) {
      return Promise.reject(new RangeError(`Codex history timeout must be 1–${MAX_HISTORY_TIMEOUT_MS} ms`))
    }
    if (!(signal instanceof AbortSignal)) return Promise.reject(new TypeError('Codex history requires an AbortSignal'))
    if (signal.aborted) return Promise.reject(new DOMException('Codex history request aborted', 'AbortError'))
    if (this.historyId !== undefined) return Promise.reject(new Error('Codex history request already in progress'))
    return this.issue(method, params, timeoutMs, signal)
  }
  private issue(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.failed !== undefined) return Promise.reject(this.failed)
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        const error = new Error(`Codex RPC timed out: ${method}`)
        // A lost metadata or post-interrupt receipt is not a transport fault.
        // Never retry a mutation or tear down a later turn on its behalf.
        if (signal === undefined && method !== 'thread/name/set' && method !== 'thread/backgroundTerminals/list'
          && method !== 'thread/backgroundTerminals/terminate') this.fail(error)
        else this.take(id)?.reject(error)
      }, timeoutMs)
      timer.unref()
      const pending: Pending = { resolve, reject, timer }
      this.pending.set(id, pending)
      let line: string
      try {
        if (signal !== undefined) {
          this.historyId = id
          pending.abortListener = addAbortListener(signal, () => {
            this.take(id)?.reject(new DOMException('Codex history request aborted', 'AbortError'))
          })
        }
        line = JSON.stringify({ id, method, params })
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error))
        if (signal === undefined) this.fail(cause)
        else this.take(id)?.reject(cause)
        return
      }
      // A parameter getter may have aborted or closed the connection during serialization.
      if (!this.pending.has(id)) return
      try { this.write(line) } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
  notify(method: string, params: Record<string, unknown> = {}): void { this.send({ method, params }) }
  respond(id: RpcId, result: unknown): void { this.send({ id, result }) }
  reject(id: RpcId, message: string): void { this.send({ id, error: { code: -32601, message } }) }

  async close(): Promise<void> {
    this.fail(new Error('Codex app-server connection closed'), 'closed')
    await this.child.done.catch(() => undefined)
  }
  private send(message: unknown): void {
    if (this.failed !== undefined) throw this.failed
    this.write(JSON.stringify(message))
  }
  private write(line: string): void {
    this.child.stdin!.write(`${line}\n`, error => { if (error) this.fail(error) })
  }
  private receive(chunk: string): void {
    if (this.failed !== undefined) return
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) { this.fail(new Error('Codex RPC message exceeds 32 MiB')); return }
      if (line.trim().length === 0) continue
      try { this.dispatch(record(JSON.parse(line))) } catch (error) {
        this.fail(new Error(`Invalid Codex RPC message: ${String(error)}`))
        return
      }
    }
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) this.fail(new Error('Codex RPC message exceeds 32 MiB'))
  }
  private dispatch(message: Record<string, unknown>): void {
    const { id, method } = message
    const validId = typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id))
    if (Object.hasOwn(message, 'id') && !validId) throw new Error('invalid RPC id')
    const hasError = Object.hasOwn(message, 'error')
    const hasResult = Object.hasOwn(message, 'result')
    if (Object.hasOwn(message, 'method')) {
      if (typeof method !== 'string' || hasError || hasResult) throw new Error('invalid RPC method envelope')
      const params = record(message.params)
      if (validId) this.handlers.request({ id, method, params })
      else this.handlers.notification({ method, params })
      return
    }
    if (!validId) throw new Error('missing response id or method')
    if (!this.pending.has(id)) return
    if (hasError) {
      // Only a well-formed error qualifies as an RPC rejection. Leave the waiter registered on
      // malformed or contradictory frames so fail() can reject it as an unknown outcome.
      if (hasResult) throw new Error('RPC response has both result and error')
      const { code, message: detail } = record(message.error)
      if (typeof code !== 'number' || !Number.isSafeInteger(code) || typeof detail !== 'string') {
        throw new Error('invalid RPC error body')
      }
      this.take(id)?.reject(new RpcError(code, detail))
    } else if (hasResult) this.take(id)?.resolve(message.result)
    else this.take(id)?.reject(new Error('Codex RPC response has neither result nor error'))
  }
  private take(id: RpcId): Pending | undefined {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    if (this.historyId === id) this.historyId = undefined
    clearTimeout(pending.timer)
    pending.abortListener?.[Symbol.dispose]()
    return pending
  }
  private fail(error: Error, cause: 'fault' | 'closed' | 'exited' = 'fault'): void {
    if (this.failed !== undefined) return
    this.failed = error
    this.buffer = ''
    for (const id of this.pending.keys()) this.take(id)?.reject(error)
    // The first terminal transition owns teardown, even if failure() re-enters close().
    try {
      if (cause === 'closed') this.child.stdin?.end()
      else this.handlers.failure(error)
    } finally {
      if (cause !== 'exited') this.child.terminate()
    }
  }
}
