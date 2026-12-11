/**
 * [INPUT]: 使用模型 JSON、基准营养快照和营养契约。
 * [OUTPUT]: 提供归一化快照和经过差异审计的变更声明。
 * [POS]: Worker 写入营养版本前的模型输出边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  MEAL_INGREDIENT_ROLES, mealEditChangeSchema, mealNutritionSnapshotSchema,
  type MealEditResponsePayload, type MealNutritionSnapshot,
} from '../schemas/meal-nutrition.js'

type Food = MealNutritionSnapshot['foods'][number]
type Ingredient = Food['ingredients'][number]
type Change = MealEditResponsePayload['changes'][number]
type ChangeGroup = Map<string | null, Change>

const nullableText = z.string().nullable().default(null)
const nullableNumber = z.number().nullable().default(null)
const rawNutrition = z.object({
  energy_kcal: nullableNumber,
  protein_g: nullableNumber,
  fat_g: nullableNumber,
  carbs_g: nullableNumber,
  fiber_g: nullableNumber,
})
const rawItem = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1),
  category: nullableText,
  emoji: nullableText,
  estimated_eaten_grams: nullableNumber,
  eaten: z.boolean(),
  is_deleted: z.boolean(),
  nutrition: rawNutrition,
  assumption: nullableText,
})
const rawIngredient = rawItem.extend({
  estimated_retained_grams: nullableNumber,
  role: z.enum(MEAL_INGREDIENT_ROLES).optional(),
})
const rawFood = rawItem.extend({
  quantity_text: nullableText,
  estimated_grams: nullableNumber,
  ingredients: z.array(rawIngredient),
})
const { before, after, status, foodId, ingredientId, displayText } = mealEditChangeSchema.shape
const rawOutput = z.object({
  snapshot: z.object({ name: z.string().trim().min(1), foods: z.array(rawFood), summary: z.string() }).nullable(),
  changes: z.array(z.object({
    food_id: foodId, ingredient_id: ingredientId,
    before: before.default(null), after, display_text: displayText, status,
  })).refine((changes) => changes.every((change) => change.status === 'add' || change.before !== null)),
  unresolved: z.array(z.string().trim()).transform((items) => items.filter(Boolean)),
  summary: z.string().trim().min(1),
})

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('AI_OUTPUT_INVALID')
}

function byId<T extends { id: string }>(items: T[]) {
  return new Map(items.map((item) => [item.id, item]))
}

function groupChanges(changes: Change[]) {
  const groups = new Map<string, ChangeGroup>()
  for (const change of changes) {
    const group = groups.get(change.foodId) ?? new Map<string | null, Change>()
    requireValid(!group.has(change.ingredientId))
    group.set(change.ingredientId, change)
    groups.set(change.foodId, group)
  }
  return groups
}

const zeroNutrition = { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 }

function withoutIntake<T extends Pick<Food, 'eaten' | 'estimatedEatenGrams' | 'nutrition'>>(item: T): T {
  return { ...item, eaten: false, estimatedEatenGrams: 0, nutrition: { ...zeroNutrition } }
}

function mapItem(item: z.infer<typeof rawItem>, canonicalId: (id: string) => string, forceUneaten = false) {
  const { energy_kcal, protein_g, fat_g, carbs_g, fiber_g } = item.nutrition
  const mapped = {
    id: canonicalId(item.id), name: item.name, category: item.category, emoji: item.emoji,
    estimatedEatenGrams: item.estimated_eaten_grams, eaten: item.eaten, isDeleted: item.is_deleted,
    nutrition: { energyKcal: energy_kcal, proteinG: protein_g, fatG: fat_g, carbsG: carbs_g, fiberG: fiber_g },
    assumption: item.assumption,
  }
  return !mapped.eaten || forceUneaten ? withoutIntake(mapped) : mapped
}

function mapFood(raw: z.infer<typeof rawFood>, base: Food | undefined, canonicalId: (id: string) => string): Food {
  const baseIngredients = byId(base?.ingredients ?? [])
  const ingredients = raw.ingredients.map((item): Ingredient => {
    const isDeleted = raw.is_deleted || item.is_deleted
    const role = item.role ?? baseIngredients.get(canonicalId(item.id))?.role
    requireValid(role)
    return {
      ...mapItem(item, canonicalId, !raw.eaten && !isDeleted),
      estimatedRetainedGrams: item.estimated_retained_grams, isDeleted, role,
    }
  })
  return {
    ...mapItem(raw, canonicalId), quantityText: raw.quantity_text, estimatedGrams: raw.estimated_grams, ingredients,
  }
}

function normalizeFood(food: Food, base: Food | undefined, changes: ChangeGroup | undefined) {
  let { quantityText, estimatedGrams } = food
  const foodChange = changes?.get(null)?.status
  if ((foodChange === 'add' || foodChange === 'modify') && quantityText?.trimEnd().endsWith(food.name)) {
    quantityText = quantityText.trimEnd().slice(0, -food.name.length).trim() || null
  }
  if (estimatedGrams === null && base && !food.isDeleted && changes && [...changes.values()].some(
    (change) => change.ingredientId !== null && change.status !== 'keep',
  )) {
    estimatedGrams = base.estimatedGrams
  }
  return { ...food, quantityText, estimatedGrams }
}

type SnapshotItem = Food | Ingredient

function auditChange<T extends SnapshotItem>(base: T | undefined, next: T, change?: Change) {
  switch (change?.status) {
    case 'add':
      requireValid(!base && !next.isDeleted)
      break
    case 'delete':
      requireValid(base && !base.isDeleted && next.isDeleted)
      break
    case 'modify':
      requireValid(base && !base.isDeleted && !next.isDeleted && !isDeepStrictEqual(base, next))
      break
    default:
      requireValid(isDeepStrictEqual(base, next))
  }
}

function auditFood(base: Food | undefined, next: Food, changes: ChangeGroup | undefined) {
  const foodChange = changes?.get(null)
  const nextIngredients = byId(next.ingredients)
  const baseIngredients = byId(base?.ingredients ?? [])
  for (const id of baseIngredients.keys()) requireValid(nextIngredients.has(id))
  for (const id of changes?.keys() ?? []) requireValid(id === null || nextIngredients.has(id))

  if (!base) {
    auditChange(base, next, foodChange)
    requireValid(next.ingredients.every((item) => !item.isDeleted))
  } else if (foodChange?.status === 'delete') {
    auditChange(base, next, foodChange)
    requireValid(isDeepStrictEqual(
      { ...base, isDeleted: true, ingredients: base.ingredients.map((item) => ({ ...item, isDeleted: true })) }, next,
    ))
  } else {
    const { ingredients, ...baseFields } = base
    const { ingredients: updated, ...nextFields } = next
    if (foodChange) {
      auditChange(base, next, foodChange)
      if (foodChange.status === 'modify') {
        requireValid(!isDeepStrictEqual(baseFields, nextFields) || !isDeepStrictEqual(baseIngredients, nextIngredients))
      }
    } else {
      requireValid(isDeepStrictEqual(baseFields, nextFields))
      if (![...changes?.values() ?? []].some(({ status }) => status !== 'keep')) {
        requireValid(isDeepStrictEqual(ingredients, updated))
      }
    }
  }

  for (const item of next.ingredients) {
    const change = changes?.get(item.id)
    if (!base && !change) continue
    const previous = baseIngredients.get(item.id)
    if (!change && foodChange?.status === 'delete') continue
    // 整道未食用只需要食物级声明。食材仅随之归零摄入。
    if (!change && previous && foodChange?.status === 'modify' && base?.eaten && !next.eaten && !item.isDeleted) {
      requireValid(isDeepStrictEqual(withoutIntake(previous), item))
      continue
    }
    auditChange(previous, item, change)
  }
}

export function validateMealEditOutput(raw: unknown, baseSnapshot: MealNutritionSnapshot): {
  snapshot: MealNutritionSnapshot | null
  response: MealEditResponsePayload
} {
  const parsed = rawOutput.safeParse(raw)
  requireValid(parsed.success)
  const { snapshot, summary, unresolved } = parsed.data
  const baseFoods = byId(baseSnapshot.foods)
  const baseIds = new Map(baseSnapshot.foods.flatMap((food) => [food, ...food.ingredients])
    .map(({ id }) => [id.toLowerCase(), id]))
  const canonicalId = (id: string) => baseIds.get(id.toLowerCase()) ?? id.toLowerCase()
  let changes = parsed.data.changes.map((change): Change => ({
    foodId: canonicalId(change.food_id), ingredientId: change.ingredient_id === null ? null : canonicalId(change.ingredient_id),
    before: change.before, after: change.after, displayText: change.display_text, status: change.status,
  }))
  const groups = groupChanges(changes)

  if (snapshot === null) {
    for (const change of changes) {
      const food = baseFoods.get(change.foodId)
      requireValid(change.status === 'keep' && food &&
        (change.ingredientId === null || food.ingredients.some(({ id }) => id === change.ingredientId)))
    }
    return { snapshot: null, response: { changes, summary, unresolved } }
  }

  const foods = snapshot.foods.map((food) => mapFood(food, baseFoods.get(canonicalId(food.id)), canonicalId))

  // 餐名独立于食物。去掉模型为餐名附加的虚构食物变更。
  if (snapshot.name !== baseSnapshot.name) {
    const mappedFoods = byId(foods)
    changes = changes.filter((change) => {
      const base = baseFoods.get(change.foodId)
      const isRename = change.status === 'modify' && change.ingredientId === null &&
        change.before === baseSnapshot.name && change.after === snapshot.name && base &&
        isDeepStrictEqual(base, mappedFoods.get(change.foodId))
      if (!isRename) return true
      const group = groups.get(change.foodId)
      group?.delete(null)
      if (!group?.size) groups.delete(change.foodId)
      return false
    })
  }

  const checked = mealNutritionSnapshotSchema.safeParse({
    ...snapshot, foods: foods.map((food) => normalizeFood(food, baseFoods.get(food.id), groups.get(food.id))),
  })
  requireValid(checked.success)
  const next = checked.data
  requireValid(isDeepStrictEqual(
    next.foods.filter(({ id }) => baseFoods.has(id)).map(({ id }) => id), [...baseFoods.keys()],
  ))
  const nextFoods = byId(next.foods)
  for (const id of groups.keys()) requireValid(nextFoods.has(id))
  for (const food of next.foods) auditFood(baseFoods.get(food.id), food, groups.get(food.id))

  const response = { changes, summary, unresolved }
  if (!isDeepStrictEqual(next.foods, baseSnapshot.foods)) return { snapshot: next, response }
  if (next.name === baseSnapshot.name) return { snapshot: null, response }
  return { snapshot: { ...next, summary: baseSnapshot.summary }, response }
}
