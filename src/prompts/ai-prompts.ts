/**
 * [INPUT]: 读取版本化提示词及食记冻结输入、营养快照和追问。
 * [OUTPUT]: 加载并校验模板，生成食材短序号、精简食谱快照与食记编辑短编号上下文，并保留旧版编辑快照转换。
 * [POS]: Worker 注册视觉、营养和对话修改队列前加载指令并构建编辑引用索引。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { readFile } from 'node:fs/promises'
import type { MealInitialInput } from '../schemas/meal.js'
import type { MealEditFollowUpContext, MealNutritionSnapshot, MealNutritionTotals } from '../schemas/meal-nutrition.js'

export const MEAL_IMAGE_PROMPT_VERSION = 'food-image-nutrition-prompt-v1.3.4'
export const PLATING_PROMPT_VERSION = 'object-recognition-and-plating-prompt-v1.2.1'
export const RECIPE_NUTRITION_PROMPT_VERSION = 'recipe-data-nutrition-prompt-v1.2.2'

export const MEAL_EDIT_PROMPT_VERSION = 'food-edit-prompt-v1.2.0'
const mealEditPlaceholders = ['{{snapshot}}', '{{message}}', '{{follow_up}}'] as const

export async function loadAiPrompts(directory = new URL('../../prompts/', import.meta.url)) {
  async function load(version: string, ...placeholders: string[]) {
    const markdown = await readFile(new URL(version + '.md', directory), 'utf8')
    if (!markdown.trim() || placeholders.some((placeholder) => !markdown.includes(placeholder))) {
      throw new Error('提示词格式无效：' + version)
    }
    return markdown
  }

  const [mealImage, plating, recipeNutrition, mealEdit] = await Promise.all([
    load(MEAL_IMAGE_PROMPT_VERSION),
    load(PLATING_PROMPT_VERSION),
    load(RECIPE_NUTRITION_PROMPT_VERSION, '{{meal_snapshot}}'),
    load(MEAL_EDIT_PROMPT_VERSION, ...mealEditPlaceholders),
  ])
  return { mealImage, plating, recipeNutrition, mealEdit }
}

export function formatRecipeIngredientRef(index: number) {
  return `i${index + 1}`
}

export function toRecipeNutritionPromptSnapshot(mealSnapshot: MealInitialInput) {
  const [food] = mealSnapshot.foods
  return {
    ...(food.name?.trim() && { name: food.name }),
    ...(food.cookingMethods?.length && { cookingMethods: food.cookingMethods }),
    ingredients: food.ingredients.map(({ name, category, amounts }, index) => ({
      ref: formatRecipeIngredientRef(index),
      name,
      ...(category?.trim() && { category }),
      amounts: amounts
        .map(({ value, unit, modifier }) => ({
          ...(value != null && { value }),
          ...(unit?.trim() && { unit }),
          ...(modifier?.trim() && { modifier }),
        }))
        .filter((amount) => Object.keys(amount).length > 0),
    })),
    steps: [...food.steps].sort((a, b) => a.sortOrder - b.sortOrder).map(({ phase, details }) => ({ phase, details })),
  }
}

export function renderRecipeNutritionPrompt(template: string, mealSnapshot: MealInitialInput) {
  const json = JSON.stringify(toRecipeNutritionPromptSnapshot(mealSnapshot))
  return template.replaceAll('{{meal_snapshot}}', () => json)
}

function toPromptNutrition(values: MealNutritionTotals & { alcoholG?: number }) {
  return {
    ...(values.alcoholG ? { alcohol_g: values.alcoholG } : {}),
    protein_g: values.proteinG,
    fat_g: values.fatG,
    carbs_g: values.carbsG,
    fiber_g: values.fiberG,
  }
}

type NutritionItem =
  MealNutritionSnapshot['foods'][number] | MealNutritionSnapshot['foods'][number]['ingredients'][number]

function toPromptItem(item: NutritionItem) {
  return {
    id: item.id,
    name: item.name,
    emoji: item.emoji,
    estimated_eaten_grams: item.estimatedEatenGrams,
    eaten: item.eaten,
    is_deleted: item.isDeleted,
    nutrition: toPromptNutrition(item.nutrition),
    assumption: item.assumption,
  }
}

export function toMealEditPromptSnapshot(snapshot: MealNutritionSnapshot) {
  return {
    name: snapshot.name,
    foods: snapshot.foods.map((food) => ({
      ...toPromptItem(food),
      quantity_text: food.quantityText,
      estimated_grams: food.estimatedGrams,
      ingredients: food.ingredients.map((ingredient) => ({
        ...toPromptItem(ingredient),
        category: ingredient.category,
        estimated_retained_grams: ingredient.estimatedRetainedGrams,
        role: ingredient.role,
      })),
    })),
  }
}

export type MealEditRefEntry = {
  foodIndex: number
  ingredients: Map<string, number>
}

export type MealEditRefMap = Map<string, MealEditRefEntry>

type CompactPromptNutrition = {
  alcohol_g?: number
  protein_g?: number
  fat_g?: number
  carbs_g?: number
  fiber_g?: number
}

type CompactPromptIngredient = {
  ref: string
  name: string
  category?: string
  role: MealNutritionSnapshot['foods'][number]['ingredients'][number]['role']
  estimated_retained_grams: number | null
  estimated_eaten_grams: number | null
  eaten?: false
  nutrition?: CompactPromptNutrition
}

type CompactPromptFood = {
  ref: string
  name: string
  quantity_text?: string
  estimated_grams: number | null
  estimated_eaten_grams: number | null
  eaten?: false
  nutrition?: CompactPromptNutrition
  ingredients: CompactPromptIngredient[]
}

export type MealEditPromptSnapshot = {
  name: string
  foods: CompactPromptFood[]
}

function toCompactPromptNutrition(
  values: MealNutritionTotals & { alcoholG?: number },
): CompactPromptNutrition | undefined {
  const nutrition: CompactPromptNutrition = {
    ...(values.alcoholG ? { alcohol_g: values.alcoholG } : {}),
    ...(values.proteinG !== null ? { protein_g: values.proteinG } : {}),
    ...(values.fatG !== null ? { fat_g: values.fatG } : {}),
    ...(values.carbsG !== null ? { carbs_g: values.carbsG } : {}),
    ...(values.fiberG !== null ? { fiber_g: values.fiberG } : {}),
  }
  return Object.keys(nutrition).length > 0 ? nutrition : undefined
}

export function buildMealEditPromptContext(snapshot: MealNutritionSnapshot): {
  promptSnapshot: MealEditPromptSnapshot
  refMap: MealEditRefMap
} {
  const refMap: MealEditRefMap = new Map()
  const foods: CompactPromptFood[] = []

  for (const [foodIndex, food] of snapshot.foods.entries()) {
    if (food.isDeleted) continue
    const foodRef = `F${foods.length + 1}`
    const ingredientRefs = new Map<string, number>()
    const ingredients: CompactPromptIngredient[] = []

    for (const [ingredientIndex, ingredient] of food.ingredients.entries()) {
      if (ingredient.isDeleted) continue
      const ingredientRef = `I${ingredients.length + 1}`
      ingredientRefs.set(ingredientRef, ingredientIndex)
      const nutrition = toCompactPromptNutrition(ingredient.nutrition)
      ingredients.push({
        ref: ingredientRef,
        name: ingredient.name,
        ...(ingredient.category !== null ? { category: ingredient.category } : {}),
        role: ingredient.role,
        estimated_retained_grams: ingredient.estimatedRetainedGrams,
        estimated_eaten_grams: ingredient.estimatedEatenGrams,
        ...(ingredient.eaten ? {} : { eaten: false }),
        ...(nutrition ? { nutrition } : {}),
      })
    }

    refMap.set(foodRef, { foodIndex, ingredients: ingredientRefs })
    const nutrition = toCompactPromptNutrition(food.nutrition)
    foods.push({
      ref: foodRef,
      name: food.name,
      ...(food.quantityText !== null ? { quantity_text: food.quantityText } : {}),
      estimated_grams: food.estimatedGrams,
      estimated_eaten_grams: food.estimatedEatenGrams,
      ...(food.eaten ? {} : { eaten: false }),
      ...(nutrition ? { nutrition } : {}),
      ingredients,
    })
  }

  return { promptSnapshot: { name: snapshot.name, foods }, refMap }
}

export function renderMealEditPrompt(
  template: string,
  input: ({ snapshot: MealNutritionSnapshot } | { promptSnapshot: MealEditPromptSnapshot }) & {
    message: string
    followUp?: MealEditFollowUpContext | null
  },
) {
  const promptSnapshot =
    'promptSnapshot' in input ? input.promptSnapshot : buildMealEditPromptContext(input.snapshot).promptSnapshot
  const values = {
    '{{snapshot}}': JSON.stringify(promptSnapshot),
    '{{message}}': JSON.stringify(input.message),
    '{{follow_up}}': JSON.stringify(
      input.followUp ? { previousMessage: input.followUp.previousMessage, question: input.followUp.question } : null,
    ),
  }
  return template.replace(/{{snapshot}}|{{message}}|{{follow_up}}/g, (key) => values[key as keyof typeof values])
}
