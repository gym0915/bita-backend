/**
 * [INPUT]: 读取版本化提示词及食记冻结输入、营养快照和追问。
 * [OUTPUT]: 加载最新提示词并校验模板。食记编辑将无点评快照转换为 snake_case。
 * [POS]: Worker 注册视觉、营养和对话修改队列前加载指令。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { readFile } from 'node:fs/promises'
import type { MealInitialInput } from '../schemas/meal.js'
import type { MealEditFollowUpContext, MealNutritionSnapshot, MealNutritionTotals } from '../schemas/meal-nutrition.js'

export const MEAL_IMAGE_PROMPT_VERSION = 'food-image-nutrition-prompt-v1.3.3'
export const PLATING_PROMPT_VERSION = 'object-recognition-and-plating-prompt-v1.1.0'
export const RECIPE_NUTRITION_PROMPT_VERSION = 'recipe-data-nutrition-prompt-v1.2.1'

export const MEAL_EDIT_PROMPT_VERSION = 'food-edit-prompt-v1.1.3'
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
    load(PLATING_PROMPT_VERSION, '{{language}}'),
    load(RECIPE_NUTRITION_PROMPT_VERSION, '{{meal_snapshot}}'),
    load(MEAL_EDIT_PROMPT_VERSION, ...mealEditPlaceholders),
  ])
  return { mealImage, plating, recipeNutrition, mealEdit }
}

export function renderPlatingPrompt(template: string, language = 'zh-CN') {
  return template.replaceAll('{{language}}', () => language)
}

export function renderRecipeNutritionPrompt(template: string, mealSnapshot: MealInitialInput) {
  // 数据库 JSONB 不保留键顺序。渲染前按键排序。
  const json = JSON.stringify(mealSnapshot, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
  })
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
  | MealNutritionSnapshot['foods'][number]
  | MealNutritionSnapshot['foods'][number]['ingredients'][number]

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

export function renderMealEditPrompt(
  template: string,
  {
    snapshot,
    message,
    followUp,
  }: {
    snapshot: MealNutritionSnapshot
    message: string
    followUp?: MealEditFollowUpContext | null
  },
) {
  const values = {
    '{{snapshot}}': JSON.stringify(toMealEditPromptSnapshot(snapshot)),
    '{{message}}': JSON.stringify(message),
    '{{follow_up}}': JSON.stringify(
      followUp ? { previousMessage: followUp.previousMessage, question: followUp.question } : null,
    ),
  }
  return template.replace(/{{snapshot}}|{{message}}|{{follow_up}}/g, (key) => values[key as keyof typeof values])
}
