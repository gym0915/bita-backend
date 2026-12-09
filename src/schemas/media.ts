/**
 * [INPUT]: 使用 Zod 校验媒体元数据。
 * [OUTPUT]: 提供媒体枚举、MIME 扩展名映射和 SHA-256 校验。
 * [POS]: 数据库和对象存储共用媒体契约。用途与引用角色共用枚举。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const MEDIA_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/heic'] as const
export const MEDIA_PURPOSES = [
  'display', 'original', 'foreground', 'plating_foreground', 'edible', 'crop', 'vision_sticker',
] as const
export const MEDIA_ASSET_STATUSES = ['pending', 'ready', 'deleted'] as const
export const MEDIA_ENTITY_TYPES = ['meal', 'recipe'] as const

export const mediaSha256Schema = z.string().regex(/^[0-9a-f]{64}$/)
export const mediaMimeTypeSchema = z.enum(MEDIA_MIME_TYPES)
export const mediaPurposeSchema = z.enum(MEDIA_PURPOSES)
export const mediaEntityTypeSchema = z.enum(MEDIA_ENTITY_TYPES)

export type MediaMimeType = z.infer<typeof mediaMimeTypeSchema>
export type MediaPurpose = z.infer<typeof mediaPurposeSchema>
export type MediaEntityType = z.infer<typeof mediaEntityTypeSchema>
export type MediaAssetStatus = typeof MEDIA_ASSET_STATUSES[number]

export const MEDIA_MIME_TO_EXTENSION: Record<MediaMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/heic': 'heic',
}
