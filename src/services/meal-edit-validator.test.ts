/**
 * [INPUT]: 使用食记模板字段、基准营养快照和编辑模型响应。
 * [OUTPUT]: 验证归一化、ID 不变式和变更声明审计。
 * [POS]: 覆盖 Worker 接收食记编辑模型结果的边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toMealEditPromptSnapshot } from '../prompts/ai-prompts.js'
import type { MealEditResponsePayload, MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import { validateMealEditOutput } from './meal-edit-validator.js'

const foodId = 'aaaaaaaa-0000-4000-8000-000000000001'
const ingredientId = 'aaaaaaaa-0000-4000-8000-000000000002'
const anotherIngredientId = 'aaaaaaaa-0000-4000-8000-000000000003'
const anotherFoodId = 'aaaaaaaa-0000-4000-8000-000000000004'
const newFoodId = 'aaaaaaaa-0000-4000-8000-000000000005'
const newIngredientId = 'aaaaaaaa-0000-4000-8000-000000000006'
const unknownNutrition = { energyKcal: null, proteinG: null, fatG: null, carbsG: null, fiberG: null }
const zeroNutrition = { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 }

function makeSnapshot(): MealNutritionSnapshot {
  const item = {
    nutritionPer100g: { proteinG: null, carbsG: null, fiberG: null, fatG: null },
    emoji: null,
    estimatedEatenGrams: 100,
    eaten: true,
    isDeleted: false,
    assumption: null,
  }
  const food = {
    ...item,
    residualNutrition: { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 },
    nutritionPer100g: { proteinG: 8, fatG: 8, carbsG: 6, fiberG: 1 },
    quantityText: '1份',
    estimatedGrams: 100,
    nutrition: { energyKcal: 128, proteinG: 8, fatG: 8, carbsG: 6, fiberG: 1 },
  }
  return {
    name: '午餐',
    foods: [
      {
        ...food,
        id: foodId,
        name: '炒蛋',
        ingredients: [
          {
            ...item,
            id: ingredientId,
            name: '鸡蛋',
            category: null,
            role: 'main',
            estimatedRetainedGrams: 90,
            nutrition: unknownNutrition,
          },
          {
            ...item,
            id: anotherIngredientId,
            name: '油',
            category: null,
            role: 'seasoning',
            estimatedRetainedGrams: 10,
            nutrition: unknownNutrition,
          },
        ],
      },
      { ...food, id: anotherFoodId, name: '米饭', ingredients: [] },
    ],
  }
}

type ChangeStatus = MealEditResponsePayload['changes'][number]['status']
function change(status: ChangeStatus = 'modify', food: string = foodId, ingredient: string | null = null) {
  return {
    food_id: food,
    ingredient_id: ingredient,
    status,
    before: status === 'add' ? null : '原记录',
    after: '更新后',
    display_text: ' 已处理 ',
  }
}

function reply(base: MealNutritionSnapshot, changes: ReturnType<typeof change>[] = []) {
  return {
    snapshot: toMealEditPromptSnapshot(base),
    changes,
    unresolved: [' 其他食物也没有吃吗？ ', '   '],
  }
}

function invalid(raw: unknown, base: MealNutritionSnapshot) {
  assert.throws(() => validateMealEditOutput(raw, base), { message: 'AI_OUTPUT_INVALID' })
}

test('无关输入返回空的未解决事项', () => {
  const base = makeSnapshot()
  const result = validateMealEditOutput(
    {
      ...reply(base, [change('keep', foodId.toUpperCase(), ingredientId.toUpperCase())]),
      snapshot: null,
      unresolved: [],
    },
    base,
  )
  assert.deepEqual(result, {
    snapshot: null,
    response: {
      unresolved: [],
      changes: [],
    },
  })
})

test('模糊意图保留一条裁剪后的操作建议', () => {
  const base = makeSnapshot()
  const suggestion = '请说明具体没有吃哪道菜或食材' + '补'.repeat(40)
  for (const snapshot of [null, toMealEditPromptSnapshot(base)]) {
    const result = validateMealEditOutput(
      { snapshot, changes: [], unresolved: ['  ', ` ${suggestion} `, '请说明食用量'] },
      base,
    )
    assert.deepEqual(result, {
      snapshot: null,
      response: { changes: [], unresolved: [Array.from(suggestion).slice(0, 40).join('')] },
    })
  }
})

test('拒绝缺少必填字段或不合契约的顶层响应', () => {
  const base = makeSnapshot()
  const valid = reply(base)
  for (const raw of [
    null,
    'not JSON',
    { ...valid, snapshot: undefined },
    { ...valid, snapshot: [] },
    { ...valid, unresolved: null },
    { ...valid, unresolved: [1] },
    { ...valid, changes: null },
    { ...valid, changes: {} },
  ])
    invalid(raw, base)
})

test('拒绝无效声明、大小写重复目标与空快照实质修改', () => {
  const base = makeSnapshot()
  const keep = change('keep')
  const invalidChanges = [
    [{ ...keep, food_id: 'invalid' }],
    [{ ...keep, ingredient_id: 'invalid' }],
    [{ ...keep, ingredient_id: undefined }],
    [{ ...keep, status: 'update' }],
    [{ ...keep, before: null }],
    [{ ...keep, before: undefined }],
    [{ ...keep, after: 5 }],
    [{ ...keep, display_text: '  ' }],
    [keep, { ...keep, food_id: foodId.toUpperCase() }],
    [change('keep', foodId, ingredientId), change('keep', foodId.toUpperCase(), ingredientId.toUpperCase())],
    [change('keep', newFoodId)],
    [change('keep', foodId, newIngredientId)],
    [change('keep', anotherFoodId, ingredientId)],
    [change('modify')],
    [change('delete')],
    [change('add', newFoodId)],
  ]
  for (const changes of invalidChanges) invalid({ ...reply(base), snapshot: null, changes }, base)
})

test('归一化不变的快照', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change('keep'), change('keep', foodId, anotherIngredientId)])
  assert.equal(validateMealEditOutput(raw, base).snapshot, null)
  assert.equal(validateMealEditOutput(raw, base).snapshot, null)
})

test('纯改名保留食物，忽略模型为餐名添加的食物级变更', () => {
  const base = makeSnapshot()
  const raw = reply(base)
  raw.snapshot.name = '  今日午餐  '
  const expected = { ...base, name: '今日午餐' }
  assert.deepEqual(validateMealEditOutput(raw, base).snapshot, expected)
  raw.changes = [{ ...change(), before: base.name, after: expected.name }]
  const result = validateMealEditOutput(raw, base)
  assert.deepEqual(result.snapshot, expected)
  assert.deepEqual(result.response.changes, [])
})

test('修改食物和食材时清理数量后缀并恢复遗漏的成品克重', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change(), change('modify', foodId, ingredientId)])
  const food = raw.snapshot.foods[0]
  food.estimated_grams = null
  food.estimated_eaten_grams = 45
  food.nutrition.protein_g = 4
  food.quantity_text = ' 半份炒蛋 '
  food.ingredients[0].estimated_eaten_grams = 40
  const result = validateMealEditOutput(raw, base)
  assert.deepEqual(result.snapshot?.foods[0], {
    ...base.foods[0],
    estimatedEatenGrams: 45,
    quantityText: '半份',
    nutrition: { ...base.foods[0].nutrition, energyKcal: 112, proteinG: 4 },
    ingredients: [{ ...base.foods[0].ingredients[0], estimatedEatenGrams: 40 }, base.foods[0].ingredients[1]],
  })
  assert.deepEqual(result.snapshot?.foods[1], base.foods[1])
  assert.equal(base.foods[0].estimatedEatenGrams, 100)
})

test('原有 UUID 保留大小写，食材级修改保持原食物字段', () => {
  const base = makeSnapshot()
  base.foods[0].id = foodId.toUpperCase()
  base.foods[0].ingredients[0].id = ingredientId.toUpperCase()
  const raw = reply(base, [change('modify', foodId, ingredientId)])
  const food = raw.snapshot.foods[0]
  food.id = foodId
  food.ingredients[0].id = ingredientId
  food.ingredients[0].estimated_eaten_grams = 20
  const result = validateMealEditOutput(raw, base)
  assert.equal(result.snapshot?.foods[0].id, foodId.toUpperCase())
  assert.equal(result.snapshot?.foods[0].ingredients[0].id, ingredientId.toUpperCase())
  assert.equal(result.response.changes[0].foodId, foodId.toUpperCase())
  assert.equal(result.response.changes[0].ingredientId, ingredientId.toUpperCase())
})

test('拒绝未声明食物的名称、克重、营养和食用状态变化', () => {
  const base = makeSnapshot()
  for (const fields of [
    { name: '面条' },
    { estimated_grams: 90 },
    { estimated_eaten_grams: 90 },
    { nutrition: { ...reply(base).snapshot.foods[0].nutrition, protein_g: 90 } },
    { eaten: false },
    { quantity_text: '2份' },
    { is_deleted: true },
    { assumption: '其他依据' },
  ]) {
    const raw = reply(base, [change('modify', foodId, ingredientId)])
    raw.snapshot.foods[0].ingredients[0].estimated_eaten_grams = 45
    Object.assign(raw.snapshot.foods[0], fields)
    invalid(raw, base)
  }
  const raw = reply(base, [change()])
  raw.snapshot.foods[0].estimated_eaten_grams = 45
  raw.snapshot.foods[1].name = '无关修改'
  invalid(raw, base)
})

test('拒绝未声明食材、标为 keep 的食物和食材被静默改写', () => {
  const base = makeSnapshot()
  for (const fields of [
    { name: '鸭蛋' },
    { estimated_retained_grams: 50 },
    { estimated_eaten_grams: 45 },
    { role: 'supporting' },
    { eaten: false },
    { is_deleted: true },
    { assumption: '其他依据' },
    { nutrition: { ...reply(base).snapshot.foods[0].ingredients[0].nutrition, protein_g: 90 } },
  ]) {
    const raw = reply(base, [change()])
    raw.snapshot.foods[0].estimated_eaten_grams = 45
    Object.assign(raw.snapshot.foods[0].ingredients[0], fields)
    invalid(raw, base)
    raw.changes.push(change('keep', foodId, ingredientId))
    invalid(raw, base)
  }
  const raw = reply(base, [change('keep'), change('modify', foodId, ingredientId)])
  raw.snapshot.foods[0].ingredients[0].estimated_eaten_grams = 45
  invalid(raw, base)
})

test('整道未食用归零摄入，保留食材原估算说明和历史软删食材', () => {
  const base = makeSnapshot()
  base.foods[0].ingredients[0].assumption = null
  base.foods[0].ingredients[1].isDeleted = true
  const raw = reply(base, [change()])
  raw.snapshot.foods[0].eaten = false
  raw.snapshot.foods[0].ingredients[0].assumption = '按未食用归零'
  const result = validateMealEditOutput(raw, base)
  assert.deepEqual(result.snapshot?.foods[0], {
    ...base.foods[0],
    eaten: false,
    estimatedEatenGrams: 0,
    nutrition: zeroNutrition,
    ingredients: [
      { ...base.foods[0].ingredients[0], eaten: false, estimatedEatenGrams: 0, nutrition: zeroNutrition },
      base.foods[0].ingredients[1],
    ],
  })
  raw.snapshot.foods[0].ingredients[0].estimated_retained_grams = 999
  invalid(raw, base)
})

test('仅食材未食用时归零食材克重和五项营养', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change('modify', foodId, ingredientId)])
  raw.snapshot.foods[0].ingredients[0].eaten = false
  const result = validateMealEditOutput(raw, base)
  assert.deepEqual(result.snapshot?.foods[0].ingredients[0], {
    ...base.foods[0].ingredients[0],
    eaten: false,
    estimatedEatenGrams: 0,
    nutrition: zeroNutrition,
  })
  assert.deepEqual(result.snapshot?.foods[0].nutrition, base.foods[0].nutrition)
})

test('删除食物自动软删食材且保留删除前数据', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change('delete')])
  raw.snapshot.foods[0].is_deleted = true
  const result = validateMealEditOutput(raw, base)
  assert.deepEqual(result.snapshot?.foods[0], {
    ...base.foods[0],
    isDeleted: true,
    ingredients: base.foods[0].ingredients.map((item) => ({ ...item, isDeleted: true })),
  })
  raw.snapshot.foods[0].ingredients[0].name = '静默篡改'
  invalid(raw, base)
  raw.changes.push(change('delete', foodId, ingredientId))
  invalid(raw, base)
  raw.snapshot.foods[0].ingredients[0].name = '鸡蛋'
  raw.snapshot.foods[0].estimated_eaten_grams = 0
  invalid(raw, base)
})

test('删除单个食材且保留原有食物', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change('delete', foodId, ingredientId)])
  raw.snapshot.foods[0].ingredients[0].is_deleted = true
  assert.equal(validateMealEditOutput(raw, base).snapshot?.foods[0].ingredients[0].isDeleted, true)
  assert.equal(validateMealEditOutput(raw, base).snapshot?.foods[0].isDeleted, false)
})

test('新增食物自带食材，已有食物新增食材需要声明', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change('add', newFoodId)])
  const copy = structuredClone(raw.snapshot.foods[0])
  copy.id = newFoodId
  copy.ingredients = [{ ...copy.ingredients[0], id: newIngredientId }]
  raw.snapshot.foods.splice(1, 0, copy)
  assert.deepEqual(
    validateMealEditOutput(raw, base).snapshot?.foods.map(({ id }) => id),
    [foodId, newFoodId, anotherFoodId],
  )
  raw.changes = []
  invalid(raw, base)

  const addedIngredient = reply(base)
  addedIngredient.snapshot.foods[0].ingredients.push(copy.ingredients[0])
  invalid(addedIngredient, base)
  addedIngredient.changes.push(change('add', foodId, newIngredientId))
  assert.equal(validateMealEditOutput(addedIngredient, base).snapshot?.foods[0].ingredients.length, 3)
  addedIngredient.snapshot.foods[0].ingredients[2].is_deleted = true
  invalid(addedIngredient, base)
})

test('拒绝新增复合食物缺少角色、包含软删食材或复用已有 UUID', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change('add', newFoodId)])
  const food = structuredClone(raw.snapshot.foods[0])
  food.id = newFoodId
  const ingredient = { ...food.ingredients[0], id: newIngredientId }
  food.ingredients = [ingredient]
  raw.snapshot.foods.push(food)
  for (const fields of [
    { role: undefined },
    { role: 'side' },
    { is_deleted: true },
    { id: foodId.toUpperCase() },
    { id: ingredientId.toUpperCase() },
  ]) {
    food.ingredients[0] = { ...ingredient }
    Object.assign(food.ingredients[0], fields)
    invalid(raw, base)
  }
})

test('拒绝物理删除、食物重排、食材移动或合并重复 ID', () => {
  const base = makeSnapshot()
  const removed = reply(base, [change('delete')])
  removed.snapshot.foods.shift()
  invalid(removed, base)

  const reordered = reply(base)
  reordered.snapshot.foods.reverse()
  invalid(reordered, base)

  const withoutIngredient = reply(base, [change('delete', foodId, ingredientId)])
  const [ingredient] = withoutIngredient.snapshot.foods[0].ingredients.splice(0, 1)
  invalid(withoutIngredient, base)
  withoutIngredient.snapshot.foods[1].ingredients.push(ingredient)
  invalid(withoutIngredient, base)

  const duplicate = reply(base, [change('add', newFoodId)])
  duplicate.snapshot.foods.push({ ...duplicate.snapshot.foods[1], id: foodId.toUpperCase() })
  invalid(duplicate, base)
})

test('拒绝以食材重排冒充实质修改', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change('keep', foodId, ingredientId)])
  raw.snapshot.foods[0].ingredients.reverse()
  invalid(raw, base)
  raw.changes = [change()]
  invalid(raw, base)
})

test('拒绝对不存在目标的变更声明与不符合实际差异的状态', () => {
  const base = makeSnapshot()
  for (const untrue of [
    change('add'),
    change('delete'),
    change(),
    change('keep', newFoodId),
    change('add', foodId, ingredientId),
    change('delete', foodId, ingredientId),
    change('modify', foodId, ingredientId),
    change('keep', foodId, newIngredientId),
    change('modify', anotherFoodId, ingredientId),
  ])
    invalid(reply(base, [untrue]), base)

  const deleted = makeSnapshot()
  deleted.foods[0].isDeleted = true
  deleted.foods[0].ingredients.forEach((item) => {
    item.isDeleted = true
  })
  const resurrected = reply(deleted, [change()])
  resurrected.snapshot.foods[0].is_deleted = false
  invalid(resurrected, deleted)
  resurrected.snapshot.foods[0].is_deleted = true
  resurrected.snapshot.foods[0].name = '修改历史食物'
  invalid(resurrected, deleted)
})

test('拒绝空名称、非法营养和非法克重，兼容省略的未知食材营养字段', () => {
  const base = makeSnapshot()
  const raw = reply(base, [change()])
  for (const fields of [
    { name: '  ' },
    { estimated_grams: -1 },
    { estimated_eaten_grams: Infinity },
    { nutrition: { ...raw.snapshot.foods[0].nutrition, protein_g: NaN } },
    { nutrition: { ...raw.snapshot.foods[0].nutrition, fat_g: -1 } },
    { nutrition: { ...raw.snapshot.foods[0].nutrition, fiber_g: -1, carbs_g: 1 } },
  ]) {
    const invalidRaw = structuredClone(raw)
    Object.assign(invalidRaw.snapshot.foods[0], fields)
    invalid(invalidRaw, base)
  }
  raw.snapshot.foods[0].estimated_eaten_grams = 80
  Object.assign(raw.snapshot.foods[0].ingredients[0], { nutrition: {}, assumption: undefined })
  assert.deepEqual(validateMealEditOutput(raw, base).snapshot?.foods[0].ingredients[0].nutrition, unknownNutrition)
})

test('修改带标签食物份量时使用原始标签，忽略模型热量', () => {
  const base = makeSnapshot()
  Object.assign(base.foods[0].nutrition, { labelKcalPer100G: 150, energyKcal: 150 })
  const raw = reply(base, [change()])
  raw.snapshot.foods[0].estimated_eaten_grams = 50
  Object.assign(raw.snapshot.foods[0].nutrition, { energy_kcal: 900, label_per_100g: { value: 800, unit: 'kcal' } })
  assert.equal(validateMealEditOutput(raw, base).snapshot?.foods[0].nutrition.energyKcal, 75)
})

test('语音可从未识别照片新增首个食物并由程序计算热量', () => {
  const food = toMealEditPromptSnapshot(makeSnapshot()).foods[1]
  const result = validateMealEditOutput(
    {
      snapshot: { name: food.name, foods: [food] },
      changes: [
        {
          food_id: food.id,
          ingredient_id: null,
          before: null,
          after: food.name,
          display_text: '已添加米饭',
          status: 'add',
        },
      ],
      unresolved: [],
    },
    { name: '未识别', foods: [], exclusionReason: 'uncertain' },
  )
  assert.equal(result.snapshot?.foods[0].nutrition.energyKcal, 128)
  assert.equal(result.snapshot?.exclusionReason, undefined)
})
