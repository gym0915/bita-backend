/**
 * [INPUT]: 使用食记短编号、营养快照和模型指令。
 * [OUTPUT]: 验证修改范围、摄入营养和终态记录。
 * [POS]: 覆盖 Worker 写入前的食记指令执行。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { buildMealEditPromptContext } from '../prompts/ai-prompts.js'
import type { MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import { applyMealEditPatch } from './meal-edit-patch.js'
import { MealEditValidationError } from './meal-edit-validator.js'

const macros = { protein_g: 2, fat_g: 1, carbs_g: 4, fiber_g: 1 }
function fixture(): MealNutritionSnapshot {
  const item = {
    emoji: null,
    assumption: null,
    eaten: true,
    isDeleted: false,
    estimatedEatenGrams: 20,
    nutritionPer100g: { proteinG: 10, fatG: 5, carbsG: 20, fiberG: 5 },
    nutrition: { proteinG: 2, fatG: 1, carbsG: 4, fiberG: 1, energyKcal: 33 },
  }
  const child = {
    ...item,
    id: randomUUID(),
    name: '白菜',
    category: null,
    role: 'main' as const,
    estimatedRetainedGrams: 40,
  }
  const food = {
    ...item,
    id: randomUUID(),
    name: '辣白菜',
    quantityText: '一份',
    estimatedGrams: 200,
    residualNutrition: { proteinG: 8, fatG: 4, carbsG: 16, fiberG: 4 },
    estimatedEatenGrams: 100,
    nutrition: { proteinG: 10, fatG: 5, carbsG: 20, fiberG: 5, energyKcal: 165 },
    ingredients: [{ ...child, id: randomUUID(), isDeleted: true }, child],
  }
  return { name: '午餐', foods: [{ ...food, id: randomUUID(), isDeleted: true, ingredients: [] }, food] }
}
function apply(base: MealNutritionSnapshot, ...ops: unknown[]) {
  return applyMealEditPatch({ ops, unresolved: [] }, base, buildMealEditPromptContext(base).refMap)
}
const ref = { food_ref: 'F1' }
const childRef = { ...ref, ingredient_ref: 'I1' }
test('缩放按摄入量换算标签热量，跳过已删和未吃项', () => {
  const base = fixture()
  const food = base.foods[1]
  food.nutrition.labelKcalPer100G = 122.55
  food.nutritionPer100g = { ...food.nutritionPer100g, labelKcalPer100G: 122.55 }
  food.ingredients.push({ ...food.ingredients[1], id: randomUUID(), eaten: false })
  const original = structuredClone(base)
  const { snapshot, response } = apply(base, { op: 'scale_food', ...ref, target_eaten_grams: 50 })
  assert.ok(snapshot)
  const next = snapshot.foods[1]
  assert.equal(next.estimatedGrams, 200)
  assert.deepEqual(next.residualNutrition, { proteinG: 4, fatG: 2, carbsG: 8, fiberG: 2 })
  assert.deepEqual(next.nutrition, {
    ...food.nutrition,
    proteinG: 5,
    fatG: 2.5,
    carbsG: 10,
    fiberG: 2.5,
    energyKcal: 61.28,
  })
  assert.equal(next.ingredients[1].estimatedEatenGrams, 10)
  assert.equal(next.ingredients[1].estimatedRetainedGrams, 40)
  assert.equal(next.ingredients[1].nutrition.energyKcal, 16.5)
  for (const i of [0, 2]) assert.deepEqual(next.ingredients[i], food.ingredients[i])
  assert.deepEqual(snapshot.foods[0], base.foods[0])
  assert.deepEqual(base, original)
  assert.equal(response.changes.length, 1)
  assert.equal(response.changes[0].ingredientId, null)
})
test('拒绝无效基数、越界编号、原重改写和缺失角色', () => {
  const base = fixture()
  for (const op of [
    { op: 'scale_food', ...ref },
    { op: 'delete_item', food_ref: 'F2' },
    { op: 'rename_item', ...ref, ingredient_ref: 'I2', name: '盐' },
    { op: 'update_item', ...ref, estimated_grams: 1 },
    { op: 'add_ingredient', ...ref, ingredient: { name: '盐', nutrition: macros } },
  ])
    assert.throws(() => apply(base, op), MealEditValidationError)
  for (const value of [0, null]) {
    base.foods[1].estimatedEatenGrams = value
    assert.throws(() => apply(base, { op: 'scale_food', ...ref, ratio: 0.5 }), MealEditValidationError)
  }
})
test('整道删除冻结原值，整道未吃保留成品量，均只记一条', () => {
  const base = fixture()
  for (const op of ['delete_item', 'mark_uneaten']) {
    const { snapshot, response } = apply(base, { op, ...ref })
    assert.ok(snapshot)
    const food = snapshot.foods[1]
    assert.equal(response.changes.length, 1)
    assert.equal(response.changes[0].status, op === 'delete_item' ? 'delete' : 'modify')
    assert.deepEqual(food.ingredients[0], base.foods[1].ingredients[0])
    if (op === 'delete_item')
      assert.deepEqual(food, {
        ...base.foods[1],
        isDeleted: true,
        ingredients: base.foods[1].ingredients.map((i) => ({ ...i, isDeleted: true })),
      })
    else assert.deepEqual(food, { ...base.foods[1], eaten: false })
  }
})
test('最后一项未吃时保留食材和基底，整菜退出合计', () => {
  const base = fixture()
  const result = apply(base, { op: 'mark_uneaten', ...childRef })
  const food = result.snapshot?.foods[1]
  assert.equal(food?.eaten, false)
  assert.deepEqual(food?.ingredients[1], { ...base.foods[1].ingredients[1], eaten: false })
  assert.deepEqual(food?.residualNutrition, base.foods[1].residualNutrition)
})

test('单食物食记替换或改名时，模型未传 meal_name 也自动联动更新餐名', () => {
  const base = fixture()
  base.name = '辣白菜'
  const replaced = apply(
    base,
    { op: 'delete_item', ...ref },
    {
      op: 'add_food',
      food: {
        name: '牛奶',
        emoji: '🥛',
        quantity_text: '1杯',
        estimated_eaten_grams: 250,
        per_100g: { protein_g: 3.2, fat_g: 3.6, carbs_g: 4.8, fiber_g: 0 },
      },
    },
  )
  assert.equal(replaced.snapshot?.name, '牛奶')

  const renamed = apply(base, { op: 'rename_item', ...ref, name: '韩式泡菜' })
  assert.equal(renamed.snapshot?.name, '韩式泡菜')

  const customTitle = fixture()
  customTitle.name = '工作日午餐'
  const keepTitle = apply(customTitle, { op: 'rename_item', ...ref, name: '韩式泡菜' })
  assert.equal(keepTitle.snapshot?.name, '工作日午餐')
})
test('仅改食材克重时按基准重算，显式营养刷新基准', () => {
  const base = fixture()
  const first = apply(base, { op: 'update_item', ...childRef, estimated_eaten_grams: 30 }).snapshot
  assert.equal(first?.foods[1].nutrition.energyKcal, 181.5)
  const changed = apply(base, { op: 'update_item', ...childRef, estimated_eaten_grams: 50, nutrition: macros }).snapshot
  assert.equal(changed?.foods[1].ingredients[1].nutritionPer100g.proteinG, 4)
})
test('同批修改按对象合并，保留原 ID 与成品重', () => {
  const base = fixture()
  const { snapshot, response } = apply(
    base,
    { op: 'rename_item', ...childRef, name: '大白菜' },
    { op: 'update_item', ...childRef, estimated_eaten_grams: 30 },
  )
  assert.ok(snapshot)
  const food = snapshot.foods[1]
  assert.equal(food.ingredients[1].id, base.foods[1].ingredients[1].id)
  assert.equal(food.ingredients[1].estimatedRetainedGrams, 40)
  assert.equal(food.ingredients[1].name, '大白菜')
  assert.equal(food.nutrition.energyKcal, 181.5)
  assert.equal(response.changes.length, 2)
})
test('新增分配唯一 ID，剥离重复名称并计入酒精', () => {
  const ingredient = { name: '米酒', role: 'main', estimated_eaten_grams: 100, per_100g: { ...macros, alcohol_g: 2 } }
  const { snapshot, response } = apply(
    fixture(),
    {
      op: 'add_food',
      food: {
        name: '米酒',
        quantity_text: '1杯米酒',
        estimated_eaten_grams: 100,
        per_100g: ingredient.per_100g,
        ingredients: [ingredient],
      },
    },
    { op: 'add_ingredient', ...ref, ingredient },
  )
  assert.ok(snapshot)
  const food = snapshot.foods[2]
  assert.equal(food.quantityText, '1杯')
  assert.equal(food.nutrition.energyKcal, 47)
  assert.notEqual(food.ingredients[0].id, snapshot.foods[1].ingredients[2].id)
  assert.equal(response.changes.filter((c) => c.status === 'add').length, 2)
})
test('空指令保留追问，同一对象改回原值不写版本', () => {
  const base = fixture()
  const unresolved = ['其他食物呢？']
  assert.deepEqual(
    applyMealEditPatch({ meal_name: '早餐', ops: [], unresolved }, base, buildMealEditPromptContext(base).refMap),
    { snapshot: null, response: { changes: [], unresolved } },
  )
  assert.equal(
    apply(base, { op: 'rename_item', ...ref, name: '白菜' }, { op: 'rename_item', ...ref, name: '辣白菜' }).snapshot,
    null,
  )
})

test('删除覆盖同批缩放，冻结原始摄入数据', () => {
  const base = fixture()
  const { snapshot, response } = apply(base, { op: 'scale_food', ...ref, ratio: 0.5 }, { op: 'delete_item', ...ref })
  assert.deepEqual(snapshot?.foods[1].nutrition, base.foods[1].nutrition)
  assert.equal(snapshot?.foods[1].ingredients[1].estimatedEatenGrams, 20)
  assert.deepEqual(
    response.changes.map((c) => c.status),
    ['delete'],
  )
})
