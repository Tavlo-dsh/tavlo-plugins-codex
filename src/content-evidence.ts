/** Compare a dispatch projection against one original, committed user message. */
import { isDeepStrictEqual } from 'node:util'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { textOnlyImageText, type ContentBlock } from '@deepseek-ai/dsh-llm'

export interface InputContentProjection {
  /** Use the same host LlmRuntime.fileRequestText as dispatch, never a path parsed from the candidate. */
  readonly fileRequestText?: (ref: FileAttachmentRef) => string
  /** True only when the prepared dispatch declares no image modality. */
  readonly textOnlyImages?: boolean
}

export type InputContentMatch = 'payload' | 'no-payload' | 'mismatch'

/**
 * The caller must still prove message identity, source and position. A matched
 * placeholder proves only the text DSH would send, not attached bytes or user
 * prose. No matched placeholder counts toward a native turn's usable payload.
 */
export function matchInputContent(
  original: readonly ContentBlock[], candidate: readonly ContentBlock[],
  projection?: InputContentProjection,
): InputContentMatch {
  if (!Array.isArray(original) || !Array.isArray(candidate) || original.length !== candidate.length) return 'mismatch'
  const expected: ContentBlock[] = []
  let hasPayload = false
  for (const [index, block] of original.entries()) {
    const received = candidate[index]
    if (!block || !received) return 'mismatch'
    if (block.type === 'file') {
      // The core always projects files, even when no readable path is available.
      if (received.type !== 'text' || !projection?.fileRequestText) return 'mismatch'
      try {
        const text = projection.fileRequestText(block.attachment)
        if (typeof text !== 'string' || !text.trim()) return 'mismatch'
        expected.push({ type: 'text', text })
      } catch { return 'mismatch' }
      continue
    }
    if (block.type === 'image') {
      if (projection?.textOnlyImages === true) {
        if (received.type !== 'text' || !block.attachment) return 'mismatch'
        expected.push({ type: 'text', text: textOnlyImageText(block.attachment) })
        continue
      }
      // A separate surface projection can mark an image offloaded. Never treat
      // that flag as content evidence for a native image submission.
      const ref = block.attachment
      if (block.offloaded !== undefined || !ref || typeof ref.attachmentId !== 'string' || !ref.attachmentId ||
        typeof ref.mediaType !== 'string' || !ref.mediaType ||
        !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || !Number.isSafeInteger(ref.width) || ref.width <= 0 ||
        !Number.isSafeInteger(ref.height) || ref.height <= 0) return 'mismatch'
      hasPayload = true
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      hasPayload = true
    }
    expected.push(block)
  }
  if (!isDeepStrictEqual(expected, candidate)) return 'mismatch'
  return hasPayload ? 'payload' : 'no-payload'
}
