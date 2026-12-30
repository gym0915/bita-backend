/**
 * [INPUT]: 使用 Zod 与媒体共享 SHA-256 及 MIME 扩展名映射。
 * [OUTPUT]: 提供摆盘素材类型、状态、上传签名、CRUD、查询与 C 端目录同步响应契约。
 * [POS]: 摆盘素材后台管理、C 端目录只读接口、数据库表与对象存储共用的契约定义。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { mediaSha256Schema } from './media.js'

export const PLATING_ASSET_KINDS = ['plain_plate', 'texture', 'complete_plate'] as const
export type PlatingAssetKind = (typeof PLATING_ASSET_KINDS)[number]

export const PLATING_ASSET_STATUSES = ['published', 'retired'] as const
export type PlatingAssetStatus = (typeof PLATING_ASSET_STATUSES)[number]

export const PLATING_ASSET_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type PlatingAssetMimeType = (typeof PLATING_ASSET_MIME_TYPES)[number]

export const PLATING_ASSET_KIND_PREFIX: Record<PlatingAssetKind, string> = {
  complete_plate: 'vessel_cloud',
  plain_plate: 'plain_plate_cloud',
  texture: 'texture_cloud',
}

export const platingAssetKindSchema = z.enum(PLATING_ASSET_KINDS)
export const platingAssetStatusSchema = z.enum(PLATING_ASSET_STATUSES)
export const platingAssetMimeTypeSchema = z.enum(PLATING_ASSET_MIME_TYPES)
export const platingAssetIdParamSchema = z.uuid()

export const platingAssetCodeSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/)

const httpUrlSchema = z.url({ protocol: /^https?$/ })
const objectKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) => !value.startsWith('/') && !value.includes('..'))
const dimensionSchema = z.number().int().min(1).max(16384)
const sortOrderSchema = z.number().int().min(-100000).max(100000)
const metaRecordSchema = z.record(z.string(), z.unknown())

export function createPlatingAssetUploadUrlSchema(maxBytes: number) {
  const byteSizeSchema = z.number().int().min(1).max(maxBytes)
  return z
    .object({
      kind: platingAssetKindSchema,
      sha256: mediaSha256Schema,
      mimeType: platingAssetMimeTypeSchema,
      byteSize: byteSizeSchema,
      thumbSha256: mediaSha256Schema.optional(),
      thumbMimeType: platingAssetMimeTypeSchema.optional(),
      thumbByteSize: byteSizeSchema.optional(),
    })
    .refine(
      (data) => {
        const thumbFields = [data.thumbSha256, data.thumbMimeType, data.thumbByteSize]
        const definedCount = thumbFields.filter((field) => field !== undefined).length
        return definedCount === 0 || definedCount === 3
      },
      { message: '缩略图校验字段必须同时提供或全部省略' },
    )
}

export function createPlatingAssetCreateSchema(maxBytes: number) {
  return z.object({
    code: z.preprocess((value) => (value === '' ? undefined : value), platingAssetCodeSchema.optional()),
    kind: platingAssetKindSchema,
    name: z.string().trim().min(1).max(100),
    nameEn: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      z.string().trim().max(120).nullable().optional(),
    ),
    sortOrder: sortOrderSchema.default(0),
    objectKey: objectKeySchema,
    imageUrl: httpUrlSchema.optional(),
    thumbObjectKey: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      objectKeySchema.nullable().optional(),
    ),
    thumbUrl: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      httpUrlSchema.nullable().optional(),
    ),
    sha256: mediaSha256Schema,
    mimeType: platingAssetMimeTypeSchema,
    byteSize: z.number().int().min(1).max(maxBytes),
    width: dimensionSchema,
    height: dimensionSchema,
    meta: metaRecordSchema.optional(),
  })
}

export const platingAssetUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    nameEn: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      z.string().trim().max(120).nullable().optional(),
    ),
    sortOrder: sortOrderSchema.optional(),
    status: platingAssetStatusSchema.optional(),
    meta: metaRecordSchema.optional(),
  })
  .refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: '至少需要提供一个可更新字段',
  })

export const platingAssetListQuerySchema = z.object({
  kind: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    platingAssetKindSchema.optional(),
  ),
  status: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    platingAssetStatusSchema.optional(),
  ),
})

export type PlatingAssetUploadUrlRequest = z.infer<ReturnType<typeof createPlatingAssetUploadUrlSchema>>
export type PlatingAssetCreateRequest = z.infer<ReturnType<typeof createPlatingAssetCreateSchema>>
export type PlatingAssetUpdateRequest = z.infer<typeof platingAssetUpdateSchema>
export type PlatingAssetListQuery = z.infer<typeof platingAssetListQuerySchema>

export type PlatingAssetDto = {
  id: string
  code: string
  kind: PlatingAssetKind
  name: string
  nameEn: string | null
  status: PlatingAssetStatus
  sortOrder: number
  objectKey: string
  imageUrl: string
  thumbObjectKey: string | null
  thumbUrl: string | null
  sha256: string
  mimeType: PlatingAssetMimeType
  byteSize: number
  width: number
  height: number
  meta: Record<string, unknown>
  createdBy: string | null
  retiredAt: string | null
  createdAt: string
  updatedAt: string
}

export type CatalogPlatingAssetItem = {
  id: string
  name: string
  nameEn: string | null
  imageUrl: string
  thumbUrl: string | null
  width: number
  height: number
  hasAlpha: boolean
  sha256: string
  sortOrder: number
  [key: string]: unknown
}

export type PlatingAssetsCatalogResponseDto = {
  schemaVersion: 2
  catalogVersion: string
  plainPlates: CatalogPlatingAssetItem[]
  textures: CatalogPlatingAssetItem[]
  completePlates: CatalogPlatingAssetItem[]
  retiredUrls: string[]
}
