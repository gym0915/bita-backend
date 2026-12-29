/**
 * [INPUT]: 依赖 Zod 校验快照和编辑意图，使用 AppError 报告无效目标。
 * [OUTPUT]: 提供每 100g 基准换算、食物与整餐重算、手动编辑和同步契约。
 * [POS]: 食记仓储与同步接口共用服务端营养和编辑结构。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { AppError } from '../lib/errors.js'

export const MEAL_NUTRITION_FORMAT_VERSION = 1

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

export const mealNutritionPer100gSchema = mealNutritionValuesSchema.omit({ energyKcal: true }).strict()
export const mealResidualNutritionSchema = z.strictObject({
  proteinG: z.number().nonnegative(),
  fatG: z.number().nonnegative(),
  carbsG: z.number().nonnegative(),
  fiberG: z.number().nonnegative(),
  alcoholG: z.number().nonnegative().optional(),
})

const mealNutritionItemSchema = z.object({
  id: z.uuid(),
  name: nonEmptyText,
  emoji: nullableText,
  estimatedEatenGrams: nonNegativeFiniteNullable,
  eaten: z.boolean(),
  isDeleted: z.boolean(),
  nutrition: mealNutritionValuesSchema,
  nutritionPer100g: mealNutritionPer100gSchema,
  assumption: nullableText,
})

export const mealNutritionIngredientSchema = mealNutritionItemSchema.extend({
  category: nullableText,
  estimatedRetainedGrams: nonNegativeFiniteNullable,
  role: z.enum(MEAL_INGREDIENT_ROLES).default('main'),
  isManualGrams: z.boolean().optional(),
})

export const mealNutritionFoodSchema = mealNutritionItemSchema.extend({
  residualNutrition: mealResidualNutritionSchema,
  quantityText: nullableText,
  estimatedGrams: nonNegativeFiniteNullable,
  ingredients: z.array(mealNutritionIngredientSchema),
})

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
  formatVersion: z.literal(MEAL_NUTRITION_FORMAT_VERSION),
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

export type MealNutritionFood = z.infer<typeof mealNutritionFoodSchema>
export type MealNutritionIngredient = z.infer<typeof mealNutritionIngredientSchema>
export type MealNutritionPer100g = z.infer<typeof mealNutritionPer100gSchema>
type Residual = z.infer<typeof mealResidualNutritionSchema>
type Nutrition = z.infer<typeof mealNutritionValuesSchema>
type Macro = keyof Residual

export function round2(value: number) {
  return Math.round(value * 100) / 100
}

export function sumKnown(values: (number | null)[]) {
  const known = values.filter((value) => value !== null)
  return known.length ? round2(known.reduce((sum, value) => sum + value, 0)) : null
}

function mapMacros(value: (key: Macro) => number | null, labelKcalPer100G?: number): MealNutritionPer100g {
  const alcoholG = value('alcoholG')
  return {
    proteinG: value('proteinG'),
    fatG: value('fatG'),
    carbsG: value('carbsG'),
    fiberG: value('fiberG'),
    ...(alcoholG != null && alcoholG > 0 ? { alcoholG } : {}),
    ...(labelKcalPer100G != null ? { labelKcalPer100G } : {}),
  }
}

export function fromRawPer100g(raw: Parameters<typeof intakeNutrition>[0]) {
  const source = {
    proteinG: raw.protein_g,
    fatG: raw.fat_g,
    carbsG: raw.carbs_g,
    fiberG: raw.fiber_g,
    alcoholG: raw.alcohol_g,
  }
  return mapMacros((key) => (source[key] == null ? null : round2(source[key])))
}

export function derivePer100g(nutrition: Nutrition, grams: number | null, labelKcal = nutrition.labelKcalPer100G) {
  return mapMacros((key) => {
    const value = nutrition[key]
    return value == null || !grams ? null : round2((value * 100) / grams)
  }, labelKcal)
}

function intake(macros: MealNutritionPer100g, grams: number | null) {
  return intakeNutrition(
    {
      protein_g: macros.proteinG,
      carbs_g: macros.carbsG,
      fat_g: macros.fatG,
      fiber_g: macros.fiberG,
      alcohol_g: macros.alcoholG,
    },
    grams,
    macros.labelKcalPer100G,
  )
}

export function scalePer100g(basis: MealNutritionPer100g, grams: number | null) {
  return intake(
    mapMacros((key) => {
      const value = basis[key]
      return value == null || grams == null ? null : round2((value * grams) / 100)
    }, basis.labelKcalPer100G),
    grams,
  )
}

export function zeroResidualNutrition(): Residual {
  return { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 }
}

function sumIngredients(ingredients: MealNutritionIngredient[], key: Macro) {
  return sumKnown(ingredients.map(({ nutrition }) => nutrition[key] ?? null))
}

export function deriveResidualNutrition(nutrition: Nutrition, ingredients: MealNutritionIngredient[]): Residual {
  if (!ingredients.length) return zeroResidualNutrition()
  return mealResidualNutritionSchema.parse(
    mapMacros((key) => round2(Math.max(0, (nutrition[key] ?? 0) - (sumIngredients(ingredients, key) ?? 0)))),
  )
}

function includedIngredients(food: MealNutritionFood) {
  return food.ingredients.filter((item) => !item.isDeleted && item.eaten)
}

function adjustedGrams(previous: MealNutritionFood, included: MealNutritionIngredient[]) {
  const prior = includedIngredients(previous)
  const total = sumKnown(included.map((item) => item.estimatedEatenGrams))
  // 全部未吃后再恢复时，按初始成品与食材的差值还原汤汁重量。
  const before = prior.length ? previous.estimatedEatenGrams : previous.estimatedGrams
  const parts = prior.length
    ? sumKnown(prior.map((item) => item.estimatedEatenGrams))
    : sumKnown(previous.ingredients.map((item) => item.estimatedRetainedGrams))
  if (before == null || parts == null) return total
  return round2(Math.max(0, before - parts + (total ?? 0)))
}

export function recalculateFoodNutrition(food: MealNutritionFood, previous?: MealNutritionFood): MealNutritionFood {
  if (food.isDeleted) return food
  const next = {
    ...food,
    ingredients: food.ingredients.map((item) =>
      item.isDeleted
        ? item
        : {
            ...item,
            nutrition: scalePer100g(item.nutritionPer100g, item.estimatedEatenGrams),
          },
    ),
  }
  if (!next.eaten) return next
  const included = includedIngredients(next)
  if (!included.length) {
    if (next.ingredients.some((item) => !item.isDeleted)) next.eaten = false
    else next.nutrition = scalePer100g(next.nutritionPer100g, next.estimatedEatenGrams)
    return next
  }
  if (previous) next.estimatedEatenGrams = adjustedGrams(previous, included)
  const macros = mapMacros((key) => {
    const sum = sumIngredients(included, key)
    const residual = next.residualNutrition[key] ?? 0
    return sum == null && !residual ? null : round2((sum ?? 0) + residual)
  }, next.nutritionPer100g.labelKcalPer100G)
  next.nutrition = intake(macros, next.estimatedEatenGrams)
  return next
}

export function recalculateMealSnapshot(
  snapshot: MealNutritionSnapshot,
  previous?: MealNutritionSnapshot,
): MealNutritionSnapshot {
  return {
    ...snapshot,
    foods: snapshot.foods.map((food) =>
      recalculateFoodNutrition(
        food,
        previous?.foods.find((item) => item.id === food.id),
      ),
    ),
  }
}

export function scaleFood(food: MealNutritionFood, ratio: number): MealNutritionFood {
  const scale = (value: number | null) => (value == null ? null : round2(value * ratio))
  return recalculateFoodNutrition({
    ...food,
    estimatedEatenGrams: scale(food.estimatedEatenGrams),
    ingredients: food.ingredients.map((item) =>
      item.eaten && !item.isDeleted ? { ...item, estimatedEatenGrams: scale(item.estimatedEatenGrams) } : item,
    ),
    residualNutrition: mealResidualNutritionSchema.parse(mapMacros((key) => scale(food.residualNutrition[key] ?? 0))),
  })
}

const uuid = z.uuid().toLowerCase()
const manualEdit = z
  .strictObject({
    foodId: uuid,
    ingredientId: uuid.nullish(),
    eaten: z.boolean(),
    estimatedEatenGrams: z.number().min(0).max(50000).transform(round2).optional(),
  })
  .transform((edit) => ({ ...edit, eaten: edit.eaten && edit.estimatedEatenGrams !== 0 }))

export const manualEditMealNutritionSchema = z.strictObject({
  clientRequestId: uuid,
  baseSnapshotId: uuid,
  edits: z
    .array(manualEdit)
    .min(1)
    .max(32)
    .refine(
      (edits) => new Set(edits.map((edit) => `${edit.foodId}/${edit.ingredientId ?? ''}`)).size === edits.length,
      '编辑目标不能重复',
    ),
})

export const manualEditMealNutritionResponseSchema = z.strictObject({
  mealId: uuid,
  unchanged: z.boolean(),
  revision: z.int().positive(),
  syncSeq: z.int().positive(),
  analysis: mealSyncedNutritionAnalysisSchema,
})

export type ManualEditMealNutrition = z.infer<typeof manualEditMealNutritionSchema>
export type ManualEditMealNutritionResponse = z.infer<typeof manualEditMealNutritionResponseSchema>

function editFood(food: MealNutritionFood, edit: z.infer<typeof manualEdit>): MealNutritionFood {
  const grams = edit.estimatedEatenGrams ?? food.estimatedEatenGrams
  if (!edit.eaten) return { ...food, eaten: false, estimatedEatenGrams: grams }
  let next = { ...food, eaten: true }
  if (!food.eaten && !includedIngredients(food).length && food.ingredients.some((item) => !item.isDeleted)) {
    const ingredients = food.ingredients.map((item) => {
      if (item.isDeleted) return item
      const retained = item.estimatedRetainedGrams
      const restore = item.estimatedEatenGrams === 0 && retained != null && retained > 0
      return { ...item, eaten: true, estimatedEatenGrams: restore ? retained : item.estimatedEatenGrams }
    })
    next = recalculateFoodNutrition({ ...next, ingredients }, food)
  }
  const current = next.estimatedEatenGrams
  if (edit.estimatedEatenGrams == null || grams === current) return next
  if (grams != null && current && includedIngredients(next).length) {
    return { ...scaleFood(next, grams / current), estimatedEatenGrams: grams }
  }
  return recalculateFoodNutrition({ ...next, estimatedEatenGrams: grams })
}

export function applyManualEdits(
  snapshot: MealNutritionSnapshot,
  edits: ManualEditMealNutrition['edits'],
): MealNutritionSnapshot {
  const foods = [...snapshot.foods]
  // 同批食材共用变更前的成品量，全部未吃时保留原菜品数据。
  const beforeIngredients = new Map<number, MealNutritionFood>()
  for (const edit of edits) {
    const index = foods.findIndex((item) => !item.isDeleted && item.id.toLowerCase() === edit.foodId)
    const food = foods[index]
    if (!food) throw new AppError('VALIDATION_ERROR')
    if (!edit.ingredientId) {
      beforeIngredients.delete(index)
      foods[index] = editFood(food, edit)
      continue
    }
    const target = food.ingredients.find((item) => !item.isDeleted && item.id.toLowerCase() === edit.ingredientId)
    if (!target) throw new AppError('VALIDATION_ERROR')
    const ingredients = food.ingredients.map((item) =>
      item !== target
        ? item
        : {
            ...item,
            eaten: edit.eaten,
            estimatedEatenGrams: edit.estimatedEatenGrams ?? item.estimatedEatenGrams,
            ...(edit.estimatedEatenGrams !== undefined && edit.estimatedEatenGrams !== item.estimatedEatenGrams
              ? { isManualGrams: true }
              : {}),
          },
    )
    const previous = beforeIngredients.get(index) ?? food
    beforeIngredients.set(index, previous)
    foods[index] = recalculateFoodNutrition({ ...previous, eaten: food.eaten || edit.eaten, ingredients }, previous)
  }
  return { ...snapshot, foods }
}
