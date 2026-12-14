/**
 * [INPUT]: 使用 Zod 校验媒体请求和元数据。
 * [OUTPUT]: 提供媒体请求规则、同步图片元数据、资产 DTO 和媒体枚举。
 * [POS]: HTTP、数据库和对象存储共用媒体契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const MEDIA_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/heic'] as const
export const MEDIA_PURPOSES = [
  'display',
  'original',
  'foreground',
  'plating_foreground',
  'edible',
  'crop',
  'vision_sticker',
] as const
export const MEDIA_ASSET_STATUSES = ['pending', 'ready', 'deleted'] as const
export const MEDIA_ENTITY_TYPES = ['meal', 'recipe'] as const

export const mediaSha256Schema = z.string().regex(/^[0-9a-f]{64}$/)
export const mediaMimeTypeSchema = z.enum(MEDIA_MIME_TYPES)
export const mediaImageMetadataSchema = z.object({
  sha256: mediaSha256Schema,
  mimeType: mediaMimeTypeSchema,
  byteSize: z.int().positive(),
  width: z.int().positive(),
  height: z.int().positive(),
})
export const mediaPurposeSchema = z.enum(MEDIA_PURPOSES)
export const mediaEntityTypeSchema = z.enum(MEDIA_ENTITY_TYPES)
export const mediaAssetIdParamSchema = z.uuid()
export const mediaDownloadUrlsRequestSchema = z.object({
  assetIds: z.array(mediaAssetIdParamSchema).min(1).max(50),
})

export function createMediaUploadRequestSchema(maxBytes: number) {
  const dimension = z.number().int().min(1).max(16384)
  return z.object({
    sha256: mediaSha256Schema,
    mimeType: mediaMimeTypeSchema,
    byteSize: z.number().int().min(1).max(maxBytes),
    width: dimension,
    height: dimension,
    purpose: mediaPurposeSchema,
  })
}

export type MediaMimeType = z.infer<typeof mediaMimeTypeSchema>
export type MediaPurpose = z.infer<typeof mediaPurposeSchema>
export type MediaEntityType = z.infer<typeof mediaEntityTypeSchema>
export type MediaAssetStatus = (typeof MEDIA_ASSET_STATUSES)[number]
export type MediaUploadRequest = z.infer<ReturnType<typeof createMediaUploadRequestSchema>>

export type MediaAssetDto = {
  id: string
  sha256: string
  mimeType: MediaMimeType
  byteSize: number
  width: number
  height: number
  purpose: MediaPurpose
  status: MediaAssetStatus
  verifiedAt: string | null
  createdAt: string
}

export const MEDIA_MIME_TO_EXTENSION: Record<MediaMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/heic': 'heic',
}
