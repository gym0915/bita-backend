/**
 * [INPUT]: 接收视觉 Worker 的图片字节与长边上限，使用 sharp 解码。
 * [OUTPUT]: resizePlatingImage 返回原格式缩略图，小图或解码失败时返回原字节。
 * [POS]: 仅为摆盘定位构造内存中的模型输入。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import sharp from 'sharp'

export async function resizePlatingImage(bytes: Uint8Array, maxEdge: number): Promise<Uint8Array> {
  try {
    const image = sharp(bytes)
    const { width, height } = await image.metadata()
    if (Math.max(width, height) <= maxEdge) return bytes
    return await image
      .autoOrient()
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .toBuffer()
  } catch {
    return bytes
  }
}
