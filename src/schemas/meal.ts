/**
 * [INPUT]: 使用 Zod 表达食记字段和摆盘恢复结构。
 * [OUTPUT]: 提供食记枚举、摆盘和裁切框类型及校验。
 * [POS]: 供食记 JSONB 与同步校验共用。保留归一化坐标和前景像素坐标。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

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
