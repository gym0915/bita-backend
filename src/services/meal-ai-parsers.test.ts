/**
 * [INPUT]: 使用 Mock 模型响应、冻结食谱输入和媒体尺寸。
 * [OUTPUT]: 验证每 100g 换算、基底差值、营养汇总、短序号与 UUID 的位置匹配及坐标边界。
 * [POS]: 覆盖 Worker 落库前的模型输出校验。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { mealInitialInputSchema } from '../schemas/meal.js'
import { parseMealImageAnalysis, parsePlatingRecognition, parseRecipeNutrition } from './meal-ai-parsers.js'
import { createMockAiGenerator } from './mock-ai-generators.js'

const generate = createMockAiGenerator()
const request = { jobId: randomUUID(), userId: randomUUID(), instructions: '', input: '', promptVersion: 'v1' }
const rawNutrition = { protein_g: 8, fat_g: 2, carbs_g: 6, fiber_g: 1 }
const imageFood = {
  name: '蛋汤',
  cooking_method: 'boil',
  emoji: '🥣',
  serving_g: 150,
  nutrition: rawNutrition,
  quantity: { value: 1, unit: 'bowl', size: 'large' },
  ingredients: [
    { name: '鸡蛋', category: 'eggs', emoji: '🥚', role: 'main', estimated_grams: 40, per_100g: rawNutrition },
  ],
}

test('图片产出转换克重、份量、营养和唯一 ID', () => {
  const data = { name: ' 蛋汤 ', edible: true, foods: [imageFood, imageFood] }
  const { snapshot } = parseMealImageAnalysis(data)
  assert.ok(snapshot)
  assert.equal(snapshot.name, '蛋汤')
  const [food] = snapshot.foods
  assert.equal(food.quantityText, '1大碗')
  assert.equal(food.estimatedEatenGrams, 150)
  assert.equal(food.ingredients[0].estimatedRetainedGrams, 40)
  assert.equal(food.ingredients[0].nutrition.energyKcal, 29.6)
  assert.deepEqual(food.residualNutrition, { proteinG: 4.8, fatG: 1.2, carbsG: 3.6, fiberG: 0.6 })
  assert.equal(food.nutritionPer100g.proteinG, 5.33)
  assert.equal(new Set(snapshot.foods.flatMap((item) => [item.id, ...item.ingredients.map(({ id }) => id)])).size, 4)

  assert.equal(parseMealImageAnalysis({ ...data, edible: false, foods: [] }).snapshot, null)
  const excluded = parseMealImageAnalysis({
    name: '钙片',
    edible: false,
    foods: [],
    image_summary: '我看到紫色瓶盖。',
    exclusion_reason: 'supplement',
  })
  assert.equal(excluded.imageSummary, '我看到紫色瓶盖。')
  assert.equal(excluded.exclusionReason, 'supplement')
  assert.throws(() => parseMealImageAnalysis({ ...data, edible: false }))
  assert.throws(() => parseMealImageAnalysis({ ...data, foods: [] }))
  assert.throws(() => parseMealImageAnalysis({ ...data, foods: Array(9).fill(imageFood) }))
  for (const changes of [
    { cooking_method: 'unknown' },
    { serving_g: -1 },
    { ingredients: [{ ...imageFood.ingredients[0], per_100g: undefined }] },
    { nutrition: { ...rawNutrition, fiber_g: -7 } },
    { quantity: { value: 1, unit: 'ge', size: 'large' } },
    { ingredients: [{ ...imageFood.ingredients[0], category: 'unknown' }] },
  ])
    assert.throws(() => parseMealImageAnalysis({ ...data, foods: [{ ...imageFood, ...changes }] }))
})

test('图片保留隐性用油，食材合计超出估值时截断差值，包装食品保留标签', () => {
  const ingredient = imageFood.ingredients[0]
  const { snapshot } = parseMealImageAnalysis({
    name: '午餐',
    edible: true,
    foods: [
      {
        ...imageFood,
        ingredients: [
          ingredient,
          { ...ingredient, name: '豆腐', estimated_grams: 100, per_100g: { ...rawNutrition, fat_g: 0 } },
        ],
      },
      { ...imageFood, ingredients: [], nutrition: { ...rawNutrition, label_per_100g: { value: 418.4, unit: 'kJ' } } },
    ],
  })
  assert.ok(snapshot)
  const [soup, packaged] = snapshot.foods
  assert.deepEqual(soup.residualNutrition, { proteinG: 0, fatG: 1.2, carbsG: 0, fiberG: 0 })
  assert.deepEqual(soup.nutrition, { proteinG: 11.2, fatG: 2, carbsG: 8.4, fiberG: 1.4, energyKcal: 96.4 })
  assert.deepEqual(packaged.residualNutrition, { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 })
  assert.equal(packaged.nutritionPer100g.labelKcalPer100G, 100)
  assert.equal(packaged.nutrition.energyKcal, 150)
})

test('摆盘坐标转换至媒体像素边界，拒绝越界、倒置和类型错误', () => {
  const raw = {
    name: '蛋汤',
    edible: true,
    is_platable: true,
    subject_points: [0, 0, 999, 999],
    negative_points: [[999, 0]],
  }
  const dimensions = { width: 640, height: 480 }
  const parse = (input: unknown) => parsePlatingRecognition(input, dimensions, 'zh-CN')
  const result = parse(raw)
  assert.deepEqual(result.subjectPoints, [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ])
  assert.deepEqual(result.negativePoints, [{ x: 1, y: 0 }])
  assert.deepEqual(result.foregroundCoordinates?.subjectPoints, [
    { x: 0, y: 0 },
    { x: 639, y: 479 },
  ])
  assert.equal(
    parse({ ...raw, is_platable: false, subject_points: null, negative_points: [] }).foregroundCoordinates,
    null,
  )
  for (const changes of [
    { subject_points: [0, 0, 1000, 999] },
    { subject_points: [2, 2, 1, 3] },
    { subject_points: [0, 0, 0, 1] },
    { subject_points: [0.5, 0, 4, 4] },
    { edible: false },
    { is_platable: false },
    { negative_points: [[-1, 3]] },
    { negative_points: Array(7).fill([1, 1]) },
    { name: ' ' },
    { extra: true },
  ])
    assert.throws(() => parse({ ...raw, ...changes }))
})

test('食谱校验食材 ID 顺序，分别汇总已知克重与五项营养', async () => {
  const ingredients = ['鸡蛋', '葱', '盐'].map((name) => ({
    id: randomUUID(),
    name,
    amounts: [{ id: randomUUID() }, { id: randomUUID() }],
  }))
  const mealSnapshot = mealInitialInputSchema.parse({
    foods: [
      {
        name: '蛋汤',
        sourceKind: 'recipe',
        ingredients,
        steps: [],
      },
    ],
  })
  const { content } = await generate({
    ...request,
    jobType: 'recipe_nutrition',
    payload: { mealId: randomUUID(), mealSnapshot },
  })
  const raw = content as {
    foods: [
      {
        ingredients: {
          ingredient_id: string
          role: string
          estimated_retained_g: number | null
          per_100g: { [Key in keyof typeof rawNutrition]: number | null }
        }[]
        assumption: string
      },
    ]
  }
  const items = raw.foods[0].ingredients
  assert.deepEqual(
    items.map((item) => item.ingredient_id),
    ['i1', 'i2', 'i3'],
  )
  const [first, second, third] = items
  first.ingredient_id = 'I1'
  const [mapped] = parseRecipeNutrition(raw, mealSnapshot).foods
  assert.equal(mapped.nutrition.energyKcal, 115.2)
  assert.deepEqual(
    mapped.ingredients.map(({ id }) => id),
    ingredients.map(({ id }) => id),
  )
  first.ingredient_id = ingredients[0].id.toUpperCase()
  first.role = 'supporting'
  first.per_100g = { protein_g: null, fat_g: 2, carbs_g: 5, fiber_g: 1 }
  second.role = 'seasoning'
  second.estimated_retained_g = 40
  second.per_100g = { protein_g: null, fat_g: 3, carbs_g: 4, fiber_g: 0 }
  third.estimated_retained_g = null
  third.per_100g = { protein_g: null, fat_g: null, carbs_g: null, fiber_g: 10 }
  const parsed = parseRecipeNutrition(raw, mealSnapshot)
  assert.equal(parsed.name, '蛋汤')
  assert.deepEqual(
    parsed.foods[0].ingredients.map(({ role }) => role),
    ['supporting', 'seasoning', 'main'],
  )
  assert.equal(parsed.foods[0].ingredients[0].id, ingredients[0].id)
  assert.equal(parsed.foods[0].ingredients[0].name, ingredients[0].name)
  assert.equal(parsed.foods[0].ingredients[0].category, null)
  assert.equal(parsed.foods[0].ingredients[0].estimatedRetainedGrams, 30)
  const [food] = parsed.foods
  assert.equal(food.quantityText, '1份')
  assert.equal(food.estimatedGrams, 70)
  assert.equal(food.estimatedEatenGrams, 70)
  assert.deepEqual(food.nutrition, { energyKcal: null, proteinG: null, fatG: 1.8, carbsG: 3.1, fiberG: 0.3 })

  assert.deepEqual(food.residualNutrition, { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 })
  assert.equal(food.nutritionPer100g.fatG, 2.57)
  const allUnknown = structuredClone(raw)
  for (const item of allUnknown.foods[0].ingredients) {
    item.estimated_retained_g = null
    item.per_100g = { protein_g: null, fat_g: null, carbs_g: null, fiber_g: null }
  }
  const [unknownFood] = parseRecipeNutrition(allUnknown, mealSnapshot).foods
  assert.equal(unknownFood.estimatedGrams, null)
  assert.equal(unknownFood.estimatedEatenGrams, null)
  assert.deepEqual(unknownFood.nutrition, { energyKcal: null, proteinG: null, fatG: null, carbsG: null, fiberG: null })

  allUnknown.foods[0].ingredients[0].estimated_retained_g = 0
  allUnknown.foods[0].ingredients[0].per_100g = { ...rawNutrition, protein_g: 0, fat_g: 0, carbs_g: 0 }
  const [zeroFood] = parseRecipeNutrition(allUnknown, mealSnapshot).foods
  assert.equal(zeroFood.estimatedGrams, 0)
  assert.equal(zeroFood.nutrition.energyKcal, 0)
  const parse = (change: (value: typeof raw) => void) => {
    const invalid = structuredClone(raw)
    change(invalid)
    assert.throws(() => parseRecipeNutrition(invalid, mealSnapshot))
  }
  parse((result) => {
    result.foods[0].ingredients[0].role = 'invalid'
  })
  parse((result) => {
    result.foods[0].ingredients.reverse()
  })
  for (const invalidId of ['i2', 'i99', 'i01', ' i1', '', ingredients[1].id, randomUUID()]) {
    parse((result) => {
      result.foods[0].ingredients[0].ingredient_id = invalidId
    })
  }
  parse((result) => {
    result.foods[0].ingredients.pop()
  })
  parse((result) => {
    result.foods[0].ingredients[0].estimated_retained_g = -1
  })
  parse((result) => {
    result.foods[0].ingredients[0].per_100g.fiber_g = -1
  })
  parse((result) => {
    result.foods[0].ingredients[0].per_100g.protein_g = -1
  })
})

test('图片热量忽略模型算术，标签按份量换算，纤维独立于可利用碳水', () => {
  const read = (extra: Record<string, unknown>) =>
    parseMealImageAnalysis({
      name: '测试',
      edible: true,
      foods: [{ ...imageFood, nutrition: { ...rawNutrition, ...extra } }],
    }).snapshot?.foods[0].nutrition.energyKcal
  assert.equal(read({ energy_kcal: 9999, fiber_g: 10 }), 74)
  assert.equal(read({ alcohol_g: 10 }), 144)
  assert.equal(read({ label_per_100g: { value: 418.4, unit: 'kJ' } }), 150)
  assert.equal(read({ label_per_100g: { value: 90, unit: 'kcal' } }), 135)
})
