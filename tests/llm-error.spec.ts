import { describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { providerLlmError } from '../src/llm-error.ts'

describe('providerLlmError', () => {
  it('preserves custom provider codes via LlmError.fromFailure when available', () => {
    const cause = new Error('boom')
    const error = providerLlmError('Codex failed', 'CODEX_PERMISSION_UPDATE_FAILED', { cause })
    expect(error).toBeInstanceOf(LlmError)
    expect(error.message).toBe('Codex failed')
    expect(error.code).toBe('CODEX_PERMISSION_UPDATE_FAILED')
    expect(error.cause).toBe(cause)
    expect(error.failure).toEqual({ message: 'Codex failed', code: 'CODEX_PERMISSION_UPDATE_FAILED' })
  })

  it('falls back to the LlmError constructor when LlmError.fromFailure is absent', () => {
    const descriptor = Object.getOwnPropertyDescriptor(LlmError, 'fromFailure')
    const cause = new Error('legacy')
    try {
      Object.defineProperty(LlmError, 'fromFailure', { value: undefined, configurable: true, writable: true })
      const error = providerLlmError('Codex stopped', 'CODEX_STOPPED', { cause })
      expect(error).toBeInstanceOf(LlmError)
      expect(error.message).toBe('Codex stopped')
      expect(error.code).toBe('CODEX_STOPPED')
      expect(error.cause).toBe(cause)
      expect(error.failure).toEqual({ message: 'Codex stopped', code: 'CODEX_STOPPED' })
    } finally {
      if (descriptor !== undefined) Object.defineProperty(LlmError, 'fromFailure', descriptor)
    }
  })
})
