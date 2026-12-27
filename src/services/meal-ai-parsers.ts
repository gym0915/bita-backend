/**
 * [INPUT]: 使用模型 JSON、冻结食谱输入和媒体尺寸。
 * [OUTPUT]: 校验三类模型产出，汇总食谱营养，生成快照或摆盘坐标。
 * [POS]: 在 Worker 写库前验证模型输出和食谱明细顺序。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { type MealInitialInput, mealPlatingStateSchema } from '../schemas/meal.js'
import {
  computeMealNutritionTotals,
  intakeNutrition,
  MEAL_INGREDIENT_ROLES,
  mealNutritionSnapshotSchema,
} from '../schemas/meal-nutrition.js'

const nonempty = z.string().trim().min(1)
const nonnegative = z.number().nonnegative()
const grams = z.int().nonnegative().nullable()
const category = z.string().nullable()
const emoji = nonempty

function nutritionSchema<T extends number | null>(field: z.ZodType<T>) {
  return z.object({
    alcohol_g: nonnegative.nullable().optional(),
    protein_g: field,
    fat_g: field,
    carbs_g: field,
    fiber_g: field,
  })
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
  nutrition: nutritionSchema(nonnegative).extend({
    label_per_100g: z.object({ value: nonnegative, unit: z.enum(['kJ', 'kcal']) }).optional(),
  }),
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
    edible: z.boolean(),
    image_summary: z.string().trim().nullish(),
    exclusion_reason: z.enum(['supplement', 'medicine', 'non_food', 'uncertain']).nullish(),
    foods: z.array(imageFood).max(8),
  })
  .refine(({ edible, foods }) => edible === foods.length > 0)

export function parseMealImageAnalysis(input: unknown) {
  const { name, edible, foods, image_summary, exclusion_reason } = imageResult.parse(input)
  if (!edible)
    return {
      name,
      edible,
      snapshot: null,
      imageSummary: image_summary?.slice(0, 200) || undefined,
      exclusionReason: exclusion_reason ?? ('uncertain' as const),
    }
  const snapshot = mealNutritionSnapshotSchema.parse({
    name,
    foods: foods.map((food) => {
      const { value, unit, size } = food.quantity
      const label = food.nutrition.label_per_100g
      const kcal = label && label.value / (label.unit === 'kJ' ? 4.184 : 1)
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
        nutrition: intakeNutrition(food.nutrition, food.serving_g, kcal),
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
  return { name, edible, snapshot }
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

const recipeNutrition = nutritionSchema(nonnegative.nullable())
const recipeResult = z.object({
  foods: z.tuple([
    z.object({
      ingredients: z.array(
        z.object({
          ingredient_id: z.uuid(),
          role: z.enum(MEAL_INGREDIENT_ROLES),
          estimated_retained_g: grams,
          nutrition: recipeNutrition,
        }),
      ),
      assumption: z.string().default(''),
    }),
  ]),
})

export function parseRecipeNutrition(input: unknown, mealSnapshot: MealInitialInput) {
  const {
    foods: [food],
  } = recipeResult.parse(input)
  const [source] = mealSnapshot.foods
  if (food.ingredients.length !== source.ingredients.length) {
    throw new Error('营养结果与食谱输入不一致')
  }
  const ingredients = source.ingredients.map((ingredient, index) => {
    const item = food.ingredients[index]
    if (item.ingredient_id.toLowerCase() !== ingredient.id.toLowerCase()) {
      throw new Error('营养结果与食材输入不一致')
    }

    const retained = item.estimated_retained_g
    return {
      ...visible,
      id: ingredient.id,
      name: ingredient.name,
      category: ingredient.category ?? null,
      emoji: null,
      role: item.role,
      estimatedRetainedGrams: retained,
      estimatedEatenGrams: retained,
      nutrition: intakeNutrition(item.nutrition),
      assumption: null,
    }
  })
  function sumKnown(valueFor: (ingredient: (typeof ingredients)[number]) => number | null) {
    return ingredients.reduce<number | null>((sum, ingredient) => {
      const value = valueFor(ingredient)
      return value === null ? sum : (sum ?? 0) + value
    }, null)
  }
  const retainedGrams = sumKnown(({ estimatedRetainedGrams }) => estimatedRetainedGrams)
  const resolvedName = source.name?.trim() || '未命名食谱'
  let foodId = randomUUID()
  while (ingredients.some(({ id }) => id.toLowerCase() === foodId)) foodId = randomUUID()
  return mealNutritionSnapshotSchema.parse({
    name: resolvedName,
    foods: [
      {
        ...visible,
        id: foodId,
        name: resolvedName,
        category: source.category ?? null,
        emoji: null,
        quantityText: '1份',
        estimatedGrams: retainedGrams,
        estimatedEatenGrams: retainedGrams,
        assumption: food.assumption.trim() || null,
        nutrition: {
          energyKcal: sumKnown(({ nutrition }) => nutrition.energyKcal),
          ...(ingredients.some((i) => i.nutrition.alcoholG)
            ? { alcoholG: ingredients.reduce((n, i) => n + (i.nutrition.alcoholG ?? 0), 0) }
            : {}),
          proteinG: sumKnown(({ nutrition }) => nutrition.proteinG),
          fatG: sumKnown(({ nutrition }) => nutrition.fatG),
          carbsG: sumKnown(({ nutrition }) => nutrition.carbsG),
          fiberG: sumKnown(({ nutrition }) => nutrition.fiberG),
        },
        ingredients,
      },
    ],
  })
}
