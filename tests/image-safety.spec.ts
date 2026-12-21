import { AttachmentId, type SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { importNativeImage } from '../src/native-images.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof fs>()
  return { ...real, lstat: vi.fn(real.lstat), open: vi.fn(real.open) }
})

// The compatibility suite's complete 1×1 PNG, not an image magic-byte stub.
const encoded = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const png = Buffer.from(encoded, 'base64')
const badChecksumPng = Buffer.from(png)
badChecksumPng[41] = badChecksumPng[41]! ^ 1 // Alter only one byte of IDAT data, leaving its recorded checksum untouched.
const result = `data:image/png;base64,${encoded}`
const generation = { id: 'g', type: 'imageGeneration' } as const
const view = { id: 'v', type: 'imageView' } as const
const ref = { attachmentId: AttachmentId('preview'), mediaType: 'image/png' as const, width: 1, height: 1, bytes: png.length }

async function fixture(run: (root: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'tavlo-image-safety-'))
  try { await run(await fs.realpath(dir)) }
  finally { await fs.rm(dir, { recursive: true, force: true }) }
}

function store(maxBytes = png.length) {
  return { maxBytes, save: vi.fn(async (_image: SaveImageAttachment) => ref) }
}

beforeEach(() => vi.clearAllMocks())

describe('native image admission', () => {
  it('falls back from a missing approved generated file to the unchanged inline bytes of the same item', () => fixture(async generatedRoot => {
    const images = store()
    await expect(importNativeImage({ ...generation, savedPath: join(generatedRoot, 'missing.png'), result }, images, { generatedRoot })).resolves.toEqual(ref)
    expect(images.save).toHaveBeenCalledExactlyOnceWith({ data: png, mediaType: 'image/png', name: 'codex-image' })
  }))

  it('keeps authorized local view and generated-file previews working', () => fixture(async root => {
    const path = join(root, 'image.png'), images = store()
    await fs.writeFile(path, png)
    await expect(importNativeImage({ ...view, path }, images, { viewRoot: root })).resolves.toEqual(ref)
    await expect(importNativeImage({ ...generation, savedPath: path }, images, { generatedRoot: root })).resolves.toEqual(ref)
    expect(images.save).toHaveBeenCalledTimes(2)
    expect(images.save).toHaveBeenLastCalledWith({ data: png, mediaType: 'image/png', name: 'image.png' })
  }))

  it('does not query or open an ungranted path, a sibling-prefix path or a crossing from the other item kind', () => fixture(async root => {
    const viewRoot = join(root, 'work'), separate = join(root, 'work-other'), images = store()
    await fs.mkdir(viewRoot)
    await fs.mkdir(separate)
    const outside = join(separate, 'private.png'), inside = join(viewRoot, 'image.png')
    await fs.writeFile(outside, png)
    await fs.writeFile(inside, png)
    await expect(importNativeImage({ ...view, path: outside }, images)).rejects.toThrow(/授权/)
    await expect(importNativeImage({ ...view, path: outside }, images, { viewRoot })).rejects.toThrow(/授权/)
    await expect(importNativeImage({ ...generation, savedPath: inside }, images, { viewRoot })).rejects.toThrow(/授权/)
    await expect(importNativeImage({ ...generation, savedPath: outside, result }, images, { generatedRoot: viewRoot })).resolves.toEqual(ref)
    expect(fs.lstat).not.toHaveBeenCalled()
    expect(fs.open).not.toHaveBeenCalled()
    expect(images.save).toHaveBeenCalledExactlyOnceWith({ data: png, mediaType: 'image/png', name: 'codex-image' })
  }))

  it('does not follow a directory link even when the link would lead to another file within scope', () => fixture(async root => {
    const target = join(root, 'target'), link = join(root, 'link'), images = store()
    await fs.mkdir(target)
    await fs.writeFile(join(target, 'image.png'), png)
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(importNativeImage({ ...view, path: join(link, 'image.png') }, images, { viewRoot: root })).rejects.toThrow(/链接|跳转/)
    expect(fs.open).not.toHaveBeenCalled()
    expect(images.save).not.toHaveBeenCalled()
  }))

  it('rejects relative or visibly redirected paths without touching the filesystem', async () => {
    const root = resolve('sample'), images = store()
    const parentReference = `${join(root, 'sub')}/../image.png`
    await expect(importNativeImage({ ...view, path: parentReference }, images, { viewRoot: root })).rejects.toThrow()
    await expect(importNativeImage({ ...view, path: 'image.png' }, images, { viewRoot: root })).rejects.toThrow(/绝对/)
    expect(fs.lstat).not.toHaveBeenCalled()
    expect(fs.open).not.toHaveBeenCalled()
  })

  it('rejects corrupt or oversize inline fallback before saving any attachment', () => fixture(async generatedRoot => {
    const images = store(), savedPath = join(generatedRoot, 'missing.png')
    const invalid = [
      'not-valid-base64!',
      Buffer.concat([png, Buffer.alloc(1)]).toString('base64'),
      png.subarray(0, png.length - 12).toString('base64'),
      badChecksumPng.toString('base64'),
      `data:image/jpeg;base64,${encoded}`,
    ]
    for (const result of invalid) {
      await expect(importNativeImage({ ...generation, savedPath, result }, images, { generatedRoot })).rejects.toThrow(/base64|格式|图片|限制/)
    }
    expect(images.save).not.toHaveBeenCalled()
  }))

  it('falls back from a local PNG with a bad chunk checksum before asking the store to save', () => fixture(async generatedRoot => {
    const images = store(), savedPath = join(generatedRoot, 'corrupt.png')
    await fs.writeFile(savedPath, badChecksumPng)
    await expect(importNativeImage({ ...generation, savedPath, result }, images, { generatedRoot })).resolves.toEqual(ref)
    expect(images.save).toHaveBeenCalledExactlyOnceWith({ data: png, mediaType: 'image/png', name: 'codex-image' })
  }))

  it('falls back without opening an oversize file and without using a hard-linked file', () => fixture(async generatedRoot => {
    const images = store(), oversized = join(generatedRoot, 'large.png'), hardlink = join(generatedRoot, 'hard-link.png')
    const privateFile = join(generatedRoot, 'private.png')
    await fs.writeFile(oversized, Buffer.concat([png, Buffer.alloc(1)]))
    await fs.writeFile(privateFile, png)
    await fs.link(privateFile, hardlink)
    for (const savedPath of [oversized, hardlink]) {
      await expect(importNativeImage({ ...generation, savedPath, result }, images, { generatedRoot })).resolves.toEqual(ref)
    }
    expect(fs.open).not.toHaveBeenCalled()
    expect(images.save).toHaveBeenCalledTimes(2)
    expect(images.save).toHaveBeenLastCalledWith({ data: png, mediaType: 'image/png', name: 'codex-image' })
  }))

  it('does not read a different file when the opened handle no longer matches the checked path', () => fixture(async generatedRoot => {
    const images = store(), savedPath = join(generatedRoot, 'image.png'), other = join(generatedRoot, 'other.png')
    await fs.writeFile(savedPath, png)
    await fs.writeFile(other, png)
    const real = await vi.importActual<typeof fs>('node:fs/promises')
    const handle = await real.open(other, 'r')
    const read = vi.spyOn(handle, 'read'), close = vi.spyOn(handle, 'close')
    vi.mocked(fs.open).mockResolvedValueOnce(handle)
    try {
      await expect(importNativeImage({ ...generation, savedPath, result }, images, { generatedRoot })).resolves.toEqual(ref)
      expect(read).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledOnce()
      expect(images.save).toHaveBeenCalledExactlyOnceWith({ data: png, mediaType: 'image/png', name: 'codex-image' })
    } finally {
      if (!close.mock.calls.length) await handle.close()
    }
  }))

  it('retries the same item’s inline image only after the store rejects local image admission', () => fixture(async generatedRoot => {
    const savedPath = join(generatedRoot, 'image.png')
    await fs.writeFile(savedPath, png)
    const rejected = store(), uncertain = store()
    rejected.save.mockRejectedValueOnce(Object.assign(new Error('validation failed'), { code: 'INVALID_IMAGE' }))
    await expect(importNativeImage({ ...generation, savedPath, result }, rejected, { generatedRoot })).resolves.toEqual(ref)
    expect(rejected.save.mock.calls.map(([value]) => value.name)).toEqual(['image.png', 'codex-image'])
    const fault = Object.assign(new Error('storage failed'), { code: 'ATTACHMENT_WRITE_FAILED' })
    uncertain.save.mockRejectedValueOnce(fault)
    await expect(importNativeImage({ ...generation, savedPath, result }, uncertain, { generatedRoot })).rejects.toBe(fault)
    expect(uncertain.save).toHaveBeenCalledOnce()
  }))

  it('identifies an opaque fileId as unavailable rather than trying it as a path or URL', async () => {
    const images = store()
    await expect(importNativeImage({ ...generation, fileId: 'opaque-test-id' }, images)).rejects.toThrow(/fileId.*没有可用.*下载/)
    expect(fs.lstat).not.toHaveBeenCalled()
    expect(fs.open).not.toHaveBeenCalled()
    expect(images.save).not.toHaveBeenCalled()
  })
})
