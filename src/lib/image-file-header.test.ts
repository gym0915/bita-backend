/**
 * [INPUT]: 使用合成的 HEIC 和 WebP 文件头。
 * [OUTPUT]: 验证品牌、容器长度、类型和截断边界。
 * [POS]: 媒体格式核验的纯单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchesImageFileHeader } from './image-file-header.js'

function ftyp(major: string, compatible: string, extended = false) {
  const headerSize = extended ? 16 : 8
  const bytes = Buffer.alloc(headerSize + 12)
  bytes.writeUInt32BE(extended ? 1 : bytes.length)
  bytes.write('ftyp', 4)
  if (extended) bytes.writeBigUInt64BE(BigInt(bytes.length), 8)
  bytes.write(major, headerSize)
  bytes.write(compatible, headerSize + 8)
  return bytes
}

test('HEIC 核验主品牌或兼容品牌，拒绝通用 HEIF、AVIF 和截断品牌', () => {
  for (const bytes of [ftyp('heic', 'mif1'), ftyp('mif1', 'heix'), ftyp('mif1', 'heic', true)]) {
    assert.equal(matchesImageFileHeader(bytes, 'image/heic'), true)
    assert.equal(matchesImageFileHeader(bytes.subarray(0, bytes.length - 1), 'image/heic'), false)
    assert.equal(matchesImageFileHeader(bytes, 'image/webp'), false)
  }
  for (const bytes of [ftyp('mif1', 'miaf'), ftyp('avif', 'mif1'), Buffer.alloc(7)]) {
    assert.equal(matchesImageFileHeader(bytes, 'image/heic'), false)
  }
  const badVersion = ftyp('mif1', 'miaf')
  badVersion.write('heic', 12)
  assert.equal(matchesImageFileHeader(badVersion, 'image/heic'), false)
})

test('WebP 核验 RIFF、WEBP、图片块及长度边界', () => {
  const bytes = Buffer.from('5249464612000000574542505650384c050000002f0000000000', 'hex')
  assert.equal(matchesImageFileHeader(bytes, 'image/webp'), true)
  assert.equal(matchesImageFileHeader(bytes.subarray(0, 19), 'image/webp'), false)
  assert.equal(matchesImageFileHeader(bytes.subarray(0, bytes.length - 1), 'image/webp'), false)
  for (const [offset, invalid] of [
    [8, 'WAVE'],
    [12, 'JUNK'],
    [16, 'FFFF'],
    [20, 'x'],
  ] as const) {
    const corrupt = Buffer.from(bytes)
    corrupt.write(invalid, offset)
    assert.equal(matchesImageFileHeader(corrupt, 'image/webp'), false)
  }
})
