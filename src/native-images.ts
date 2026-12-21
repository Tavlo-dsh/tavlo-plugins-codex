/** Import native image bytes into DSH, so process-local paths never become durable previews. */
import { constants as bufferLimits } from 'node:buffer'
import { constants, type BigIntStats } from 'node:fs'
import * as fs from 'node:fs/promises'
import { basename, isAbsolute, join, normalize, parse, relative, sep } from 'node:path'
import { crc32 } from 'node:zlib'
import type { ImageAttachmentRef, ImageMediaType, SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { NativeItem } from './protocol.ts'
import { text } from './protocol.ts'

export interface NativeImageStore {
  readonly maxBytes: number
  save(input: SaveImageAttachment): Promise<ImageAttachmentRef>
}

/** Trusted caller grants, independent of the paths supplied by a native item. */
export interface NativeImagePathScope {
  /** Local session workspace approved for imageView. */
  readonly viewRoot?: string
  /** Authoritative generated-image directory for the item's owning thread. */
  readonly generatedRoot?: string
}

/** Only fixed, path-free messages from this class are safe to show on a tool card. */
export class NativeImagePreviewError extends Error {}

const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function pngEnvelope(bytes: Buffer): boolean {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR'
    || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false
  let imageData = false
  // Verify every chunk, including IHDR and IEND, without inflating image data.
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset), end = offset + size + 12
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false
    const kind = bytes.toString('latin1', offset + 4, offset + 8)
    if (kind === 'IHDR' && offset !== 8) return false
    if (kind === 'IDAT' && size) imageData = true
    if (kind === 'IEND') return imageData && size === 0 && end === bytes.length
    offset = end
  }
  return false
}

// Cheap envelope checks reject magic-only or truncated inputs. The real
// attachment store retains its image, dimension and pixel admission checks.
function mediaType(bytes: Buffer): ImageMediaType | undefined {
  if (bytes.subarray(0, 8).equals(pngMagic) && pngEnvelope(bytes)) return 'image/png'
  if (bytes.length >= 8 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return 'image/jpeg'
  if (bytes.length >= 20 && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))
    && bytes.readUInt16LE(6) && bytes.readUInt16LE(8) && bytes.at(-1) === 0x3b) return 'image/gif'
  if (bytes.length >= 21 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
    && bytes.readUInt32LE(4) === bytes.length - 8 && /^(VP8 |VP8L|VP8X)$/.test(bytes.toString('latin1', 12, 16))
    && bytes.readUInt32LE(16) > 0 && bytes.readUInt32LE(16) <= bytes.length - 20) return 'image/webp'
  return undefined
}

const windows = process.platform === 'win32'
function localPath(value: string): string {
  if (!isAbsolute(value) || (windows && !/^[a-z]:[\\/]/i.test(value))) {
    throw new NativeImagePreviewError('Codex 图片路径不是本机绝对路径。')
  }
  const parts = windows ? value.slice(3).split(/[\\/]/) : value.split('/')
  if (value.includes('\0') || parts.some(part => part === '.' || part === '..' || (windows && (
    /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) || /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)(?:[. ]|$)/i.test(part)
  )))) throw new NativeImagePreviewError('Codex 图片路径包含不允许的路径跳转或设备名称。')
  const normalized = normalize(value)
  return windows ? normalized[0]!.toUpperCase() + normalized.slice(1) : normalized
}

const changed = () => new NativeImagePreviewError('原生图片路径或内容在读取过程中发生变化。')
const redirected = () => new NativeImagePreviewError('图片路径包含链接或跳转，未读取本地图片。')

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

