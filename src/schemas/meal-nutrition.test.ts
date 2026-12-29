/**
 * [INPUT]: 使用营养快照校验、编辑契约和营养合计函数。
 * [OUTPUT]: 验证营养边界、标识唯一性、摄入克重和合计规则。
 * [POS]: 在仓储测试前验证服务端营养契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  applyManualEdits,
  computeMealNutritionTotals,
  manualEditMealNutritionSchema,
  mealEditResponsePayloadSchema,
  mealNutritionSnapshotSchema,
  scalePer100g,
} from './meal-nutrition.js'

const unknown = { energyKcal: null, proteinG: null, fatG: null, carbsG: null, fiberG: null }
const zero = { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 }
const ingredient = {
  id: randomUUID(),
  name: '鸡蛋',
  category: null,
  emoji: null,
  estimatedRetainedGrams: 50,
  estimatedEatenGrams: 25,
  eaten: true,
  isDeleted: false,
  nutritionPer100g: { proteinG: null, carbsG: null, fiberG: null, fatG: null },
  nutrition: unknown,
  assumption: null,
}
const food = {
  id: randomUUID(),
  residualNutrition: { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 },
  nutritionPer100g: ingredient.nutritionPer100g,
  name: '蒸鸡蛋',
  emoji: null,
  quantityText: '半份',
  estimatedGrams: 50,
  estimatedEatenGrams: 25,
  eaten: true,
  isDeleted: false,
  nutrition: { ...unknown, energyKcal: 35.111, proteinG: 3.12, carbsG: 0.24, fiberG: 0 },
  assumption: null,
  ingredients: [ingredient],
}
const snapshot = { name: '早餐', foods: [food] }

test('营养快照接受未知营养与零克重，食材角色默认为 main', () => {
  const parsed = mealNutritionSnapshotSchema.parse({
    ...snapshot,
    foods: [
      {
        ...food,
        eaten: false,
        estimatedEatenGrams: 0,
        ingredients: [{ ...ingredient, eaten: false, estimatedEatenGrams: 0 }],
      },
    ],
  })
  assert.equal(parsed.foods[0].ingredients[0].role, 'main')
  assert.deepEqual(parsed.foods[0].ingredients[0].nutrition, unknown)
})

test('营养快照拒绝空名称、无效克重、无效营养', () => {
  assert.equal(mealNutritionSnapshotSchema.safeParse({ ...snapshot, name: ' ' }).success, false)
  for (const item of [
    { ...food, name: ' ' },
    { ...food, estimatedGrams: -1 },
    { ...food, estimatedEatenGrams: Infinity },

    { ...food, nutrition: { ...food.nutrition, proteinG: NaN } },
    { ...food, nutrition: { ...food.nutrition, fatG: -0.1 } },
    { ...food, nutrition: { ...food.nutrition, fiberG: -0.25 } },
    { ...food, ingredients: [{ ...ingredient, estimatedRetainedGrams: Infinity }] },

    { ...food, ingredients: [{ ...ingredient, nutrition: { ...unknown, carbsG: 1, fiberG: -2 } }] },
  ]) {
    assert.equal(mealNutritionSnapshotSchema.safeParse({ ...snapshot, foods: [item] }).success, false)
  }
})

test('食物和食材 UUID 在快照内全局唯一，大小写视为同一标识', () => {
  for (const foods of [
    [food, { ...food, id: food.id.toUpperCase(), ingredients: [] }],
    [{ ...food, ingredients: [{ ...ingredient, id: food.id }] }],
    [food, { ...food, id: randomUUID() }],
  ]) {
    const parsed = mealNutritionSnapshotSchema.safeParse({ ...snapshot, foods })
    assert.equal(parsed.success, false)
    assert.match(parsed.error.issues[0].message, /唯一/)
  }
})

test('合计只统计未删除且已食用的食物，按营养项求和并保留两位小数', () => {
  const totals = (foods: unknown[]) =>
    computeMealNutritionTotals(mealNutritionSnapshotSchema.parse({ ...snapshot, foods }))

  assert.deepEqual(totals([]), zero)
  assert.deepEqual(totals([{ ...food, isDeleted: true }]), zero)
  assert.deepEqual(totals([{ ...food, nutrition: unknown }]), unknown)
  assert.deepEqual(
    totals([
      { ...food, ingredients: [{ ...ingredient, nutrition: { ...unknown, energyKcal: 99 } }] },
      { ...food, id: randomUUID(), ingredients: [], nutrition: { ...unknown, energyKcal: 0.019, fiberG: 1 } },
      { ...food, id: randomUUID(), ingredients: [], isDeleted: true },
      { ...food, id: randomUUID(), ingredients: [], eaten: false, estimatedEatenGrams: 0 },
    ]),
    { energyKcal: 35.13, proteinG: 3.12, fatG: null, carbsG: 0.24, fiberG: 1 },
  )
})

test('编辑响应校验变更标识、状态与展示文案', () => {
  const change = {
    foodId: food.id,
    ingredientId: null,
    before: '一份',
    after: '半份',
    displayText: '减为半份',
    status: 'modify',
  }
  const result = { changes: [change], unresolved: [] }
  assert.deepEqual(mealEditResponsePayloadSchema.parse(result), result)
  assert.deepEqual(mealEditResponsePayloadSchema.parse({ ...result, summary: '忽略' }), result)
  assert.ok(!Object.hasOwn(mealNutritionSnapshotSchema.parse({ ...snapshot, summary: '忽略' }), 'summary'))
  for (const overrides of [{ foodId: 'bad' }, { status: 'failed' }, { displayText: ' ' }]) {
    assert.equal(
      mealEditResponsePayloadSchema.safeParse({ ...result, changes: [{ ...change, ...overrides }] }).success,
      false,
    )
  }
})

test('每 100g 换算保留未知值，酒精计入热量，包装标签优先', () => {
  const basis = { proteinG: 2, carbsG: 3, fatG: 1, fiberG: null, alcoholG: 4 }
  assert.deepEqual(scalePer100g(basis, 50), {
    proteinG: 1,
    carbsG: 1.5,
    fatG: 0.5,
    fiberG: null,
    alcoholG: 2,
    energyKcal: 28.5,
  })
  assert.equal(scalePer100g({ ...basis, labelKcalPer100G: 101.25 }, 50).energyKcal, 50.63)
  assert.deepEqual(scalePer100g(basis, null), unknown)
})

test('全部食材未吃时保留克重和基底，恢复后仍按原克重计算', () => {
  const basis = { proteinG: 10, fatG: 2, carbsG: 0, fiberG: 0 }
  const base = mealNutritionSnapshotSchema.parse({
    name: '早餐',
    foods: [
      {
        ...food,
        estimatedEatenGrams: 50,
        nutritionPer100g: { ...basis, fatG: 4 },
        residualNutrition: { proteinG: 0, fatG: 1, carbsG: 0, fiberG: 0 },
        nutrition: scalePer100g({ ...basis, fatG: 4 }, 50),
        ingredients: [
          { ...ingredient, estimatedEatenGrams: 50, nutritionPer100g: basis, nutrition: scalePer100g(basis, 50) },
        ],
      },
    ],
  })
  const target = { foodId: food.id, ingredientId: ingredient.id }
  const off = applyManualEdits(base, [{ ...target, eaten: false }])
  assert.equal(off.foods[0].eaten, false)
  assert.deepEqual(off.foods[0].nutrition, base.foods[0].nutrition)
  assert.deepEqual(off.foods[0].ingredients[0], { ...base.foods[0].ingredients[0], eaten: false })
  assert.deepEqual(computeMealNutritionTotals(off), zero)
  assert.deepEqual(applyManualEdits(off, [{ ...target, eaten: true }]), base)
})

test('手动编辑归一化克重和 UUID，拒绝重复目标、越界和客户端营养数据', () => {
  const input = { clientRequestId: randomUUID(), baseSnapshotId: randomUUID() }
  const edit = { foodId: food.id, eaten: true }
  const parse = (edits: unknown[]) => manualEditMealNutritionSchema.parse({ ...input, edits }).edits
  assert.deepEqual(parse([{ ...edit, estimatedEatenGrams: 0 }]), [{ ...edit, eaten: false, estimatedEatenGrams: 0 }])
  assert.equal(parse([{ ...edit, estimatedEatenGrams: 10.126 }])[0].estimatedEatenGrams, 10.13)
  assert.equal(parse([{ ...edit, estimatedEatenGrams: 50000 }])[0].estimatedEatenGrams, 50000)
  assert.throws(() => parse([edit, { ...edit, foodId: food.id.toUpperCase(), ingredientId: null }]))
  assert.throws(() => parse([{ ...edit, nutrition: zero }]))
  assert.throws(() => parse([]))
  assert.throws(() => parse(Array.from({ length: 33 }, () => ({ ...edit, foodId: randomUUID() }))))
  for (const estimatedEatenGrams of [-1, 50000.01, Infinity, NaN])
    assert.throws(() => parse([{ ...edit, estimatedEatenGrams }]))
})

test('整菜恢复时仅在活跃食材全部未吃时恢复各项，零克重回填保留量', () => {
  const basis = { proteinG: 10, fatG: 0, carbsG: 0, fiberG: 0 }
  const part = {
    ...ingredient,
    eaten: false,
    nutritionPer100g: basis,
    estimatedRetainedGrams: 25,
    nutrition: scalePer100g(basis, 25),
  }
  const second = { ...part, id: randomUUID(), estimatedEatenGrams: 0, nutrition: scalePer100g(basis, 0) }
  const deleted = { ...part, id: randomUUID(), isDeleted: true }
  const base = mealNutritionSnapshotSchema.parse({
    name: '早餐',
    foods: [{ ...food, estimatedGrams: 75, eaten: false, ingredients: [part, second, deleted] }],
  })
  const restore = { foodId: food.id, eaten: true }
  const [result] = applyManualEdits(base, [restore]).foods
  assert.equal(result.eaten, true)
  assert.deepEqual(
    result.ingredients.map((i) => [i.eaten, i.estimatedEatenGrams]),
    [
      [true, 25],
      [true, 25],
      [false, 25],
    ],
  )
  assert.deepEqual(result.ingredients[2], base.foods[0].ingredients[2])
  assert.equal(result.estimatedEatenGrams, 50)
  assert.equal(result.nutrition.energyKcal, 20)
  const [scaled] = applyManualEdits(base, [{ ...restore, estimatedEatenGrams: 100 }]).foods
  assert.equal(scaled.nutrition.energyKcal, 40)
  const partial = applyManualEdits(base, [{ ...restore, ingredientId: part.id }])
  const off = applyManualEdits(partial, [{ ...restore, eaten: false }])
  assert.deepEqual(applyManualEdits(off, [restore]), partial)
})
