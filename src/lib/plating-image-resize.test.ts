/**
 * [INPUT]: 使用 sharp 合成内存图片，读取摆盘长边配置。
 * [OUTPUT]: 验证尺寸、体积、透明度、配置范围和原图回退。
 * [POS]: 覆盖摆盘定位的模型输入转换。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import { getPlatingImageMaxEdge } from '../config.js'
import { resizePlatingImage } from './plating-image-resize.js'

test('摆盘长边默认 512，支持 256 到 2048 的整数', () => {
  assert.equal(getPlatingImageMaxEdge({}), 512)
  for (const edge of [256, 2048]) assert.equal(getPlatingImageMaxEdge({ PLATING_IMAGE_MAX_EDGE: String(edge) }), edge)
  for (const value of ['255', '2049', '512.5', 'abc'])
    assert.throws(() => getPlatingImageMaxEdge({ PLATING_IMAGE_MAX_EDGE: value }))
})

test('大图等比缩放，JPEG 体积减少至少一半', async () => {
  const source = await sharp({
    create: {
      width: 2048,
      height: 1536,
      channels: 3,
      background: 'black',
      noise: { type: 'gaussian', mean: 128, sigma: 40 },
    },
  })
    .jpeg()
    .toBuffer()
  const result = await resizePlatingImage(source, 512)
  const { width, height, format } = await sharp(result).metadata()
  assert.deepEqual([width, height, format], [512, 384, 'jpeg'])
  assert.ok(result.length < source.length / 2)
})

for (const format of ['png', 'webp'] as const) {
  test(`${format} 竖图缩放保留半透明像素，小图不放大`, async () => {
    const source = await sharp({
      create: { width: 512, height: 1024, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
    })
      [format]()
      .toBuffer()
    const result = await resizePlatingImage(source, 256)
    const { width, height, hasAlpha, format: actual } = await sharp(result).metadata()
    assert.deepEqual([width, height, hasAlpha, actual], [128, 256, true, format])
    assert.equal((await sharp(result).raw().toBuffer())[3], 128)
    assert.equal(await resizePlatingImage(result, 512), result)
  })
}

test('截断的 PNG 文件头回退原字节', async () => {
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
  assert.equal(await resizePlatingImage(bytes, 512), bytes)
})
