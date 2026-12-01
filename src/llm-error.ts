import { LlmError } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'

/** Construct an {@link LlmError} with a provider-specific failure code across DSH 0.2.2 / 0.2.x runtimes. */
export function providerLlmError(message: string, code: string, options?: ErrorOptions): LlmError {
  if (typeof LlmError.fromFailure === 'function') {
    return LlmError.fromFailure({ message, code }, options)
  }
  return new LlmError(message, code as BuiltinLlmFailureCode, options)
}
