/**
 * [INPUT]: 使用模型 JSON、基准营养快照和营养契约。
 * [OUTPUT]: 提供无点评快照、变更声明与脱敏拒绝原因。无变更时保留一条待澄清建议。
 * [POS]: Worker 写入营养版本前的模型输出边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  derivePer100g,
  intakeNutrition,
  MEAL_INGREDIENT_ROLES,
  type MealEditResponsePayload,
  type MealNutritionSnapshot,
  mealEditChangeSchema,
  mealNutritionSnapshotSchema,
  zeroResidualNutrition,
} from '../schemas/meal-nutrition.js'
import type { OutputValidationDiagnostic } from './recipe-generator.js'

type Food = MealNutritionSnapshot['foods'][number]
type Ingredient = Food['ingredients'][number]
type Change = MealEditResponsePayload['changes'][number]
type ChangeGroup = Map<string | null, Change>

const nullableText = z.string().nullable().default(null)
const nullableNumber = z.number().nonnegative().nullable().default(null)
const rawNutrition = z.object({
  alcohol_g: z.number().nonnegative().nullable().optional(),
  protein_g: nullableNumber,
  fat_g: nullableNumber,
  carbs_g: nullableNumber,
  fiber_g: nullableNumber,
})
const rawItem = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1),
  emoji: nullableText,
  estimated_eaten_grams: nullableNumber,
  eaten: z.boolean(),
  is_deleted: z.boolean(),
  nutrition: rawNutrition,
  assumption: nullableText,
})
const rawIngredient = rawItem.extend({
  category: nullableText,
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
  snapshot: z.object({ name: z.string().trim().min(1), foods: z.array(rawFood) }).nullable(),
  changes: z
    .array(
      z.object({
        food_id: foodId,
        ingredient_id: ingredientId,
        before: before.default(null),
        after,
        display_text: displayText,
        status,
      }),
    )
    .refine((changes) => changes.every((change) => change.status === 'add' || change.before !== null)),
  unresolved: z.array(z.string().trim()).transform((items) => items.filter(Boolean)),
})

export class MealEditValidationError extends Error {
  readonly validation: OutputValidationDiagnostic

  constructor(validationRule: string, fieldPath?: string, changedFields?: string[]) {
    super('AI_OUTPUT_INVALID')
    this.validation = { validationStage: 'meal_edit_validation', validationRule, fieldPath, changedFields }
  }
}

function requireValid(condition: unknown, rule: string, fieldPath?: string): asserts condition {
  if (!condition) throw new MealEditValidationError(rule, fieldPath)
}

function schemaFailure(rule: string, error: z.ZodError): never {
  const issue = error.issues[0]
  // 只记录 Schema 规定的路径、数组索引和类型码。
  throw new MealEditValidationError(
    `${rule}_${issue?.code.toUpperCase() ?? 'INVALID'}`,
    issue?.path.join('.') || undefined,
  )
}

function byId<T extends { id: string }>(items: T[]) {
  return new Map(items.map((item) => [item.id, item]))
}

function groupChanges(changes: Change[]) {
  const groups = new Map<string, ChangeGroup>()
  for (const [index, change] of changes.entries()) {
    const group = groups.get(change.foodId) ?? new Map<string | null, Change>()
    requireValid(!group.has(change.ingredientId), 'DUPLICATE_CHANGE', `changes.${index}`)
    group.set(change.ingredientId, change)
    groups.set(change.foodId, group)
  }
  return groups
}

const zeroNutrition = { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 }

function withoutIntake<T extends Pick<Food, 'eaten' | 'estimatedEatenGrams' | 'nutrition'>>(item: T): T {
  return { ...item, eaten: false, estimatedEatenGrams: 0, nutrition: { ...zeroNutrition } }
}

function mapItem(
  item: z.infer<typeof rawItem>,
  canonicalId: (id: string) => string,
  forceUneaten = false,
  base?: Food | Ingredient,
) {
  const label = base?.name === item.name ? base.nutrition.labelKcalPer100G : undefined
  const nutrition = intakeNutrition(item.nutrition, item.estimated_eaten_grams, label)
  // Unchanged portions can contain partial recipe sums. Keep the verified source energy.
  if (
    base &&
    base.name === item.name &&
    base.estimatedEatenGrams === item.estimated_eaten_grams &&
    isDeepStrictEqual({ ...nutrition, energyKcal: null }, { ...base.nutrition, energyKcal: null })
  ) {
    nutrition.energyKcal = base.nutrition.energyKcal
  }
  const mapped = {
    id: canonicalId(item.id),
    name: item.name,
    emoji: item.emoji,
    estimatedEatenGrams: item.estimated_eaten_grams,
    eaten: item.eaten,
    isDeleted: item.is_deleted,
    nutritionPer100g: base?.nutritionPer100g ?? derivePer100g(nutrition, item.estimated_eaten_grams),
    nutrition,
    assumption: item.assumption,
  }
  return !mapped.eaten || forceUneaten ? withoutIntake(mapped) : mapped
}

function mapFood(
  raw: z.infer<typeof rawFood>,
  base: Food | undefined,
  canonicalId: (id: string) => string,
  path: string,
): Food {
  const baseIngredients = byId(base?.ingredients ?? [])
  const ingredients = raw.ingredients.map((item, index): Ingredient => {
    const isDeleted = raw.is_deleted || item.is_deleted
    const role = item.role ?? baseIngredients.get(canonicalId(item.id))?.role
    requireValid(role, 'MISSING_INGREDIENT_ROLE', `${path}.ingredients.${index}.role`)
    return {
      ...mapItem(item, canonicalId, !raw.eaten && !isDeleted, baseIngredients.get(canonicalId(item.id))),
      category: item.category,
      estimatedRetainedGrams: item.estimated_retained_grams,
      isDeleted,
      role,
    }
  })
  return {
    ...mapItem(raw, canonicalId, false, base),
    residualNutrition: base?.residualNutrition ?? zeroResidualNutrition(),
    quantityText: raw.quantity_text,
    estimatedGrams: raw.estimated_grams,
    ingredients,
  }
}

function normalizeFood(food: Food, base: Food | undefined, changes: ChangeGroup | undefined) {
  let { quantityText, estimatedGrams } = food
  const foodChange = changes?.get(null)?.status
  if ((foodChange === 'add' || foodChange === 'modify') && quantityText?.trimEnd().endsWith(food.name)) {
    quantityText = quantityText.trimEnd().slice(0, -food.name.length).trim() || null
  }
  if (
    estimatedGrams === null &&
    base &&
    !food.isDeleted &&
    changes &&
    [...changes.values()].some((change) => change.ingredientId !== null && change.status !== 'keep')
  ) {
    estimatedGrams = base.estimatedGrams
  }
  return { ...food, quantityText, estimatedGrams }
}

type SnapshotItem = Food | Ingredient

function auditChange<T extends SnapshotItem>(base: T | undefined, next: T, change: Change | undefined, path: string) {
  switch (change?.status) {
    case 'add':
      requireValid(!base && !next.isDeleted, 'ADD_DECLARATION_MISMATCH', path)
      break
    case 'delete':
      requireValid(base && !base.isDeleted && next.isDeleted, 'DELETE_DECLARATION_MISMATCH', path)
      break
    case 'modify':
      requireValid(
        base && !base.isDeleted && !next.isDeleted && !isDeepStrictEqual(base, next),
        'MODIFY_DECLARATION_MISMATCH',
        path,
      )
      break
    default:
      requireValid(isDeepStrictEqual(base, next), 'UNDECLARED_OR_KEEP_CHANGE', path)
  }
}

function auditFood(base: Food | undefined, next: Food, changes: ChangeGroup | undefined, path: string): Food {
  const foodChange = changes?.get(null)
  const nextIngredients = byId(next.ingredients)
  const baseIngredients = byId(base?.ingredients ?? [])
  for (const id of baseIngredients.keys())
    requireValid(nextIngredients.has(id), 'MISSING_ORIGINAL_INGREDIENT', `${path}.ingredients`)
  for (const id of changes?.keys() ?? [])
    requireValid(id === null || nextIngredients.has(id), 'UNKNOWN_INGREDIENT_CHANGE_TARGET', `${path}.ingredients`)

  if (!base) {
    auditChange(base, next, foodChange, path)
    requireValid(
      next.ingredients.every((item) => !item.isDeleted),
      'ADDED_FOOD_HAS_DELETED_INGREDIENT',
      path,
    )
  } else if (foodChange?.status === 'delete') {
    auditChange(base, next, foodChange, path)
    requireValid(
      isDeepStrictEqual(
        { ...base, isDeleted: true, ingredients: base.ingredients.map((item) => ({ ...item, isDeleted: true })) },
        next,
      ),
      'DELETED_FOOD_FIELDS_CHANGED',
      path,
    )
  } else {
    const { ingredients, ...baseFields } = base
    const { ingredients: updated, ...nextFields } = next
    if (foodChange) {
      auditChange(base, next, foodChange, path)
      if (foodChange.status === 'modify') {
        requireValid(
          !isDeepStrictEqual(baseFields, nextFields) || !isDeepStrictEqual(baseIngredients, nextIngredients),
          'MODIFY_FOOD_WITHOUT_EFFECT',
          path,
        )
      }
    } else {
      requireValid(isDeepStrictEqual(baseFields, nextFields), 'UNDECLARED_FOOD_CHANGE', path)
      if (![...(changes?.values() ?? [])].some(({ status }) => status !== 'keep')) {
        requireValid(
          isDeepStrictEqual(ingredients, updated),
          'UNDECLARED_INGREDIENT_LIST_CHANGE',
          `${path}.ingredients`,
        )
      }
    }
  }

  const ingredients = next.ingredients.map((item, index) => {
    const itemPath = `${path}.ingredients.${index}`
    const change = changes?.get(item.id)
    if (!change && (!base || foodChange?.status === 'delete')) return item
    const previous = baseIngredients.get(item.id)
    // 整道未食用时，食材只随之归零摄入。估算说明沿用原值。
    if (!change && previous && foodChange?.status === 'modify' && base?.eaten && !next.eaten && !item.isDeleted) {
      const expected = withoutIntake(previous)
      const normalized = { ...item, assumption: previous.assumption }
      if (!isDeepStrictEqual(expected, normalized)) {
        // 两边均已通过 Schema 校验。只输出字段名。
        const fields = Object.keys(expected) as (keyof Ingredient)[]
        const changedFields = fields.filter((field) => !isDeepStrictEqual(expected[field], normalized[field])).sort()
        throw new MealEditValidationError('UNEATEN_INGREDIENT_FIELDS_CHANGED', itemPath, changedFields)
      }
      return normalized
    }
    auditChange(previous, item, change, itemPath)
    return item
  })
  return { ...next, ingredients }
}

export function validateMealEditOutput(
  raw: unknown,
  baseSnapshot: MealNutritionSnapshot,
): {
  snapshot: MealNutritionSnapshot | null
  response: MealEditResponsePayload
} {
  const parsed = rawOutput.safeParse(raw)
  if (!parsed.success) schemaFailure('OUTPUT_SCHEMA', parsed.error)
  const { snapshot, unresolved } = parsed.data
  const noChangeUnresolved = unresolved.slice(0, 1).map((item) => Array.from(item).slice(0, 40).join(''))
  const baseFoods = byId(baseSnapshot.foods)
  const baseIds = new Map(
    baseSnapshot.foods.flatMap((food) => [food, ...food.ingredients]).map(({ id }) => [id.toLowerCase(), id]),
  )
  const canonicalId = (id: string) => baseIds.get(id.toLowerCase()) ?? id.toLowerCase()
  let changes = parsed.data.changes.map(
    (change): Change => ({
      foodId: canonicalId(change.food_id),
      ingredientId: change.ingredient_id === null ? null : canonicalId(change.ingredient_id),
      before: change.before,
      after: change.after,
      displayText: change.display_text,
      status: change.status,
    }),
  )
  const groups = groupChanges(changes)

  if (snapshot === null) {
    for (const [index, change] of changes.entries()) {
      const food = baseFoods.get(change.foodId)
      requireValid(
        change.status === 'keep' &&
          food &&
          (change.ingredientId === null || food.ingredients.some(({ id }) => id === change.ingredientId)),
        'CHANGES_WITHOUT_SNAPSHOT',
        `changes.${index}`,
      )
    }
    return { snapshot: null, response: { changes: [], unresolved: noChangeUnresolved } }
  }

  const foods = snapshot.foods.map((food, index) =>
    mapFood(food, baseFoods.get(canonicalId(food.id)), canonicalId, `snapshot.foods.${index}`),
  )

  // 餐名独立于食物。去掉模型为餐名附加的虚构食物变更。
  if (snapshot.name !== baseSnapshot.name) {
    const mappedFoods = byId(foods)
    changes = changes.filter((change) => {
      const base = baseFoods.get(change.foodId)
      const isRename =
        change.status === 'modify' &&
        change.ingredientId === null &&
        change.before === baseSnapshot.name &&
        change.after === snapshot.name &&
        base &&
        isDeepStrictEqual(base, mappedFoods.get(change.foodId))
      if (!isRename) return true
      const group = groups.get(change.foodId)
      group?.delete(null)
      if (!group?.size) groups.delete(change.foodId)
      return false
    })
  }

  const checked = mealNutritionSnapshotSchema.safeParse({
    ...snapshot,
    foods: foods.map((food) => normalizeFood(food, baseFoods.get(food.id), groups.get(food.id))),
  })
  if (!checked.success) schemaFailure('SNAPSHOT_SCHEMA', checked.error)
  const validated = checked.data
  requireValid(
    isDeepStrictEqual(
      validated.foods.filter(({ id }) => baseFoods.has(id)).map(({ id }) => id),
      [...baseFoods.keys()],
    ),
    'ORIGINAL_FOOD_ORDER_OR_IDS_CHANGED',
    'snapshot.foods',
  )
  const nextFoods = byId(validated.foods)
  for (const id of groups.keys()) requireValid(nextFoods.has(id), 'UNKNOWN_FOOD_CHANGE_TARGET', 'changes')
  const next = {
    ...validated,
    foods: validated.foods.map((food, index) =>
      auditFood(baseFoods.get(food.id), food, groups.get(food.id), `snapshot.foods.${index}`),
    ),
  }

  const response = { changes, unresolved }
  if (!isDeepStrictEqual(next.foods, baseSnapshot.foods)) return { snapshot: next, response }
  if (baseSnapshot.exclusionReason || next.name === baseSnapshot.name)
    return { snapshot: null, response: { changes: [], unresolved: noChangeUnresolved } }
  return { snapshot: next, response }
}
