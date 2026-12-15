/**
 * [INPUT]: 使用有界对象字节及声明的媒体 MIME。
 * [OUTPUT]: 校验 PNG、JPEG、WebP 和 HEIC 的文件头。
 * [POS]: 媒体确认和视觉 Worker 共用格式核验。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { MediaMimeType } from '../schemas/media.js'

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff])
const heicBrands = new Set(['heic', 'heix', 'heim', 'heis'])

function isHeic(bytes: Buffer) {
  if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') return false
  const size = bytes.readUInt32BE(0)
  const headerSize = size === 1 ? 16 : 8
  const boxSize = size === 1 ? Number(bytes.readBigUInt64BE(8)) : size
  if (boxSize < headerSize + 8 || boxSize > bytes.length || (boxSize - headerSize) % 4 !== 0) return false

  if (heicBrands.has(bytes.toString('latin1', headerSize, headerSize + 4))) return true
  // 主品牌之后的 4 字节是版本号。兼容品牌从版本号之后开始。
  for (let offset = headerSize + 8; offset < boxSize; offset += 4) {
    if (heicBrands.has(bytes.toString('latin1', offset, offset + 4))) return true
  }
  return false
}

function isWebp(bytes: Buffer) {
  if (bytes.length < 20 || bytes.toString('latin1', 0, 4) !== 'RIFF') return false
  if (bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('latin1', 8, 12) !== 'WEBP') return false

  const chunkSize = bytes.readUInt32LE(16)
  const chunkEnd = 20 + chunkSize + (chunkSize % 2)
  if (chunkEnd > bytes.length) return false
  switch (bytes.toString('latin1', 12, 16)) {
    case 'VP8 ':
      return chunkSize >= 10 && bytes.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))
    case 'VP8L':
      return chunkSize >= 5 && bytes[20] === 0x2f
    case 'VP8X':
      return chunkSize === 10 && bytes.length >= chunkEnd + 8
    default:
      return false
  }
}

export function matchesImageFileHeader(data: Uint8Array, mimeType: MediaMimeType): boolean {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  switch (mimeType) {
    case 'image/png':
      return bytes.subarray(0, pngSignature.length).equals(pngSignature)
    case 'image/jpeg':
      return bytes.subarray(0, jpegSignature.length).equals(jpegSignature)
    case 'image/heic':
      return isHeic(bytes)
    case 'image/webp':
      return isWebp(bytes)
  }
}
