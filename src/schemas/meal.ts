/**
 * [INPUT]: 使用 Zod、媒体元数据、共享摆盘和食记营养契约。
 * [OUTPUT]: 校验归属日期、时区、食谱冻结输入、摆盘、洞洞墙位置、角度与层级和图片绑定。
 * [POS]: 食记推送接收客户端可编辑字段。食记响应附带服务端营养与编辑记录。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { MEAL_RECOGNITION_STATUSES, mealSyncedEditSchema, mealSyncedNutritionAnalysisSchema } from './meal-nutrition.js'
import { mediaImageMetadataSchema } from './media.js'
import { normalizedRectSchema, platingStateSchema, validatePlatingImageBindings } from './plating.js'

export {
  type ForegroundCoordinates,
  type NormalizedRect,
  normalizedRectSchema,
  type PlatePlacement,
  type PlatingRecognition,
  type PlatingState as MealPlatingState,
  type Point2D,
  platingStateSchema as mealPlatingStateSchema,
} from './plating.js'

export const MEAL_SOURCE_KINDS = ['image', 'recipe'] as const
export const MEAL_RECOGNITION_INPUT_ROLES = ['original', 'foreground'] as const
export const MEAL_IMAGE_ROLES = ['display', 'original', 'foreground', 'plating_foreground', 'edible', 'crop'] as const
export const DEFAULT_MEAL_TIMEZONE = 'Asia/Shanghai'

const dateTime = z.iso.datetime({ offset: true })
const localDateFormat = /^\d{4}-\d{2}-\d{2}$/

export const mealLocalDateSchema = z
  .string()
  .regex(localDateFormat)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`)
    return !value.startsWith('0000') && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  }, 'mealLocalDate 必须是有效的公历日期')

export const mealTimezoneSchema = z
  .string()
  .min(1)
  .refine((timeZone) => {
    // Intl 也接受固定偏移量。食记保留含夏令时规则的时区标识。
    if (/^[+-]/.test(timeZone)) return false
    try {
      new Intl.DateTimeFormat(undefined, { timeZone })
      return true
    } catch {
      return false
    }
  }, 'mealTimezone 必须是有效的 IANA 时区')

export function formatLocalDateInTimezone(date: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const parts = formatter.formatToParts(date)
  const year = parts.find(({ type }) => type === 'year')!.value.padStart(4, '0')
  const month = parts.find(({ type }) => type === 'month')!.value
  const day = parts.find(({ type }) => type === 'day')!.value
  return `${year}-${month}-${day}`
}

const maximumInitialInputBytes = 64 * 1024
const optionalText = z.string().nullish()
const recipeMealAmountSchema = z.strictObject({
  id: z.uuid().nullish(),
  value: z.number().finite().min(0).nullish(),
  unit: optionalText,
  modifier: optionalText,
  sourceStepCode: optionalText,
  sourceAnchor: optionalText,
  stepID: z.uuid().nullish(),
})
const recipeMealIngredientSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1),
  category: optionalText,
  isEstimated: z.boolean().nullish(),
  amounts: z.array(recipeMealAmountSchema),
})
const recipeMealStepSchema = z.strictObject({
  id: z.uuid(),
  phase: z.string().trim().min(1),
  sortOrder: z.int().nonnegative(),
  sourceStepCode: optionalText,
  details: z.string(),
})
const recipeMealFoodSchema = z.strictObject({
  name: optionalText,
  category: optionalText,
  sourceKind: z.literal('recipe'),
  cookingMethods: z.array(z.string()).nullish(),
  ingredients: z.array(recipeMealIngredientSchema),
  steps: z.array(recipeMealStepSchema),
})

export const mealInitialInputSchema = z
  .strictObject({
    foods: z.tuple([recipeMealFoodSchema]),
  })
  .superRefine((input, ctx) => {
    const ingredients = input.foods[0].ingredients
    const ingredientIds = new Set<string>()
    const amountIds = new Set<string>()
    for (const [ingredientIndex, ingredient] of ingredients.entries()) {
      const id = ingredient.id.toLowerCase()
      if (ingredientIds.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['foods', 0, 'ingredients', ingredientIndex, 'id'],
          message: '食材 ID 重复',
        })
      }
      ingredientIds.add(id)
      for (const [amountIndex, amount] of ingredient.amounts.entries()) {
        const amountId = amount.id?.toLowerCase()
        if (!amountId) continue
        if (amountIds.has(amountId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['foods', 0, 'ingredients', ingredientIndex, 'amounts', amountIndex, 'id'],
            message: '食材用量 ID 重复',
          })
        }
        amountIds.add(amountId)
      }
    }
    if (Buffer.byteLength(JSON.stringify(input), 'utf8') > maximumInitialInputBytes) {
      ctx.addIssue({ code: 'custom', message: '食谱冻结输入不能超过 64 KiB' })
    }
  })

export type MealInitialInput = z.infer<typeof mealInitialInputSchema>

export type MealSourceKind = (typeof MEAL_SOURCE_KINDS)[number]
export type MealRecognitionInputRole = (typeof MEAL_RECOGNITION_INPUT_ROLES)[number]
export type MealImageRole = (typeof MEAL_IMAGE_ROLES)[number]
export const mealImageBindingSchema = z.strictObject({
  role: z.enum(MEAL_IMAGE_ROLES),
  assetId: z.uuid('assetId 必须是有效的 UUID'),
})
export const mealSyncedImageSchema = mealImageBindingSchema.extend(mediaImageMetadataSchema.shape)

export const mealWallPlacementSchema = z.strictObject({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(20),
  angle: z.number().finite().min(-180).max(180),
  zIndex: z.int().nonnegative().optional(),
})
export type MealWallPlacement = z.infer<typeof mealWallPlacementSchema>

const mealSyncFields = {
  mealDate: dateTime,
  sourceKind: z.enum(MEAL_SOURCE_KINDS),
  recognitionInputRole: z.enum(MEAL_RECOGNITION_INPUT_ROLES).nullable(),
  plating: platingStateSchema.nullable(),
  pendingStickerBounds: normalizedRectSchema.nullable(),
  wallPlacement: mealWallPlacementSchema.nullable(),
}

export const mealSyncServerDataSchema = z.strictObject({
  ...mealSyncFields,
  mealLocalDate: mealLocalDateSchema,
  mealTimezone: mealTimezoneSchema,
  photoTakenAt: dateTime.nullable(),
  title: z.string().nullable(),
  images: z.array(mealSyncedImageSchema),
  edible: z.boolean().nullable(),
  imageRecognitionStatus: z.enum(MEAL_RECOGNITION_STATUSES).nullable(),
  currentSnapshotId: z.uuid().nullable(),
  nutritionAnalyses: z.array(mealSyncedNutritionAnalysisSchema),
  edits: z.array(mealSyncedEditSchema),
})

export const mealSyncPayloadSchema = z
  .strictObject({
    ...mealSyncFields,
    mealLocalDate: mealLocalDateSchema.optional(),
    mealTimezone: mealTimezoneSchema.optional(),
    photoTakenAt: dateTime.nullable().optional(),
    initialInput: mealInitialInputSchema.nullable().optional(),
    title: z.string().max(200).nullable().optional(),
    images: z.array(mealImageBindingSchema).max(MEAL_IMAGE_ROLES.length),
  })
  .partial({ recognitionInputRole: true, plating: true, pendingStickerBounds: true, wallPlacement: true })
  .superRefine(({ images, plating, sourceKind, initialInput }, ctx) => {
    if (initialInput && sourceKind !== 'recipe') {
      ctx.addIssue({ code: 'custom', path: ['initialInput'], message: '仅食谱来源的食记可以提交冻结输入' })
    }
    validatePlatingImageBindings(images, plating, ctx, '食记图片')
  })

export type MealSyncPayload = z.infer<typeof mealSyncPayloadSchema>
export type MealSyncedImage = z.infer<typeof mealSyncedImageSchema>
