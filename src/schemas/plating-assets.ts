/**
 * [INPUT]: 使用 Zod 与媒体共享 SHA-256 校验契约。
 * [OUTPUT]: 提供摆盘素材槽位/类型/状态枚举、上传签名、素盘与器物创建与更新、后台搜索筛选及 C 端 vessels.json 兼容目录契约。
 * [POS]: 摆盘素材后台管理、C 端目录与代理只读接口、数据库表与对象存储共用的契约定义。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { mediaSha256Schema } from './media.js'

// =============================================================================
// 枚举与基础校验契约
// =============================================================================

export const PLATING_ASSET_KINDS = ['plain_plate', 'texture', 'complete_plate'] as const
export type PlatingAssetKind = (typeof PLATING_ASSET_KINDS)[number]

export const PLATING_ASSET_SLOTS = ['plain', 'texture', 'complete'] as const
export type PlatingAssetSlot = (typeof PLATING_ASSET_SLOTS)[number]

export const PLATING_ASSET_KIND_TO_SLOT: Record<PlatingAssetKind, PlatingAssetSlot> = {
  plain_plate: 'plain',
  texture: 'texture',
  complete_plate: 'complete',
}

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
export const platingAssetSlotSchema = z.enum(PLATING_ASSET_SLOTS)
export const platingAssetStatusSchema = z.enum(PLATING_ASSET_STATUSES)
export const platingAssetMimeTypeSchema = z.enum(PLATING_ASSET_MIME_TYPES)
export const platingAssetIdParamSchema = z.uuid()

export const platingAssetCodeSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/)

export const publicAssetUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      if (value.startsWith('/api/v1/catalog/assets/')) {
        return value.length > '/api/v1/catalog/assets/'.length && !value.includes('..') && !value.includes('\\')
      }
      const parsed = URL.parse(value)
      return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    },
    { message: '图片访问地址必须为 http(s) URL 或 /api/v1/catalog/assets/ 相对路径' },
  )

const objectKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) => !value.startsWith('/') && !value.includes('..') && !value.includes('\\'))

const dimensionSchema = z.number().int().min(1).max(16384)
const sortOrderSchema = z.number().int().min(-100000).max(100000)
const metaRecordSchema = z.record(z.string(), z.unknown())
const dateTimeSchema = z.iso.datetime({ offset: true })

export function resolvePlatingAssetSlot(input: { slot?: PlatingAssetSlot; kind?: PlatingAssetKind }): PlatingAssetSlot {
  if (input.slot) return input.slot
  if (input.kind) return PLATING_ASSET_KIND_TO_SLOT[input.kind]
  throw new Error('缺少摆盘素材槽位 slot 或类型 kind')
}

// =============================================================================
// 运营后台请求契约
// =============================================================================

export function createPlatingAssetUploadUrlSchema(maxBytes: number) {
  const byteSizeSchema = z.number().int().min(1).max(maxBytes)
  return z
    .object({
      slot: platingAssetSlotSchema.optional(),
      kind: platingAssetKindSchema.optional(),
      sha256: mediaSha256Schema,
      mimeType: platingAssetMimeTypeSchema,
      byteSize: byteSizeSchema,
      thumbSha256: mediaSha256Schema.optional(),
      thumbMimeType: platingAssetMimeTypeSchema.optional(),
      thumbByteSize: byteSizeSchema.optional(),
    })
    .refine((data) => data.slot !== undefined || data.kind !== undefined, {
      message: '必须提供 slot 或 kind',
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

function createPlatingSubImageSchema(maxBytes: number) {
  return z.object({
    objectKey: objectKeySchema,
    imageUrl: publicAssetUrlSchema.optional(),
    sha256: mediaSha256Schema,
    mimeType: platingAssetMimeTypeSchema.optional(),
    byteSize: z.number().int().min(1).max(maxBytes).optional(),
    width: dimensionSchema.optional(),
    height: dimensionSchema.optional(),
  })
}

function createPlatingCompleteImageSchema(maxBytes: number) {
  return z.object({
    objectKey: objectKeySchema,
    imageUrl: publicAssetUrlSchema.optional(),
    thumbObjectKey: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      objectKeySchema.nullable().optional(),
    ),
    thumbUrl: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      publicAssetUrlSchema.nullable().optional(),
    ),
    sha256: mediaSha256Schema,
    mimeType: platingAssetMimeTypeSchema,
    byteSize: z.number().int().min(1).max(maxBytes),
    width: dimensionSchema,
    height: dimensionSchema,
  })
}

export function createPlatingAssetCreateSchema(maxBytes: number) {
  const subImageSchema = createPlatingSubImageSchema(maxBytes)
  const completeImageSchema = createPlatingCompleteImageSchema(maxBytes)
  return z.object({
    code: z.preprocess((value) => (value === '' ? undefined : value), platingAssetCodeSchema.optional()),
    name: z.string().trim().min(1).max(100),
    nameEn: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      z.string().trim().max(120).nullable().optional(),
    ),
    sortOrder: sortOrderSchema.default(0),
    uploadedAt: z.preprocess((value) => (value === '' ? undefined : value), dateTimeSchema.optional()),
    plainPlateId: z.uuid(),
    textureImage: subImageSchema,
    completeImage: completeImageSchema,
    meta: metaRecordSchema.optional(),
  })
}

export function createPlatingAssetUpdateSchema(maxBytes: number) {
  const subImageSchema = createPlatingSubImageSchema(maxBytes)
  const completeImageSchema = createPlatingCompleteImageSchema(maxBytes)
  return z
    .object({
      name: z.string().trim().min(1).max(100).optional(),
      nameEn: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().trim().max(120).nullable().optional(),
      ),
      sortOrder: sortOrderSchema.optional(),
      status: platingAssetStatusSchema.optional(),
      meta: metaRecordSchema.optional(),
      plainPlateId: z.uuid().optional(),
      textureImage: subImageSchema.optional(),
      completeImage: completeImageSchema.optional(),
    })
    .refine((data) => Object.values(data).some((value) => value !== undefined), {
      message: '至少需要提供一个可更新字段',
    })
}

export const platingAssetListQuerySchema = z.object({
  kind: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    platingAssetKindSchema.optional(),
  ),
  status: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    platingAssetStatusSchema.optional(),
  ),
  q: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().max(100).optional(),
  ),
})

export type PlatingAssetUploadUrlRequest = z.infer<ReturnType<typeof createPlatingAssetUploadUrlSchema>>
export type PlatingAssetCreateRequest = z.infer<ReturnType<typeof createPlatingAssetCreateSchema>>
export type PlatingAssetUpdateRequest = z.infer<ReturnType<typeof createPlatingAssetUpdateSchema>>
export type PlatingAssetListQuery = z.infer<typeof platingAssetListQuerySchema>

// =============================================================================
// 响应 DTO 契约
// =============================================================================

export type PlatingAssetDto = {
  plainPlateId: string | null
  plainPlateName: string | null
  id: string
  code: string
  kind: PlatingAssetKind
  name: string
  nameEn: string | null
  status: PlatingAssetStatus
  sortOrder: number
  imageUrl: string
  thumbUrl: string | null
  plainImageUrl: string | null
  plainObjectKey: string | null
  plainSha256: string | null
  textureImageUrl: string | null
  textureObjectKey: string | null
  textureSha256: string | null
  objectKey: string
  thumbObjectKey: string | null
  sha256: string
  mimeType: PlatingAssetMimeType
  byteSize: number
  width: number
  height: number
  meta: Record<string, unknown>
  createdBy: string | null
  createdAt: string
  uploadedAt: string
  publishedAt: string | null
  updatedAt: string
  retiredAt: string | null
}

export type CatalogVesselItem = {
  id: string
  name: string
  nameEn: string | null
  imageUrl: string
  thumbUrl: string | null
  plainImageUrl: string | null
  textureImageUrl: string | null
  width: number
  height: number
  hasAlpha: boolean
  sha256: string
  plainSha256: string | null
  textureSha256: string | null
  sortOrder: number
  isPro: boolean
  vesselType?: string
  shape?: string
  innerShape?: string
  material?: string
  viewAngle?: string
  primaryColor?: string
  secondaryColors?: string[]
  innerColor?: string
  themePrimaryColor?: string
  style?: string
  pattern?: string
  visualComplexity?: string
  patternPlacement?: string
  [key: string]: unknown
}

export type PlatingAssetsCatalogResponseDto = {
  schemaVersion: 2
  catalogVersion: string
  vessels: CatalogVesselItem[]
  retiredUrls: Record<string, string>
}

const plateStatus = z.enum(['active', 'retired'])
const plateShape = z.enum(['circle', 'irregular_round', 'oval', 'square', 'rectangle'])
export const plainPlateQuery = platingAssetListQuerySchema.pick({ q: true }).extend({
  status: z.preprocess((value) => (value === '' ? undefined : value), plateStatus.optional()),
})
export function plainPlateSchemas(maxBytes: number) {
  const fields = z.object({
    name: z.string().trim().min(1).max(100),
    plainImage: createPlatingCompleteImageSchema(maxBytes).omit({ thumbUrl: true, thumbObjectKey: true }),
    vesselType: z.enum(['plate', 'bowl', 'dish', 'tray']),
    shape: plateShape,
    innerShape: plateShape.or(z.literal('none')).nullable().optional(),
    viewAngle: z.string().trim().min(1).max(64),
    sortOrder: sortOrderSchema.optional(),
  })
  return {
    create: fields.extend({ code: platingAssetCodeSchema.optional() }),
    update: fields
      .partial()
      .extend({ status: plateStatus.optional() })
      .refine((data) => Object.keys(data).length > 0),
  }
}
export type PlainPlateQuery = z.infer<typeof plainPlateQuery>
export type PlainPlateCreate = z.infer<ReturnType<typeof plainPlateSchemas>['create']>
export type PlainPlateUpdate = z.infer<ReturnType<typeof plainPlateSchemas>['update']>
