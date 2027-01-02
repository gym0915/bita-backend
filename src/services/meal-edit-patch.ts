/**
 * [INPUT]: 使用模型指令、基准快照和 ai-prompts 的短编号索引。
 * [OUTPUT]: 按每 100g 基准执行指令，缩放基底并生成逐项变更。
 * [POS]: Worker 在写入食记版本前执行指令，复用食记校验错误。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { MealEditRefMap } from '../prompts/ai-prompts.js'
import {
  derivePer100g,
  fromRawPer100g,
  intakeNutrition,
  MEAL_INGREDIENT_ROLES,
  type MealEditResponsePayload,
  type MealNutritionSnapshot,
  mealEditResponsePayloadSchema,
  mealNutritionSnapshotSchema,
  recalculateFoodNutrition,
  round2,
  scaleFood,
  scalePer100g,
  zeroResidualNutrition,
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
  nutrition: nutrition.optional(),
  per_100g: nutrition.optional(),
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
  z.strictObject({ op: z.literal('mark_uneaten'), ...target }),
  z.strictObject({ op: z.literal('delete_item'), ...target }),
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
  z.strictObject({ op: z.literal('add_ingredient'), food_ref, ingredient }),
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

function newItem(raw: z.infer<typeof ingredient> | z.infer<typeof food>) {
  const grams = raw.estimated_eaten_grams
  const basis = raw.per_100g
    ? fromRawPer100g(raw.per_100g)
    : raw.nutrition
      ? derivePer100g(intakeNutrition(raw.nutrition, grams), grams)
      : null
  if (!basis) throw new MealEditValidationError('MISSING_NUTRITION')
  return {
    id: randomUUID(),
    name: raw.name,
    emoji: raw.emoji ?? null,
    assumption: raw.assumption ?? null,
    eaten: raw.eaten,
    isDeleted: false,
    estimatedEatenGrams: raw.estimated_eaten_grams,
    nutritionPer100g: basis,
    nutrition: scalePer100g(basis, grams),
  }
}
function newIngredient(raw: z.infer<typeof ingredient>): Ingredient {
  const item = {
    ...newItem(raw),
    category: raw.category ?? null,
    role: raw.role,
    estimatedRetainedGrams: raw.estimated_retained_grams ?? raw.estimated_eaten_grams,
  }
  return item
}
function newFood(raw: z.infer<typeof food>): Food {
  const item = {
    ...newItem(raw),
    quantityText: quantity(raw.quantity_text, raw.name),
    estimatedGrams: raw.estimated_grams ?? raw.estimated_eaten_grams,
    residualNutrition: zeroResidualNutrition(),
    ingredients: raw.ingredients.map(newIngredient),
  }
  return recalculateFoodNutrition(item)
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
  const previous = { ...parent, ingredients: parent.ingredients.map((i) => ({ ...i })) }
  if (op.op === 'add_ingredient') {
    const child = newIngredient(op.ingredient)
    parent.ingredients.push(child)
    touched.add(child.id)
    snapshot.foods[ref.foodIndex] = recalculateFoodNutrition(
      { ...parent, eaten: parent.eaten || child.eaten },
      previous,
    )
    return
  }
  if (op.op === 'scale_food') {
    const base = parent.estimatedEatenGrams
    if (!base || !parent.eaten) throw new MealEditValidationError('INVALID_SCALE_BASE')
    const ratio = op.target_eaten_grams === undefined ? (op.ratio as number) : op.target_eaten_grams / base
    Object.assign(parent, scaleFood(parent, ratio))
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
    if (op.op === 'mark_uneaten') item.eaten = false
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
    if (child) snapshot.foods[ref.foodIndex] = recalculateFoodNutrition(parent, previous)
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
  if (op.estimated_eaten_grams !== undefined) {
    const grams = op.estimated_eaten_grams
    if (!child && grams != null && parent.estimatedEatenGrams)
      Object.assign(parent, scaleFood(parent, grams / parent.estimatedEatenGrams))
    item.estimatedEatenGrams = grams == null ? null : round2(grams)
  }
  if (op.nutrition)
    item.nutritionPer100g = derivePer100g(
      intakeNutrition(op.nutrition, item.estimatedEatenGrams),
      item.estimatedEatenGrams,
    )
  if (child?.eaten) parent.eaten = true
  snapshot.foods[ref.foodIndex] = recalculateFoodNutrition(parent, child ? previous : undefined)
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
    if (meal_name) {
      next.name = meal_name
    } else {
      const baseActive = baseSnapshot.foods.filter((item) => !item.isDeleted)
      const nextActive = next.foods.filter((item) => !item.isDeleted)
      if (
        baseActive.length === 1 &&
        nextActive.length === 1 &&
        baseSnapshot.name === baseActive[0].name &&
        nextActive[0].name !== baseSnapshot.name
      ) {
        next.name = nextActive[0].name
      }
    }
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