function sameContents(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && b.isFile() && b.nlink === 1n && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

async function pathIdentity(path: string): Promise<BigIntStats[]> {
  const root = parse(path).root, parts = path.slice(root.length).split(sep)
  const chain: BigIntStats[] = []
  for (let current = root, i = 0; ; i++) {
    const info = await fs.lstat(current, { bigint: true }), leaf = i === parts.length
    if (info.isSymbolicLink()) throw redirected()
    if (info.ino === 0n || (leaf ? !info.isFile() : !info.isDirectory())) {
      throw new NativeImagePreviewError('图片路径无法核实为普通本地文件。')
    }
    chain.push(info)
    if (leaf) break
    current = join(current, parts[i]!)
  }
  // Reject aliases/reparse points that the platform did not report as symlinks.
  if (localPath(await fs.realpath(path)) !== path) throw redirected()
  return chain
}

async function readAuthorized(path: string, grant: string | undefined, maxBytes: number): Promise<SaveImageAttachment> {
  const candidate = localPath(path)
  if (!grant) throw new NativeImagePreviewError('未获得本地图片路径读取授权。')
  const root = localPath(grant), within = relative(root, candidate)
  if (root === parse(root).root || !within || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new NativeImagePreviewError('本地图片路径不在授权目录内。')
  }
  // Use the trusted prefix, not the item's spelling of it (Windows volumes
  // can contain case-sensitive directories). Never open an unchecked route.
  const local = join(root, within), before = await pathIdentity(local), expected = before.at(-1)!
  if (expected.nlink !== 1n) throw redirected()
  if (expected.size < 1n || expected.size > BigInt(maxBytes)) throw new NativeImagePreviewError('原生图片为空或超过附件限制。')
  const length = Number(expected.size)
  // Windows does not provide Node's O_NOFOLLOW. In all cases, compare the
  // opened handle with the checked file and recheck ancestors before reading.
  const file = await fs.open(local, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const check = async (): Promise<void> => {
      const now = await pathIdentity(local)
      if (!now.every((value, i) => sameFile(before[i]!, value)) || !sameContents(expected, now.at(-1)!)
        || !sameContents(expected, await file.stat({ bigint: true }))) throw changed()
    }
    await check()
    const bytes = Buffer.alloc(length + 1)
    let offset = 0
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!read.bytesRead) break
      offset += read.bytesRead
    }
    if (offset !== length) throw changed()
    await check()
    return imageInput(bytes.subarray(0, offset), basename(local))
  } finally { await file.close() }
}

function imageInput(bytes: Buffer, name: string, declared?: string): SaveImageAttachment {
  const type = mediaType(bytes)
  if (!type || (declared && declared !== type)) throw new NativeImagePreviewError('原生图片格式无效或与声明不符。')
  return { data: bytes, mediaType: type, name }
}

function inlineImage(result: string, maxBytes: number): SaveImageAttachment {
  const prefix = /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(result)
  const data = prefix ? result.slice(prefix[0].length) : result
  if (!data || data.length % 4 !== 0 || data.length > Math.ceil(maxBytes / 3) * 4) {
    throw new NativeImagePreviewError('图片 base64 或大小无效。')
  }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > maxBytes || bytes.toString('base64') !== data) throw new NativeImagePreviewError('图片 base64 或大小无效。')
  return imageInput(bytes, 'codex-image', prefix?.[1])
}

function invalidLocalImage(error: unknown): boolean {
  // These host attachment errors are input validation failures, not storage
  // failures where trying a second save could hide an uncertain first write.
  return error instanceof Error && 'code' in error && [
    'INVALID_IMAGE', 'IMAGE_TYPE_MISMATCH', 'UNSUPPORTED_IMAGE_TYPE', 'IMAGE_TOO_LARGE',
    'IMAGE_TOO_MANY_PIXELS', 'IMAGE_DIMENSION_TOO_LARGE',
  ].includes(error.code as string)
}

export async function importNativeImage(item: NativeItem, store: NativeImageStore, scope?: NativeImagePathScope): Promise<ImageAttachmentRef> {
  const maxBytes = Math.min(store.maxBytes, bufferLimits.MAX_LENGTH - 1)
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new NativeImagePreviewError('附件图片大小限制无效。')
  const result = text(item.result)
  const path = item.type === 'imageGeneration' ? text(item.savedPath) : item.type === 'imageView' ? text(item.path) : ''
  if (path) {
    let local: SaveImageAttachment | undefined
    try {
      local = await readAuthorized(path, item.type === 'imageView' ? scope?.viewRoot : scope?.generatedRoot, maxBytes)
    } catch (error) {
      if (!result) throw error instanceof NativeImagePreviewError ? error : new NativeImagePreviewError('无法安全读取本地图片。')
    }
    if (local) {
      try { return await store.save(local) }
      catch (error) {
        if (!invalidLocalImage(error)) throw error
        if (!result) throw new NativeImagePreviewError('本地图片未通过附件库校验。')
      }
    }
  }
  if (result) return store.save(inlineImage(result, maxBytes))
  if (text(item.fileId)) throw new NativeImagePreviewError('Codex 仅返回 fileId，当前协议没有可用的图片下载通道。')
  throw new NativeImagePreviewError('Codex 未返回可预览的图片。')
}
