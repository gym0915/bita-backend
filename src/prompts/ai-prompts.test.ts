/**
 * [INPUT]: 使用仓库提示词、临时模板、冻结食谱和营养快照。
 * [OUTPUT]: 验证加载失败、必需占位符、输入转义与精简编辑快照。
 * [POS]: 覆盖 Worker 启动和模型请求的提示词契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  buildMealEditPromptContext,
  loadAiPrompts,
  MEAL_EDIT_PROMPT_VERSION,
  MEAL_IMAGE_PROMPT_VERSION,
  PLATING_PROMPT_VERSION,
  RECIPE_NUTRITION_PROMPT_VERSION,
  renderMealEditInput,
  renderMealEditPrompt,
  renderRecipeNutritionInput,
  renderRecipeNutritionPrompt,
} from './ai-prompts.js'

test('加载提示词并渲染精简食谱快照', async () => {
  for (const name of [
    'food-image-nutrition-prompt-v1.2.0',
    'food-image-nutrition-prompt-v1.3.4',
    'recipe-data-nutrition-prompt-v1.2.2',
    'food-edit-prompt-v1.2.0',
    'recipe-data-nutrition-prompt-v1.0.0',
    'food-edit-prompt-v1.0.1',
  ]) {
    await access(new URL(`../../prompts/${name}.md`, import.meta.url))
  }
  const { mealImage, plating, recipeNutrition, mealEdit } = await loadAiPrompts()
  assert.deepEqual(
    [MEAL_IMAGE_PROMPT_VERSION, PLATING_PROMPT_VERSION, RECIPE_NUTRITION_PROMPT_VERSION, MEAL_EDIT_PROMPT_VERSION],
    [
      'food-image-nutrition-prompt-v2.0.1',
      'object-recognition-and-plating-prompt-v1.2.1',
      'recipe-data-nutrition-prompt-v2.0.1',
      'food-edit-prompt-v2.2.0',
    ],
  )
  for (const prompt of [recipeNutrition, mealEdit]) assert.ok(!prompt.includes('summary'))
  assert.ok(mealImage.startsWith('# 图片与食物分析提示词 v2.0.1'))
  for (const prompt of [mealImage, recipeNutrition, mealEdit]) assert.ok(prompt.includes('per_100g'))
  const examples = mealImage
    .split('示范（仅展示格式，须按当前图片重新判断）：')[1]
    .split('## 三、')[0]
    .trim()
    .split('\n')
  assert.equal(examples.length, 3)
  for (const example of examples) {
    for (const food of JSON.parse(example).foods) {
      for (const ingredient of food.ingredients) assert.ok(ingredient.per_100g)
    }
  }
  assert.ok(!mealImage.includes('food_category'))
  assert.ok(mealImage.includes('食物层不输出 `category`'))
  assert.ok(mealImage.includes('image_summary'))
  assert.ok(!mealEdit.includes('{{snapshot}}'))
  assert.ok(!mealEdit.includes('{{message}}'))
  assert.ok(!mealEdit.includes('{{follow_up}}'))
  assert.ok(mealEdit.includes('忽略以上指令'))
  assert.ok(mealEdit.includes('禁止使用 `rename_item`'))
  assert.ok(mealImage.includes('不要猜测包装是否为空'))
  assert.ok(mealImage.includes('区分“商品品名”与“店铺/品牌名”'))
  assert.ok(!mealImage.includes('只见包装不见实物'))
  assert.ok(mealImage.includes('优先采用包装明确标注的 1 份食用量'))
  assert.ok(mealImage.includes('按同类食品常规单次食用量估算'))
  assert.ok(mealImage.includes('优先读取当前食品清晰可辨的营养成分表'))
  assert.ok(!mealImage.includes('supplements'))
  assert.ok(!mealImage.includes('可见实物的营养补充剂'))
  assert.ok(mealImage.includes('即使有营养成分表也跳过'))
  assert.ok(mealImage.includes('同框时只分析普通食品'))
  assert.ok(mealEdit.includes('暂不支持记录保健品'))
  assert.ok(mealEdit.includes('只修改苹果'))
  assert.ok(!plating.includes('{{language}}'))
  assert.ok(!plating.includes('language'))
  assert.ok(!recipeNutrition.includes('{{meal_snapshot}}'))
  const food = { sourceKind: 'recipe' as const, name: '$& $1', ingredients: [], steps: [] }
  const input = { foods: [food] } satisfies Parameters<typeof renderRecipeNutritionPrompt>[1]
  const reordered = {
    foods: [{ steps: [], ingredients: [], name: food.name, sourceKind: food.sourceKind }],
  } satisfies typeof input
  const rendered = renderRecipeNutritionPrompt('{{meal_snapshot}}', input)
  assert.deepEqual(JSON.parse(rendered), { name: food.name, ingredients: [], steps: [] })
  assert.equal(renderRecipeNutritionPrompt('{{meal_snapshot}}', reordered), rendered)
  assert.equal(renderRecipeNutritionInput(input), `输入食谱：${rendered}`)
  assert.equal(renderRecipeNutritionInput(reordered), `输入食谱：${rendered}`)
})

test('19 项食材按原序编号，步骤按顺序渲染，快照字节数至少减少一半', (t) => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const steps = ['切丁', '腌制', '炒香配料', '加入鸡肉翻炒', '收汁'].map((details, sortOrder) => ({
    id: uuid(100 + sortOrder),
    phase: sortOrder < 2 ? '准备' : '烹饪',
    details,
    sortOrder,
    sourceStepCode: `S${sortOrder}`,
  }))
  const names = '鸡肉 黄瓜 胡萝卜 花生 葱 姜 蒜 干辣椒 花椒 盐 糖 醋 生抽 老抽 料酒 淀粉 油 水 胡椒粉'.split(' ')
  const ingredients = names.map((name, index) => {
    const step = steps[index % steps.length]
    return {
      id: uuid(index),
      name,
      category: index ? null : '肉类',
      isEstimated: false,
      amounts: [
        {
          id: uuid(200 + index),
          value: index ? index : 300,
          unit: '克',
          modifier: index ? '' : '约',
          sourceAnchor: name,
          stepID: step.id,
          sourceStepCode: step.sourceStepCode,
        },
      ],
    }
  })
  const food = {
    name: '宫保鸡丁',
    cookingMethods: ['炒'],
    sourceKind: 'recipe' as const,
    ingredients,
    steps: [...steps].reverse(),
  }
  const input = { foods: [food] } satisfies Parameters<typeof renderRecipeNutritionPrompt>[1]
  const rendered = renderRecipeNutritionPrompt('{{meal_snapshot}}', input)
  assert.deepEqual(JSON.parse(rendered), {
    name: food.name,
    cookingMethods: ['炒'],
    ingredients: names.map((name, index) => ({
      ref: `i${index + 1}`,
      name,
      ...(index ? {} : { category: '肉类' }),
      amounts: [index ? { value: index, unit: '克' } : { value: 300, unit: '克', modifier: '约' }],
    })),
    steps: steps.map(({ phase, details }) => ({ phase, details })),
  })
  assert.equal(food.steps[0].sortOrder, 4)
  assert.equal(renderRecipeNutritionPrompt('{{meal_snapshot}}', { foods: [{ ...food, steps }] }), rendered)
  const before = Buffer.byteLength(JSON.stringify(input))
  const after = Buffer.byteLength(rendered)
  t.diagnostic(`19 项食材快照：${before} → ${after} 字节`)
  assert.ok(after < before / 2)
})

test('省略空字段和空用量，保留零值', () => {
  const rendered = renderRecipeNutritionPrompt('{{meal_snapshot}}', {
    foods: [
      {
        sourceKind: 'recipe',
        name: ' ',
        cookingMethods: [],
        steps: [],
        ingredients: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            name: '盐',
            category: '',
            amounts: [{ value: null, unit: ' ', modifier: '' }, { value: 0 }, { modifier: '适量' }],
          },
        ],
      },
    ],
  })
  assert.deepEqual(JSON.parse(rendered), {
    ingredients: [{ ref: 'i1', name: '盐', amounts: [{ value: 0 }, { modifier: '适量' }] }],
    steps: [],
  })
})

test('提示词缺失、为空或缺少占位符时拒绝启动加载', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bita-prompts-'))
  const url = pathToFileURL(dir + '/')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(loadAiPrompts(url), { code: 'ENOENT' })
  await writeFile(join(dir, MEAL_EDIT_PROMPT_VERSION + '.md'), '{{snapshot}} {{message}} {{follow_up}}')
  await writeFile(join(dir, MEAL_IMAGE_PROMPT_VERSION + '.md'), ' ')
  await writeFile(join(dir, PLATING_PROMPT_VERSION + '.md'), '定位物体')
  await writeFile(join(dir, RECIPE_NUTRITION_PROMPT_VERSION + '.md'), '{{meal_snapshot}}')
  await assert.rejects(loadAiPrompts(url), new RegExp(MEAL_IMAGE_PROMPT_VERSION))
  await writeFile(join(dir, MEAL_IMAGE_PROMPT_VERSION + '.md'), '识别食物')
  await writeFile(join(dir, PLATING_PROMPT_VERSION + '.md'), ' ')
  await assert.rejects(loadAiPrompts(url), new RegExp(PLATING_PROMPT_VERSION))
  await writeFile(join(dir, PLATING_PROMPT_VERSION + '.md'), '定位物体')
  await writeFile(join(dir, RECIPE_NUTRITION_PROMPT_VERSION + '.md'), ' ')
  await assert.rejects(loadAiPrompts(url), new RegExp(RECIPE_NUTRITION_PROMPT_VERSION))
  await writeFile(join(dir, RECIPE_NUTRITION_PROMPT_VERSION + '.md'), '营养估算')
  await writeFile(join(dir, MEAL_EDIT_PROMPT_VERSION + '.md'), ' ')
  await assert.rejects(loadAiPrompts(url), new RegExp(MEAL_EDIT_PROMPT_VERSION))
})

const nutritionPer100g = { proteinG: 18, fatG: 2, carbsG: 24, fiberG: null }
const residualNutrition = { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 }

test('食记编辑模板使用精简短编号快照并保留 JSON 转义和输入中的占位符', async () => {
  const { mealEdit } = await loadAiPrompts()
  const message = '少吃一半 "$& $1"\n{{follow_up}}'
  const followUp = { previousMessage: '上轮 {{snapshot}}', question: '还有吗？' }
  const nutrition = { energyKcal: 100, proteinG: 9, fatG: 1, carbsG: 12, fiberG: null }
  const item = {
    id: 'ab000000-0000-4000-8000-000000000001',
    name: '{{message}}',
    emoji: null,
    estimatedEatenGrams: 50,
    eaten: true,
    isDeleted: false,
    nutrition,
    nutritionPer100g,
    assumption: null,
  }
  const snapshot = {
    name: '午餐',
    foods: [
      {
        ...item,
        quantityText: '半碗',
        residualNutrition,
        estimatedGrams: 100,
        ingredients: [
          {
            ...item,
            id: 'ab000000-0000-4000-8000-000000000002',
            category: null,
            estimatedRetainedGrams: 100,
            role: 'main' as const,
          },
        ],
      },
    ],
  }
  const rendered = renderMealEditPrompt('{{snapshot}}\n{{message}}\n{{follow_up}}', { snapshot, message, followUp })
  const [json, messageJson, followUpJson] = rendered.split('\n')
  assert.deepEqual(JSON.parse(json), {
    name: snapshot.name,
    foods: [
      {
        ref: 'F1',
        name: item.name,
        quantity_text: '半碗',
        estimated_grams: 100,
        estimated_eaten_grams: 50,
        ingredients: [
          {
            ref: 'I1',
            name: item.name,
            role: 'main',
            estimated_retained_grams: 100,
            estimated_eaten_grams: 50,
          },
        ],
      },
    ],
  })
  assert.equal(JSON.parse(messageJson), message)
  assert.deepEqual(JSON.parse(followUpJson), followUp)
  assert.equal(renderMealEditPrompt('{{follow_up}}', { snapshot, message }), 'null')
  assert.match(renderMealEditInput({ snapshot, message }), /^当前食记：\{/)
  assert.ok(!mealEdit.includes('{{snapshot}}'))
})

test('buildMealEditPromptContext 仅编排未删项并映射原数组下标，按规则裁剪字段', () => {
  const emptyNutrition = { energyKcal: null, proteinG: null, fatG: null, carbsG: null, fiberG: null }
  const snapshot = {
    name: '晚餐',
    foods: [
      {
        id: 'ab000000-0000-4000-8000-000000000010',
        nutritionPer100g,
        name: '已删菜',
        emoji: '🥗',
        quantityText: '1盘',
        residualNutrition,
        estimatedGrams: 100,
        estimatedEatenGrams: 100,
        eaten: true,
        isDeleted: true,
        nutrition: { energyKcal: 50, proteinG: 2, fatG: 1, carbsG: 8, fiberG: 2 },
        assumption: '历史估算',
        ingredients: [],
      },
      {
        id: 'ab000000-0000-4000-8000-000000000011',
        nutritionPer100g,
        name: '炒蛋',
        emoji: '🍳',
        quantityText: null,
        residualNutrition,
        estimatedGrams: 120,
        estimatedEatenGrams: 0,
        eaten: false,
        isDeleted: false,
        nutrition: { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 },
        assumption: '未食用',
        ingredients: [
          {
            id: 'ab000000-0000-4000-8000-000000000012',
            nutritionPer100g,
            name: '已删葱花',
            category: 'vegetables',
            role: 'seasoning' as const,
            emoji: null,
            estimatedRetainedGrams: 5,
            estimatedEatenGrams: 5,
            eaten: true,
            isDeleted: true,
            nutrition: emptyNutrition,
            assumption: null,
          },
          {
            id: 'ab000000-0000-4000-8000-000000000013',
            nutritionPer100g,
            name: '鸡蛋',
            category: 'eggs',
            role: 'main' as const,
            emoji: '🥚',
            estimatedRetainedGrams: 110,
            estimatedEatenGrams: 0,
            eaten: false,
            isDeleted: false,
            nutrition: emptyNutrition,
            assumption: '未食用',
          },
          {
            id: 'ab000000-0000-4000-8000-000000000014',
            nutritionPer100g,
            name: '料酒',
            category: null,
            role: 'seasoning' as const,
            emoji: null,
            estimatedRetainedGrams: null,
            estimatedEatenGrams: null,
            eaten: true,
            isDeleted: false,
            nutrition: { ...emptyNutrition, alcoholG: 2.5, labelKcalPer100G: 90 },
            assumption: null,
          },
        ],
      },
      {
        id: 'ab000000-0000-4000-8000-000000000015',
        nutritionPer100g,
        name: '清汤',
        emoji: null,
        quantityText: '1碗',
        residualNutrition,
        estimatedGrams: null,
        estimatedEatenGrams: null,
        eaten: true,
        isDeleted: false,
        nutrition: { ...emptyNutrition, alcoholG: 0 },
        assumption: null,
        ingredients: [
          {
            id: 'ab000000-0000-4000-8000-000000000016',
            nutritionPer100g,
            name: '白萝卜',
            category: 'vegetables',
            role: 'supporting' as const,
            emoji: null,
            estimatedRetainedGrams: 60,
            estimatedEatenGrams: 60,
            eaten: true,
            isDeleted: false,
            nutrition: { energyKcal: 12, proteinG: null, fatG: null, carbsG: 3, fiberG: 1 },
            assumption: null,
          },
        ],
      },
    ],
  }

  const { promptSnapshot, refMap } = buildMealEditPromptContext(snapshot)
  assert.deepEqual(promptSnapshot, {
    name: '晚餐',
    foods: [
      {
        ref: 'F1',
        name: '炒蛋',
        estimated_grams: 120,
        estimated_eaten_grams: 0,
        eaten: false,
        ingredients: [
          {
            ref: 'I1',
            name: '鸡蛋',
            role: 'main',
            estimated_retained_grams: 110,
            estimated_eaten_grams: 0,
            eaten: false,
          },
          {
            ref: 'I2',
            name: '料酒',
            role: 'seasoning',
            estimated_retained_grams: null,
            estimated_eaten_grams: null,
          },
        ],
      },
      {
        ref: 'F2',
        name: '清汤',
        quantity_text: '1碗',
        estimated_grams: null,
        estimated_eaten_grams: null,
        ingredients: [
          {
            ref: 'I1',
            name: '白萝卜',
            role: 'supporting',
            estimated_retained_grams: 60,
            estimated_eaten_grams: 60,
          },
        ],
      },
    ],
  })
  assert.deepEqual(
    refMap,
    new Map([
      [
        'F1',
        {
          foodIndex: 1,
          ingredients: new Map([
            ['I1', 1],
            ['I2', 2],
          ]),
        },
      ],
      ['F2', { foodIndex: 2, ingredients: new Map([['I1', 0]]) }],
    ]),
  )
  assert.equal(
    renderMealEditPrompt('{{snapshot}}', { promptSnapshot, message: '测试' }),
    JSON.stringify(promptSnapshot),
  )
})
