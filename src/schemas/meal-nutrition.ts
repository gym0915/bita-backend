/**
 * [INPUT]: 使用 Zod 表达营养快照与对话修改契约。
 * [OUTPUT]: 按可利用碳水、蛋白质、脂肪与酒精换算能量，提供快照与编辑校验、允许部分营养缺失的合计和同步结构。
 * [POS]: 食记仓储与同步接口共用服务端营养和编辑结构。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const MEAL_RECOGNITION_STATUSES = ['pending', 'analyzing', 'succeeded', 'failed'] as const
export const MEAL_EDIT_STATUSES = ['running', 'succeeded', 'unchanged', 'failed'] as const
export const MEAL_EDIT_CHANGE_STATUSES = ['keep', 'modify', 'delete', 'add'] as const
export const MEAL_INGREDIENT_ROLES = ['main', 'supporting', 'seasoning'] as const

const nonNegativeFiniteNullable = z.number().finite().min(0).nullable()
const nullableText = z.string().nullable()
const nonEmptyText = z.string().trim().min(1)

const mealNutritionTotalsSchema = z.object({
  energyKcal: nonNegativeFiniteNullable,
  proteinG: nonNegativeFiniteNullable,
  fatG: nonNegativeFiniteNullable,
  carbsG: nonNegativeFiniteNullable,
  fiberG: nonNegativeFiniteNullable,
})

export const mealNutritionValuesSchema = mealNutritionTotalsSchema.extend({
  alcoholG: z.number().nonnegative().optional(),
  labelKcalPer100G: z.number().nonnegative().optional(),
})

export function intakeNutrition(
  input: {
    protein_g: number | null
    carbs_g: number | null
    fat_g: number | null
    fiber_g: number | null
    alcohol_g?: number | null
  },
  grams?: number | null,
  labelKcalPer100G?: number,
) {
  const { protein_g: proteinG, carbs_g: carbsG, fat_g: fatG, fiber_g: fiberG, alcohol_g: alcoholG } = input
  const energyKcal =
    labelKcalPer100G != null && grams != null
      ? (labelKcalPer100G * grams) / 100
      : proteinG == null || carbsG == null || fatG == null || alcoholG === null
        ? null
        : 4 * (proteinG + carbsG) + 9 * fatG + 7 * (alcoholG ?? 0)
  return mealNutritionValuesSchema.parse({
    proteinG,
    carbsG,
    fatG,
    fiberG,
    energyKcal: energyKcal == null ? null : Math.round(energyKcal * 100) / 100,
    ...(alcoholG != null && alcoholG > 0 ? { alcoholG } : {}),
    ...(labelKcalPer100G != null ? { labelKcalPer100G } : {}),
  })
}

const mealNutritionItemSchema = z.object({
  id: z.uuid(),
  name: nonEmptyText,
  emoji: nullableText,
  estimatedEatenGrams: nonNegativeFiniteNullable,
  eaten: z.boolean(),
  isDeleted: z.boolean(),
  nutrition: mealNutritionValuesSchema,
  assumption: nullableText,
})

function hasValidEatenGrams(item: z.infer<typeof mealNutritionItemSchema>) {
  return item.eaten || item.estimatedEatenGrams === 0
}

const uneatenGramsIssue = { path: ['estimatedEatenGrams'], message: '未食用时摄入克重必须为零' }

export const mealNutritionIngredientSchema = mealNutritionItemSchema
  .extend({
    category: nullableText,
    estimatedRetainedGrams: nonNegativeFiniteNullable,
    role: z.enum(MEAL_INGREDIENT_ROLES).default('main'),
  })
  .refine(hasValidEatenGrams, uneatenGramsIssue)

export const mealNutritionFoodSchema = mealNutritionItemSchema
  .extend({
    nutrition: mealNutritionValuesSchema,
    quantityText: nullableText,
    estimatedGrams: nonNegativeFiniteNullable,
    ingredients: z.array(mealNutritionIngredientSchema),
  })
  .refine(hasValidEatenGrams, uneatenGramsIssue)

export const mealNutritionSnapshotSchema = z
  .object({
    name: nonEmptyText,
    foods: z.array(mealNutritionFoodSchema),
    imageSummary: z.string().max(200).optional(),
    exclusionReason: z.enum(['supplement', 'medicine', 'non_food', 'uncertain']).optional(),
  })
  .superRefine(({ foods }, ctx) => {
    const ids = new Set<string>()
    function checkId(id: string, path: (string | number)[]) {
      const key = id.toLowerCase()
      if (ids.has(key)) ctx.addIssue({ code: 'custom', path, message: '食物与食材 ID 必须在快照内唯一' })
      ids.add(key)
    }

    foods.forEach((food, foodIndex) => {
      checkId(food.id, ['foods', foodIndex, 'id'])
      food.ingredients.forEach((ingredient, ingredientIndex) => {
        checkId(ingredient.id, ['foods', foodIndex, 'ingredients', ingredientIndex, 'id'])
      })
    })
  })

export const mealEditChangeSchema = z.object({
  foodId: z.uuid(),
  ingredientId: z.uuid().nullable(),
  before: nullableText,
  after: z.string(),
  displayText: nonEmptyText,
  status: z.enum(MEAL_EDIT_CHANGE_STATUSES),
})

export const mealEditFollowUpContextSchema = z.object({
  previousMessage: z.string(),
  question: z.string(),
})

export const mealEditResponsePayloadSchema = z.object({
  changes: z.array(mealEditChangeSchema),
  unresolved: z.array(z.string()),
})

export type MealEditFollowUpContext = z.infer<typeof mealEditFollowUpContextSchema>
export type MealEditResponsePayload = z.infer<typeof mealEditResponsePayloadSchema>
export type MealNutritionSnapshot = z.infer<typeof mealNutritionSnapshotSchema>
export type MealNutritionTotals = z.infer<typeof mealNutritionTotalsSchema>

export function computeMealNutritionTotals(snapshot: MealNutritionSnapshot): MealNutritionTotals {
  const included = snapshot.foods.filter((food) => !food.isDeleted && food.eaten)

  function total(key: keyof MealNutritionTotals) {
    if (!included.length) return 0
    let sum: number | null = null
    for (const { nutrition } of included) {
      const value = nutrition[key]
      if (value !== null) sum = (sum ?? 0) + value
    }
    if (sum === null) return null
    if (!Number.isFinite(sum)) throw new RangeError('营养合计超出有限数值范围')
    // 超出安全整数范围的数值已无法表示百分位。
    return sum > Number.MAX_SAFE_INTEGER / 100 ? sum : Math.round(sum * 100) / 100
  }

  return {
    energyKcal: total('energyKcal'),
    proteinG: total('proteinG'),
    fatG: total('fatG'),
    carbsG: total('carbsG'),
    fiberG: total('fiberG'),
  }
}

const dateTime = z.iso.datetime({ offset: true })

export const mealSyncedNutritionAnalysisSchema = z.strictObject({
  id: z.uuid(),
  version: z.int().positive(),
  previousSnapshotId: z.uuid().nullable(),
  formatVersion: z.int().positive(),
  snapshot: mealNutritionSnapshotSchema,
  totals: mealNutritionTotalsSchema,
  provider: nullableText,
  modelName: nullableText,
  promptVersion: nullableText,
  createdAt: dateTime,
})

export const mealSyncedEditSchema = z.strictObject({
  id: z.uuid(),
  instructionText: nonEmptyText,
  status: z.enum(['succeeded', 'unchanged']),
  baseSnapshotId: z.uuid(),
  resultSnapshotId: z.uuid().nullable(),
  response: mealEditResponsePayloadSchema.nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
})
