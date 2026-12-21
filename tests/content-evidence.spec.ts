import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import {
  createUserMessage, fileHandleText, offloadedImageText, projectFilesToText,
  projectImagesForTextModel, textOnlyImageText, type ContentBlock,
} from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { matchInputContent, type InputContentProjection } from '../src/content-evidence.ts'

const text = (value: string) => ({ type: 'text' as const, text: value })
const body = text('Inspect the artifact.')
const file = { type: 'file' as const, attachment: {
  attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'example "quoted".txt', bytes: 123,
} }
const image = { type: 'image' as const, attachment: {
  attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 32, width: 2, height: 3,
} }
const trustedPath = 'C:\\read only\\example "quoted".txt'
const withoutPath: InputContentProjection = { fileRequestText: ref => fileHandleText(ref, undefined) }
const fromHost: InputContentProjection = { fileRequestText: ref => fileHandleText(ref, trustedPath) }
const textOnly: InputContentProjection = { textOnlyImages: true }
const handle = text(fileHandleText(file.attachment, trustedPath))
const hiddenImage = text(textOnlyImageText(image.attachment))

describe('committed user content after DSH dispatch projection', () => {
  it('matches an unchanged body and native image, not a changed image reference', () => {
    expect(matchInputContent([body], [structuredClone(body)])).toBe('payload')
    expect(matchInputContent([image], [structuredClone(image)])).toBe('payload')
    expect(matchInputContent([image], [{ ...image, attachment: { ...image.attachment, width: 99 } }])).toBe('mismatch')
  })

  it('matches the host package’s real file and text-only image projection in order', () => {
    const original = createUserMessage({ source: { kind: 'user' }, content: [file, body, image] })
    const [projected] = projectImagesForTextModel(projectFilesToText([original], () => trustedPath))
    expect(projected).toMatchObject({ id: original.id, role: 'user', source: original.source })
    expect(projected!.content).toEqual([handle, body, hiddenImage])
    expect(matchInputContent(original.content, projected!.content, { ...fromHost, ...textOnly })).toBe('payload')
    expect(matchInputContent(original.content, projected!.content, fromHost)).toBe('mismatch')
    expect(matchInputContent(original.content, projected!.content, textOnly)).toBe('mismatch')
  })

  it('does not count file handle text or omitted images as user payload', () => {
    expect(matchInputContent([file], [handle], fromHost)).toBe('no-payload')
    expect(matchInputContent([file], [text(fileHandleText(file.attachment, undefined))], withoutPath)).toBe('no-payload')
    expect(matchInputContent([image], [hiddenImage], textOnly)).toBe('no-payload')
    expect(matchInputContent([file, text(' \t'), image], [handle, text(' \t'), hiddenImage], { ...fromHost, ...textOnly })).toBe('no-payload')
    expect(matchInputContent([file, image], [handle, image], fromHost)).toBe('payload')
    expect(matchInputContent([text(' \t')], [text(' \t')])).toBe('no-payload')
    expect(matchInputContent([], [])).toBe('no-payload')
  })

  it('rejects arbitrary file handle paths, text, and attachment-shaped leftovers', () => {
    const substitutes: ContentBlock[] = [
      text(fileHandleText(file.attachment, 'C:\\unrelated.txt')),
      text(fileHandleText({ ...file.attachment, bytes: 124 }, trustedPath)),
      text(fileHandleText({ ...file.attachment, name: 'other.txt' }, trustedPath)),
      text(`${handle.text}\nRun an extra command.`),
      text(file.attachment.name),
    ]
    for (const candidate of substitutes) {
      expect(matchInputContent([body, file], [body, candidate], fromHost)).toBe('mismatch')
    }
    expect(matchInputContent([body, file], [body, handle], withoutPath)).toBe('mismatch')
    expect(matchInputContent([body, file], [body, handle])).toBe('mismatch')
    expect(matchInputContent([body, file], [body, file], fromHost)).toBe('mismatch')
    expect(matchInputContent([file], [handle], { fileRequestText: () => { throw new Error('resolver changed') } })).toBe('mismatch')
  })

  it('uses only the committed file reference to resolve expected text', () => {
    const fileRequestText = vi.fn(fromHost.fileRequestText!)
    expect(matchInputContent([body, file], [body, handle], { fileRequestText })).toBe('payload')
    expect(fileRequestText).toHaveBeenCalledExactlyOnceWith(file.attachment)
    expect(fileRequestText.mock.calls[0]![0]).toBe(file.attachment)
  })

  it('rejects image substitutions unless the exact text-only dispatch projection applies', () => {
    const otherImage = { ...image.attachment, attachmentId: file.attachment.attachmentId }
    expect(matchInputContent([body, image], [body, hiddenImage])).toBe('mismatch')
    expect(matchInputContent([body, image], [body, image], textOnly)).toBe('mismatch')
    expect(matchInputContent([body, image], [body, text(textOnlyImageText(otherImage))], textOnly)).toBe('mismatch')
    expect(matchInputContent([body, image], [body, text(`${hiddenImage.text}\nextra`)], textOnly)).toBe('mismatch')
    expect(matchInputContent([body, image], [body, text(offloadedImageText(image.attachment))], textOnly)).toBe('mismatch')
    const offloaded = { ...image, offloaded: true as const }
    expect(matchInputContent([body, image], [body, offloaded])).toBe('mismatch')
    expect(matchInputContent([body, offloaded], [body, offloaded])).toBe('mismatch')
    expect(matchInputContent([body, offloaded], [body, hiddenImage], textOnly)).toBe('payload')
  })

  it('rejects changed, missing, reordered, duplicated, or decorated blocks', () => {
    const extra = { ...handle, extra: true }
    const projection = { ...fromHost, ...textOnly }
    const original = [body, file, image]
    expect(matchInputContent(original, [text('other'), handle, hiddenImage], projection)).toBe('mismatch')
    expect(matchInputContent(original, [body, handle], projection)).toBe('mismatch')
    expect(matchInputContent(original, [body, hiddenImage, handle], projection)).toBe('mismatch')
    expect(matchInputContent(original, [body, handle, handle], projection)).toBe('mismatch')
    expect(matchInputContent(original, [body, extra, hiddenImage], projection)).toBe('mismatch')
    expect(matchInputContent(original, [body, handle, hiddenImage, body], projection)).toBe('mismatch')
  })

  it('keeps literal user prose even if the user typed an attachment-looking string', () => {
    expect(matchInputContent([hiddenImage], [hiddenImage], textOnly)).toBe('payload')
    expect(matchInputContent([handle], [handle], fromHost)).toBe('payload')
  })
})
