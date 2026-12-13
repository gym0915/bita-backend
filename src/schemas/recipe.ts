/**
 * [INPUT]: 使用 Zod 表达服务端食谱结构契约 v1（对齐 iOS RecipeDraft 与 Prompt v1.2.0）。
 * [OUTPUT]: 提供食谱版本、枚举、内容校验规则和类型。
 * [POS]: 写库与任务响应共用同一食谱内容契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const RECIPE_SCHEMA_VERSION = 'v1'
export const RECIPE_CATEGORIES = [
  'meat',
  'seafood',
  'vegetables',
  'eggs_legumes',
  'staples',
  'soups',
  'salads_cold_dishes',
  'snacks',
  'desserts',
  'beverages',
  'basics',
  'other',
] as const
export const INGREDIENT_CATEGORIES = [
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
] as const
export const INGREDIENT_ROLES = ['main', 'supporting', 'seasoning'] as const
export const COOKING_METHODS = [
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
] as const
export const RECIPE_DIFFICULTIES = ['简单', '中等', '较难'] as const

export type RecipeCategory = (typeof RECIPE_CATEGORIES)[number]
export type IngredientCategory = (typeof INGREDIENT_CATEGORIES)[number]
export type IngredientRole = (typeof INGREDIENT_ROLES)[number]
export type CookingMethod = (typeof COOKING_METHODS)[number]
export type RecipeDifficulty = (typeof RECIPE_DIFFICULTIES)[number]

const nonEmptyText = z.string().trim().min(1)
const nullableText = z.string().nullable()
const positiveNumber = z.number().positive().finite()
const positiveInteger = z.number().int().positive()
const nullableMinutes = z.number().int().nonnegative().nullable()

const utensilUseSchema = z.object({
  at: nonEmptyText,
  anchor: nullableText,
})

const ingredientUseSchema = utensilUseSchema.extend({
  quantity_value: positiveNumber,
  quantity_modifier: nullableText,
  unit: nonEmptyText,
})

const ingredientSchema = z.object({
  name: nonEmptyText,
  category: z.enum(INGREDIENT_CATEGORIES),
  role: z.enum(INGREDIENT_ROLES),
  emoji: nonEmptyText.nullable(),
  is_estimated: z.boolean(),
  substitutes: z.array(z.string()),
  uses: z.array(ingredientUseSchema).min(1),
})

const timerSchema = z.object({
  label: nonEmptyText,
  seconds: positiveInteger,
  text: nonEmptyText,
})

const preparationStepSchema = z.object({
  step: nonEmptyText,
  details: nonEmptyText,
  highlights: z.array(z.string()),
  timers: z.array(timerSchema),
  tips: z.array(z.string()),
})

const cookingStepSchema = preparationStepSchema.extend({ order: positiveInteger })

const reviewItemSchema = z.object({
  step: nonEmptyText.nullable(),
  type: z.enum(['补漏', '修正', '提醒']),
  note: nonEmptyText.max(40),
})

const toolsSchema = z.object({
  name: nonEmptyText,
  uses: z.array(utensilUseSchema),
})

export const recipeContentSchema = z
  .object({
    id: z.string().default(''),
    name: nonEmptyText,
    servings: z.object({
      stated: nullableText,
      estimated_people: positiveNumber.nullable(),
    }),
    ingredients: z.array(ingredientSchema).min(1),
    preparation: z.array(preparationStepSchema),
    steps: z.array(cookingStepSchema).min(1),
    tips: z.array(z.string()),
    review: z.array(reviewItemSchema).optional(),
    time: z.object({
      stated: z.object({ minutes: positiveNumber, text: nonEmptyText }).nullable(),
      prep_active_minutes: nullableMinutes,
      prep_wait_minutes: nullableMinutes,
      steps_active_minutes: nullableMinutes,
      steps_wait_minutes: nullableMinutes,
      basis: z.string(),
    }),
    equipment: z.array(toolsSchema.extend({ required: z.boolean(), substitute: nullableText })),
    tools: z.array(toolsSchema),
    cuisine_tags: z.array(z.string()),
    category: z.enum(RECIPE_CATEGORIES),
    emoji: nonEmptyText.nullable(),
    season: z.array(z.string()),
    cooking_methods: z.array(z.enum(COOKING_METHODS)),
    difficulty: z.enum(RECIPE_DIFFICULTIES),
    flavor: z.object({ taste: nullableText, mouthfeel: nullableText }),
  })
  .superRefine((recipe, ctx) => {
    const stepNames = new Set<string>()
    for (const section of ['preparation', 'steps'] as const) {
      recipe[section].forEach(({ step }, index) => {
        if (stepNames.has(step)) {
          ctx.addIssue({ code: 'custom', path: [section, index, 'step'], message: '步骤名称重复' })
        }
        stepNames.add(step)
      })
    }

    for (const section of ['ingredients', 'equipment', 'tools'] as const) {
      recipe[section].forEach(({ uses }, itemIndex) => {
        uses.forEach(({ at }, useIndex) => {
          if (!stepNames.has(at)) {
            ctx.addIssue({
              code: 'custom',
              path: [section, itemIndex, 'uses', useIndex, 'at'],
              message: '引用的步骤不存在',
            })
          }
        })
      })
    }

    recipe.review?.forEach(({ step }, index) => {
      if (step !== null && !stepNames.has(step)) {
        ctx.addIssue({ code: 'custom', path: ['review', index, 'step'], message: '引用的步骤不存在' })
      }
    })
  })

export type RecipeContent = z.infer<typeof recipeContentSchema>
