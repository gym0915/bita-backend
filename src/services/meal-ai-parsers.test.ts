/**
 * [INPUT]: 使用 Mock 模型响应、冻结食谱输入和媒体尺寸。
 * [OUTPUT]: 验证营养、坐标、食材和用量顺序边界。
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
const rawNutrition = { energy_kcal: 100, protein_g: 8, fat_g: 2, carbs_g: 6, fiber_g: 1 }
const imageFood = {
  name: '蛋汤',
  category: 'soups',
  cooking_method: 'boil',
  emoji: '🥣',
  serving_g: 150,
  nutrition: rawNutrition,
  quantity: { value: 1, unit: 'bowl', size: 'large' },
  ingredients: [{ name: '鸡蛋', category: 'eggs', emoji: '🥚', role: 'main', estimated_grams: 40 }],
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
  assert.equal(food.ingredients[0].nutrition.energyKcal, null)
  assert.equal(new Set(snapshot.foods.flatMap((item) => [item.id, ...item.ingredients.map(({ id }) => id)])).size, 4)

  assert.equal(parseMealImageAnalysis({ ...data, edible: false, foods: [] }).snapshot, null)
  assert.throws(() => parseMealImageAnalysis({ ...data, edible: false }))
  assert.throws(() => parseMealImageAnalysis({ ...data, foods: [] }))
  assert.throws(() => parseMealImageAnalysis({ ...data, foods: Array(9).fill(imageFood) }))
  for (const changes of [
    { category: 'unknown' },
    { cooking_method: 'unknown' },
    { serving_g: -1 },
    { nutrition: { ...rawNutrition, fiber_g: 7 } },
    { quantity: { value: 1, unit: 'ge', size: 'large' } },
    { ingredients: [{ ...imageFood.ingredients[0], category: 'unknown' }] },
  ])
    assert.throws(() => parseMealImageAnalysis({ ...data, foods: [{ ...imageFood, ...changes }] }))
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

test('食谱校验食材和用量 ID 顺序，保留已知克重与营养', async () => {
  const ingredients = ['鸡蛋', '葱'].map((name) => ({
    id: randomUUID(),
    name,
    amounts: [{ id: randomUUID() }, { id: randomUUID() }],
  }))
  const mealSnapshot = mealInitialInputSchema.parse({
    foods: [
      {
        name: '蛋汤',
        sourceKind: 'recipe',
        category: 'soups',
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
    name: string
    foods: [
      {
        ingredients: { role: string }[]
        ingredient_analysis: {
          ingredient_id: string
          amounts: { amount_id: string; estimated_retained_g: number | null }[]
        }[]
        nutrition: typeof rawNutrition
      },
    ]
  }
  raw.foods[0].ingredient_analysis[0].ingredient_id = ingredients[0].id.toUpperCase()
  raw.foods[0].ingredient_analysis[0].amounts[0].estimated_retained_g = null
  raw.foods[0].ingredients[0].role = 'supporting'
  raw.foods[0].ingredients[1].role = 'seasoning'
  const parsed = parseRecipeNutrition(raw, mealSnapshot)
  assert.deepEqual(
    parsed.foods[0].ingredients.map(({ role }) => role),
    ['supporting', 'seasoning'],
  )
  assert.equal(parsed.foods[0].ingredients[0].id, ingredients[0].id)
  assert.equal(parsed.foods[0].ingredients[0].estimatedRetainedGrams, 30)
  assert.equal(parsed.foods[0].quantityText, '1份')
  const parse = (change: (value: typeof raw) => void) => {
    const invalid = structuredClone(raw)
    change(invalid)
    assert.throws(() => parseRecipeNutrition(invalid, mealSnapshot))
  }
  parse((result) => {
    result.foods[0].ingredients[0].role = 'invalid'
  })
  parse((result) => {
    result.name = '新名称'
  })
  parse((result) => {
    result.foods[0].ingredient_analysis.reverse()
  })
  parse((result) => {
    result.foods[0].ingredient_analysis[0].ingredient_id = randomUUID()
  })
  parse((result) => {
    result.foods[0].ingredient_analysis[0].amounts.reverse()
  })
  parse((result) => {
    result.foods[0].ingredient_analysis[0].amounts[0].amount_id = randomUUID()
  })
  parse((result) => {
    result.foods[0].nutrition.fiber_g = 999
  })
  parse((result) => {
    result.foods[0].nutrition.protein_g = -1
  })
})
