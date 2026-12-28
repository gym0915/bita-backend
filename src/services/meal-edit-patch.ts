/**
 * [INPUT]: 使用模型指令、基准快照和 ai-prompts 的短编号索引。
 * [OUTPUT]: 校验指令，生成营养快照与逐项终态变更。
 * [POS]: Worker 在写入食记版本前执行指令，复用食记校验错误。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { MealEditRefMap } from '../prompts/ai-prompts.js'
import {
  intakeNutrition,
  MEAL_INGREDIENT_ROLES,
  type MealEditResponsePayload,
  type MealNutritionSnapshot,
  mealEditResponsePayloadSchema,
  mealNutritionSnapshotSchema,
} from '../schemas/meal-nutrition.js'
import { MealEditValidationError } from './meal-edit-validator.js'

const name = z.string().trim().min(1)
const text = z.string().nullable().optional()
const grams = z.number().nonnegative()
const amount = grams.nullable().default(null)
const nutrition = z.strictObject({
  protein_g: amount,
  fat_g: amount,
  carbs_g: amount,
  fiber_g: amount,
  alcohol_g: grams.nullable().optional(),
})
const added = {
  name,
  emoji: text,
  assumption: text,
  estimated_eaten_grams: amount,
  eaten: z.boolean().default(true),
  nutrition,
}
const ingredient = z.strictObject({
  ...added,
  category: text,
  role: z.enum(MEAL_INGREDIENT_ROLES),
  estimated_retained_grams: amount,
})
const food = z.strictObject({
  ...added,
  quantity_text: text,
  estimated_grams: amount,
  ingredients: z.array(ingredient).default([]),
})
const food_ref = z.string().regex(/^F[1-9]\d*$/)
const target = {
  food_ref,
  ingredient_ref: z
    .string()
    .regex(/^I[1-9]\d*$/)
    .optional(),
}
const food_nutrition = nutrition.optional()
const operation = z.discriminatedUnion('op', [
  z
    .strictObject({
      op: z.literal('scale_food'),
      food_ref,
      target_eaten_grams: grams.optional(),
      ratio: grams.optional(),
      quantity_text: text,
      reason: text,
    })
    .refine((o) => o.target_eaten_grams !== undefined || o.ratio !== undefined),
  z.strictObject({ op: z.literal('mark_uneaten'), ...target, food_nutrition }),
  z.strictObject({ op: z.literal('delete_item'), ...target, food_nutrition }),
  z.strictObject({ op: z.literal('rename_item'), ...target, name, quantity_text: text }),
  z.strictObject({
    op: z.literal('update_item'),
    ...target,
    eaten: z.boolean().optional(),
    estimated_eaten_grams: grams.nullable().optional(),
    quantity_text: text,
    nutrition: nutrition.optional(),
    assumption: text,
  }),
  z.strictObject({ op: z.literal('add_food'), food }),
  z.strictObject({ op: z.literal('add_ingredient'), food_ref, ingredient, food_nutrition }),
])
export const mealEditPatchSchema = z.strictObject({
  meal_name: name.nullable().optional(),
  ops: z.array(operation),
  unresolved: z.array(name),
})
type Food = MealNutritionSnapshot['foods'][number]
type Ingredient = Food['ingredients'][number]
type Item = Food | Ingredient
type Op = z.infer<typeof operation>
type Change = MealEditResponsePayload['changes'][number]

function quantity(value: string | null | undefined, foodName: string) {
  const trimmed = value?.trim()
  return (trimmed?.endsWith(foodName) ? trimmed.slice(0, -foodName.length).trim() : trimmed) || null
}

function uneaten(item: Item) {
  item.eaten = false
  item.estimatedEatenGrams = 0
  item.nutrition = intakeNutrition(
    { protein_g: 0, fat_g: 0, carbs_g: 0, fiber_g: 0 },
    0,
    item.nutrition.labelKcalPer100G,
  )
  if ('ingredients' in item) for (const child of item.ingredients) if (!child.isDeleted) uneaten(child)
}

function newItem(raw: z.infer<typeof ingredient> | z.infer<typeof food>) {
  return {
    id: randomUUID(),
    name: raw.name,
    emoji: raw.emoji ?? null,
    assumption: raw.assumption ?? null,
    eaten: raw.eaten,
    isDeleted: false,
    estimatedEatenGrams: raw.estimated_eaten_grams,
    nutrition: intakeNutrition(raw.nutrition, raw.estimated_eaten_grams),
  }
}
function newIngredient(raw: z.infer<typeof ingredient>): Ingredient {
  const item = {
    ...newItem(raw),
    category: raw.category ?? null,
    role: raw.role,
    estimatedRetainedGrams: raw.estimated_retained_grams,
  }
  if (!item.eaten) uneaten(item)
  return item
}
function newFood(raw: z.infer<typeof food>): Food {
  const item = {
    ...newItem(raw),
    quantityText: quantity(raw.quantity_text, raw.name),
    estimatedGrams: raw.estimated_grams,
    ingredients: raw.ingredients.map(newIngredient),
  }
  if (!item.eaten) uneaten(item)
  return item
}

const nutrients = ['proteinG', 'fatG', 'carbsG', 'fiberG', 'energyKcal', 'alcoholG'] as const
function scale(item: Item, ratio: number, target?: number) {
  if (!item.eaten || item.isDeleted) return
  const grams = item.estimatedEatenGrams
  item.estimatedEatenGrams = target ?? (grams === null ? null : grams * ratio)
  const values = item.nutrition
  for (const key of nutrients) {
    const value = values[key]
    if (value != null) values[key] = value * ratio
  }
  if (values.labelKcalPer100G != null && item.estimatedEatenGrams != null)
    values.energyKcal = Math.round(values.labelKcalPer100G * item.estimatedEatenGrams) / 100
}

function adjustParent(parent: Food, child: Ingredient, direction: 1 | -1, explicit?: z.infer<typeof nutrition>) {
  if (explicit) {
    parent.nutrition = intakeNutrition(explicit, parent.estimatedEatenGrams)
    return
  }
  if (!child.eaten) return
  for (const key of nutrients) {
    const delta = child.nutrition[key]
    const previous = parent.nutrition[key] ?? (key === 'alcoholG' ? 0 : null)
    if (delta != null && previous != null) parent.nutrition[key] = Math.max(0, previous + direction * delta)
  }
}

function execute(
  baseSnapshot: MealNutritionSnapshot,
  snapshot: MealNutritionSnapshot,
  refs: MealEditRefMap,
  op: Op,
  touched: Set<string>,
) {
  if (op.op === 'add_food') {
    snapshot.foods.push(newFood(op.food))
    delete snapshot.imageSummary
    delete snapshot.exclusionReason
    return
  }
  const ref = refs.get(op.food_ref)
  const parent = ref && snapshot.foods[ref.foodIndex]
  if (!parent || parent.isDeleted) throw new MealEditValidationError('UNKNOWN_FOOD_REF')
  if (op.op === 'add_ingredient') {
    const child = newIngredient(op.ingredient)
    parent.ingredients.push(child)
    touched.add(child.id)
    adjustParent(parent, child, 1, op.food_nutrition)
    return
  }
  if (op.op === 'scale_food') {
    const base = parent.estimatedEatenGrams
    if (!base || !parent.eaten) throw new MealEditValidationError('INVALID_SCALE_BASE')
    const ratio = op.target_eaten_grams === undefined ? (op.ratio as number) : op.target_eaten_grams / base
    scale(parent, ratio, op.target_eaten_grams)
    for (const child of parent.ingredients) scale(child, ratio)
    if (op.quantity_text !== undefined) parent.quantityText = quantity(op.quantity_text, parent.name)
    if (op.reason != null) parent.assumption = op.reason
    return
  }
  const childIndex = op.ingredient_ref ? ref.ingredients.get(op.ingredient_ref) : undefined
  const child = childIndex === undefined ? undefined : parent.ingredients[childIndex]
  if (op.ingredient_ref && (!child || child.isDeleted)) throw new MealEditValidationError('UNKNOWN_INGREDIENT_REF')
  const item = child ?? parent
  if (child) touched.add(child.id)
  if (op.op === 'delete_item' || op.op === 'mark_uneaten') {
    if (child) adjustParent(parent, child, -1, op.food_nutrition)
    if (op.op === 'mark_uneaten') uneaten(item)
    else {
      // 删除优先于同批早先的修改，恢复基准值后再标记。
      const original = baseSnapshot.foods[ref.foodIndex]
      if (childIndex !== undefined) {
        parent.ingredients[childIndex] = { ...original.ingredients[childIndex], isDeleted: true }
      } else {
        snapshot.foods[ref.foodIndex] = {
          ...original,
          isDeleted: true,
          ingredients: original.ingredients.map((i) => ({ ...i, isDeleted: true })),
        }
      }
    }
    return
  }
  if (op.op === 'rename_item') item.name = op.name
  if (op.quantity_text !== undefined) {
    if (child) throw new MealEditValidationError('INGREDIENT_QUANTITY_TEXT')
    parent.quantityText = quantity(op.quantity_text, parent.name)
  }
  if (op.op === 'rename_item') return
  if (op.assumption !== undefined) item.assumption = op.assumption
  if (op.eaten !== undefined) item.eaten = op.eaten
  if (!item.eaten) return uneaten(item)
  if (op.estimated_eaten_grams !== undefined) item.estimatedEatenGrams = op.estimated_eaten_grams
  if (!op.nutrition && op.estimated_eaten_grams !== undefined && item.nutrition.labelKcalPer100G != null) {
    item.nutrition.energyKcal =
      item.estimatedEatenGrams == null
        ? null
        : Math.round(item.nutrition.labelKcalPer100G * item.estimatedEatenGrams) / 100
  }
  if (op.nutrition)
    item.nutrition = intakeNutrition(op.nutrition, item.estimatedEatenGrams, item.nutrition.labelKcalPer100G)
}

function describe(item: Item) {
  if (item.isDeleted) return '已移除'
  if (!item.eaten) return '未食用'
  return item.estimatedEatenGrams === null ? item.name : `${Number(item.estimatedEatenGrams.toFixed(2))} 克`
}
function changesFor(base: MealNutritionSnapshot, next: MealNutritionSnapshot, touched: Set<string>) {
  const changes: Change[] = []
  function record(parent: Food, item: Item, old?: Item) {
    if (old && isDeepStrictEqual(old, item)) return
    const status = !old ? 'add' : item.isDeleted ? 'delete' : 'modify'
    let before = old ? describe(old) : null
    let after = describe(item)
    if (old && old.name !== item.name && !item.isDeleted) {
      before = old.name
      after = item.name
    } else if (
      old &&
      before === after &&
      'quantityText' in item &&
      'quantityText' in old &&
      old.quantityText !== item.quantityText
    ) {
      before = old.quantityText ?? old.name
      after = item.quantityText ?? item.name
    }
    const displayText =
      status === 'add'
        ? `新增${item.name}`
        : status === 'delete'
          ? `移除${item.name}`
          : !item.eaten
            ? `${item.name}未食用`
            : old?.name !== item.name
              ? `${old?.name} → ${item.name}`
              : before === after
                ? `已更新${item.name}的估算`
                : `${item.name} ${before} → ${after}`
    changes.push({
      foodId: parent.id,
      ingredientId: item === parent ? null : item.id,
      status,
      before,
      after,
      displayText,
    })
  }
  for (const [index, parent] of next.foods.entries()) {
    const old = base.foods[index]
    if (!old || !isDeepStrictEqual({ ...old, ingredients: [] }, { ...parent, ingredients: [] }))
      record(parent, parent, old)
    if (!old || parent.isDeleted || (!parent.eaten && old.eaten)) continue
    for (const [i, child] of parent.ingredients.entries())
      if (touched.has(child.id)) record(parent, child, old.ingredients[i])
  }
  return changes
}

export function applyMealEditPatch(rawOutput: unknown, baseSnapshot: MealNutritionSnapshot, refMap: MealEditRefMap) {
  try {
    const { meal_name, ops, unresolved } = mealEditPatchSchema.parse(rawOutput)
    if (!ops.length)
      return { snapshot: null, response: mealEditResponsePayloadSchema.parse({ changes: [], unresolved }) }
    const next = mealNutritionSnapshotSchema.parse(baseSnapshot)
    const touched = new Set<string>()
    for (const op of ops) execute(baseSnapshot, next, refMap, op, touched)
    if (meal_name) next.name = meal_name
    const snapshot = mealNutritionSnapshotSchema.parse(next)
    const changes = changesFor(baseSnapshot, snapshot, touched)
    const response = mealEditResponsePayloadSchema.parse({ changes, unresolved })
    return { snapshot: isDeepStrictEqual(snapshot, baseSnapshot) ? null : snapshot, response }
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]
      throw new MealEditValidationError(`PATCH_SCHEMA_${issue.code.toUpperCase()}`, issue.path.join('.'))
    }
    throw error
  }
}
