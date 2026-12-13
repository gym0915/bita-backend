/**
 * [INPUT]: 使用模型 JSON、冻结食谱输入和媒体尺寸。
 * [OUTPUT]: 校验三类模型产出，生成营养快照或摆盘坐标。
 * [POS]: 在 Worker 写库前验证模型输出和食谱明细顺序。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { type MealInitialInput, mealPlatingStateSchema } from '../schemas/meal.js'
import {
  computeMealNutritionTotals,
  MEAL_INGREDIENT_ROLES,
  mealNutritionSnapshotSchema,
} from '../schemas/meal-nutrition.js'

const nonempty = z.string().trim().min(1)
const exactName = z.string().refine((value) => value.trim().length > 0)
const nonnegative = z.number().nonnegative()
const grams = z.int().nonnegative().nullable()
const category = z.string().nullable()
const emoji = nonempty

function nutritionSchema<T extends number | null>(field: z.ZodType<T>) {
  return z
    .object({
      energy_kcal: field,
      protein_g: field,
      fat_g: field,
      carbs_g: field,
      fiber_g: field,
    })
    .refine(({ fiber_g, carbs_g }) => fiber_g === null || carbs_g === null || fiber_g <= carbs_g)
}

type Nutrition = z.infer<ReturnType<typeof nutritionSchema<number | null>>>
function nutritionValues({ energy_kcal, protein_g, fat_g, carbs_g, fiber_g }: Nutrition) {
  return { energyKcal: energy_kcal, proteinG: protein_g, fatG: fat_g, carbsG: carbs_g, fiberG: fiber_g }
}

const unknownNutrition = { energyKcal: null, proteinG: null, fatG: null, carbsG: null, fiberG: null }
const visible = { eaten: true, isDeleted: false }
const foodCategories = z.enum([
  'water',
  'supplements',
  'dairy',
  'beverages',
  'sauces_seasonings',
  'basics',
  'fruits',
  'baking_desserts',
  'noodles_dough',
  'grains_tubers',
  'soups',
  'snacks',
  'red_meat',
  'poultry',
  'seafood',
  'eggs',
  'legumes_soy',
  'vegetables',
  'other',
])
const ingredientCategories = z.enum([
  'grains_tubers',
  'legumes_soy',
  'vegetables',
  'mushrooms_algae',
  'fruits',
  'nuts_seeds',
  'red_meat',
  'poultry',
  'seafood',
  'eggs',
  'dairy',
  'oils_fats',
  'sugars_sweeteners',
  'seasonings_spices',
  'tea_coffee_cocoa',
  'alcohol',
  'water',
  'other',
])
const cookingMethods = z.enum([
  'deep_fry',
  'saute',
  'pan_fry',
  'flash_fry',
  'steam',
  'boil',
  'stew',
  'braise',
  'master_stock',
  'hot_pot_dip',
  'simmer_covered',
  'thick_stew',
  'blanch',
  'long_simmer',
  'griddle',
  'roast',
  'smoke',
  'cold_mix',
  'raw',
  'pickle_cure',
  'ferment',
  'chill_set',
  'blend_brew',
  'other',
])
const sizedUnits = { bowl: '碗', dish: '碟', plate: '盘', cup: '杯', basin: '盆', pot: '锅', bottle: '瓶', box: '盒' }
const units = {
  ...sizedUnits,
  ge: '个',
  ke: '颗',
  li: '粒',
  zhi: '只',
  gen: '根',
  ban: '瓣',
  pian: '片',
  duo: '朵',
  tiao: '条',
  kuai: '块',
  ba: '把',
  sheet: '张',
  bulb: '头',
  plant: '棵',
  segment: '段',
  chuan: '串',
  pack: '包',
  bag: '袋',
  can: '罐',
  portion: '份',
  pile: '堆',
}
const imageQuantity = z
  .object({
    value: z.number().positive(),
    unit: z.enum(Object.keys(units) as (keyof typeof units)[]),
    size: z.enum(['large', 'small']).nullable(),
  })
  .refine(({ unit, size }) => size === null || Object.hasOwn(sizedUnits, unit))

const imageFood = z.object({
  name: nonempty,
  category: foodCategories,
  emoji,
  cooking_method: cookingMethods,
  quantity: imageQuantity,
  serving_g: nonnegative,
  nutrition: nutritionSchema(nonnegative),
  ingredients: z
    .array(
      z.object({
        name: nonempty,
        category: ingredientCategories,
        emoji,
        role: z.enum(MEAL_INGREDIENT_ROLES),
        estimated_grams: nonnegative.nullable(),
      }),
    )
    .max(8),
})

const imageResult = z
  .object({
    name: nonempty,
    summary: nonempty,
    edible: z.boolean(),
    foods: z.array(imageFood).max(8),
  })
  .refine(({ edible, foods }) => edible === foods.length > 0)

export function parseMealImageAnalysis(input: unknown) {
  const { name, summary, edible, foods } = imageResult.parse(input)
  if (!edible) return { name, summary, edible, snapshot: null }
  const snapshot = mealNutritionSnapshotSchema.parse({
    name,
    summary,
    foods: foods.map((food) => {
      const { value, unit, size } = food.quantity
      const modifier = size === 'large' ? '大' : size === 'small' ? '小' : ''
      return {
        ...visible,
        id: randomUUID(),
        name: food.name,
        category: food.category,
        emoji: food.emoji,
        quantityText: `${value}${modifier}${units[unit]}`,
        estimatedGrams: food.serving_g,
        estimatedEatenGrams: food.serving_g,
        assumption: null,
        nutrition: nutritionValues(food.nutrition),
        ingredients: food.ingredients.map((ingredient) => ({
          ...visible,
          id: randomUUID(),
          name: ingredient.name,
          category: ingredient.category,
          emoji: ingredient.emoji,
          role: ingredient.role,
          estimatedRetainedGrams: ingredient.estimated_grams,
          estimatedEatenGrams: ingredient.estimated_grams,
          assumption: null,
          nutrition: unknownNutrition,
        })),
      }
    }),
  })
  computeMealNutritionTotals(snapshot)
  return { name, summary, edible, snapshot }
}

const coord = z.int().min(0).max(999)
const rawPlatingSchema = z.strictObject({
  name: nonempty,
  edible: z.boolean(),
  is_platable: z.boolean(),
  subject_points: z.tuple([coord, coord, coord, coord]).nullable(),
  negative_points: z.array(z.tuple([coord, coord])).max(6),
})

const modelCoord = { type: 'integer', minimum: 0, maximum: 999 }
export const PLATING_JSON_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    edible: { type: 'boolean' },
    is_platable: { type: 'boolean' },
    subject_points: { anyOf: [{ type: 'array', items: modelCoord, minItems: 4, maxItems: 4 }, { type: 'null' }] },
    negative_points: {
      type: 'array',
      maxItems: 6,
      items: { type: 'array', items: modelCoord, minItems: 2, maxItems: 2 },
    },
  },
  required: Object.keys(rawPlatingSchema.shape),
  additionalProperties: false,
}

export function parsePlatingRecognition(
  input: unknown,
  { width, height }: { width: number; height: number },
  language: string,
) {
  const raw = rawPlatingSchema.parse(input)
  const subject = raw.subject_points
  if (raw.is_platable) {
    if (!raw.edible || !subject || subject[0] >= subject[2] || subject[1] >= subject[3]) {
      throw new Error('摆盘矩形无效')
    }
  } else if (subject || raw.negative_points.length) {
    throw new Error('不可摆盘结果包含坐标')
  }

  const normalize = ([x, y]: [number, number]) => ({ x: x / 999, y: y / 999 })
  const subjectPoints = subject ? [normalize([subject[0], subject[1]]), normalize([subject[2], subject[3]])] : []
  const negativePoints = raw.negative_points.map(normalize)
  return mealPlatingStateSchema.shape.recognition.unwrap().parse({
    name: raw.name,
    edible: raw.edible,
    language,
    isPlatable: raw.is_platable,
    subjectPoints,
    negativePoints,
    foregroundCoordinates: subject
      ? {
          imageWidth: width,
          imageHeight: height,
          subjectPoints: subjectPoints.map(({ x, y }) => ({
            x: Math.round(x * (width - 1)),
            y: Math.round(y * (height - 1)),
          })),
        }
      : null,
  })
}

const recipeNutrition = nutritionSchema(grams)
const recipeResult = z.object({
  name: exactName,
  summary: nonempty,
  edible: z.literal(true),
  foods: z.tuple([
    z.object({
      name: exactName,
      category,
      quantity: z.strictObject({ value: z.literal(1), unit: z.literal('portion'), size: z.null() }),
      serving_g: grams,
      ingredients: z.array(z.object({ name: exactName, category })),
      ingredient_analysis: z.array(
        z.object({
          ingredient_id: z.uuid(),
          amounts: z.array(
            z.object({
              amount_id: z.uuid(),
              estimated_input_g: grams,
              estimated_retained_g: grams,
              assumption: z.string(),
            }),
          ),
          nutrition_basis: z.object({
            weight_g: grams,
            food_state: z.string(),
            reference_per_100g: nutritionSchema(nonnegative.nullable()).nullable(),
            explanation: z.string(),
          }),
          nutrition: recipeNutrition,
        }),
      ),
      weight_adjustment_g: z.int().nullable(),
      weight_adjustment_reason: z.string(),
      nutrition: recipeNutrition,
    }),
  ]),
})

export function parseRecipeNutrition(input: unknown, mealSnapshot: MealInitialInput) {
  const {
    name,
    summary,
    foods: [food],
  } = recipeResult.parse(input)
  const [source] = mealSnapshot.foods
  if (
    (source.name != null && (name !== source.name || food.name !== source.name)) ||
    food.name !== name ||
    food.category !== (source.category ?? null) ||
    food.ingredients.length !== source.ingredients.length ||
    food.ingredient_analysis.length !== source.ingredients.length
  ) {
    throw new Error('营养结果与食谱输入不一致')
  }
  const ingredients = source.ingredients.map((ingredient, index) => {
    const display = food.ingredients[index]
    const analysis = food.ingredient_analysis[index]
    const expectedAmounts = ingredient.amounts.flatMap(({ id }) => (id ? [id.toLowerCase()] : []))
    if (
      display.name !== ingredient.name ||
      display.category !== (ingredient.category ?? null) ||
      analysis.ingredient_id.toLowerCase() !== ingredient.id.toLowerCase() ||
      analysis.amounts.length !== expectedAmounts.length ||
      analysis.amounts.some(({ amount_id }, i) => amount_id.toLowerCase() !== expectedAmounts[i])
    ) {
      throw new Error('营养结果与食材或用量输入不一致')
    }

    const retained = analysis.amounts.reduce<number | null>(
      (sum, amount) => (amount.estimated_retained_g === null ? sum : (sum ?? 0) + amount.estimated_retained_g),
      null,
    )
    return {
      ...visible,
      id: ingredient.id,
      name: display.name,
      category: display.category,
      emoji: null,
      role: 'main',
      estimatedRetainedGrams: retained,
      estimatedEatenGrams: retained,
      nutrition: nutritionValues(analysis.nutrition),
      assumption: analysis.nutrition_basis.explanation.trim() || null,
    }
  })
  let foodId = randomUUID()
  while (ingredients.some(({ id }) => id.toLowerCase() === foodId)) foodId = randomUUID()
  return mealNutritionSnapshotSchema.parse({
    name,
    summary,
    foods: [
      {
        ...visible,
        id: foodId,
        name: food.name,
        category: food.category,
        emoji: null,
        quantityText: '1份',
        estimatedGrams: food.serving_g,
        estimatedEatenGrams: food.serving_g,
        assumption: food.weight_adjustment_reason.trim() || null,
        nutrition: nutritionValues(food.nutrition),
        ingredients,
      },
    ],
  })
}
