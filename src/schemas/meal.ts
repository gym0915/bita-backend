/**
 * [INPUT]: 使用 Zod 表达食记字段和摆盘恢复结构。
 * [OUTPUT]: 校验食记、摆盘前景绑定及同步图片元数据。
 * [POS]: 供食记 JSONB 与同步校验共用。保留归一化坐标和前景像素坐标。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { mediaMimeTypeSchema, mediaSha256Schema } from './media.js'

export const MEAL_SOURCE_KINDS = ['image', 'recipe'] as const
export const MEAL_RECOGNITION_INPUT_ROLES = ['original', 'foreground'] as const
export const MEAL_IMAGE_ROLES = [
  'display', 'original', 'foreground', 'plating_foreground', 'edible', 'crop',
] as const

const point2DSchema = z.object({ x: z.number(), y: z.number() })
const normalizedCoordinate = z.number().min(0).max(1)
const normalizedPointSchema = z.object({ x: normalizedCoordinate, y: normalizedCoordinate })
const platePlacementSchema = z.object({
  foodScale: z.number().min(0.5).max(2),
  offsetX: z.number(),
  offsetY: z.number(),
  plateAngle: z.number(),
})
const foregroundCoordinatesSchema = z.object({
  imageWidth: z.number().int().positive(),
  imageHeight: z.number().int().positive(),
  subjectPoints: z.array(point2DSchema),
})
const platingRecognitionSchema = z.object({
  name: z.string().nullable(),
  edible: z.boolean(),
  language: z.string().nullable(),
  isPlatable: z.boolean(),
  subjectPoints: z.array(normalizedPointSchema),
  negativePoints: z.array(normalizedPointSchema),
  foregroundCoordinates: foregroundCoordinatesSchema.nullable(),
})

export const mealPlatingStateSchema = z.object({
  disabled: z.boolean(),
  vesselId: z.string().nullable(),
  placement: platePlacementSchema.nullable(),
  foregroundRole: z.enum(['foreground', 'plating_foreground']).nullable(),
  foregroundAssetId: z.uuid().nullable(),
  recognition: platingRecognitionSchema.nullable(),
})

export const normalizedRectSchema = z.object({
  x: normalizedCoordinate,
  y: normalizedCoordinate,
  width: normalizedCoordinate,
  height: normalizedCoordinate,
})

export type MealSourceKind = typeof MEAL_SOURCE_KINDS[number]
export type MealRecognitionInputRole = typeof MEAL_RECOGNITION_INPUT_ROLES[number]
export type Point2D = z.infer<typeof point2DSchema>
export type PlatePlacement = z.infer<typeof platePlacementSchema>
export type ForegroundCoordinates = z.infer<typeof foregroundCoordinatesSchema>
export type PlatingRecognition = z.infer<typeof platingRecognitionSchema>
export type MealPlatingState = z.infer<typeof mealPlatingStateSchema>
export type NormalizedRect = z.infer<typeof normalizedRectSchema>

export type MealImageRole = typeof MEAL_IMAGE_ROLES[number]
export const mealImageBindingSchema = z.strictObject({
  role: z.enum(MEAL_IMAGE_ROLES),
  assetId: z.uuid('assetId 必须是有效的 UUID'),
})
export const mealSyncedImageSchema = mealImageBindingSchema.extend({
  sha256: mediaSha256Schema,
  mimeType: mediaMimeTypeSchema,
  byteSize: z.int().positive(),
  width: z.int().positive(),
  height: z.int().positive(),
})

export const mealSyncServerDataSchema = z.strictObject({
  mealDate: z.iso.datetime({ offset: true }),
  sourceKind: z.enum(MEAL_SOURCE_KINDS),
  title: z.string().nullable(),
  recognitionInputRole: z.enum(MEAL_RECOGNITION_INPUT_ROLES).nullable(),
  images: z.array(mealSyncedImageSchema),
  plating: mealPlatingStateSchema.nullable(),
  pendingStickerBounds: normalizedRectSchema.nullable(),
})

export const mealSyncPayloadSchema = mealSyncServerDataSchema.extend({
  title: z.string().max(200).nullable(),
  images: z.array(mealImageBindingSchema).max(MEAL_IMAGE_ROLES.length),
}).partial({ title: true, recognitionInputRole: true, plating: true, pendingStickerBounds: true })
  .superRefine(({ images, plating }, ctx) => {
    const byRole = new Map(images.map(({ role, assetId }) => [role, assetId.toLowerCase()]))
    if (byRole.size !== images.length) {
      ctx.addIssue({ code: 'custom', path: ['images'], message: '图片角色重复' })
    }
    if (!plating) return
    const id = plating.foregroundAssetId?.toLowerCase()
    const role = plating.foregroundRole
    if (id && ![...byRole.values()].includes(id)) {
      ctx.addIssue({ code: 'custom', path: ['plating', 'foregroundAssetId'], message: '前景资产必须绑定到食记图片' })
    }
    if (role && (!byRole.has(role) || (id && byRole.get(role) !== id))) {
      ctx.addIssue({ code: 'custom', path: ['plating', 'foregroundRole'], message: '前景角色与图片绑定不一致' })
    }
  })

export type MealSyncPayload = z.infer<typeof mealSyncPayloadSchema>
export type MealSyncedImage = z.infer<typeof mealSyncedImageSchema>
