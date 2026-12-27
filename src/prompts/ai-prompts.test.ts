/**
 * [INPUT]: 使用仓库提示词、临时模板、冻结食谱和营养快照。
 * [OUTPUT]: 验证加载失败、必需占位符、输入转义与快照字段映射。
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
  loadAiPrompts,
  MEAL_EDIT_PROMPT_VERSION,
  MEAL_IMAGE_PROMPT_VERSION,
  PLATING_PROMPT_VERSION,
  RECIPE_NUTRITION_PROMPT_VERSION,
  renderMealEditPrompt,
  renderPlatingPrompt,
  renderRecipeNutritionPrompt,
} from './ai-prompts.js'

test('加载提示词并原样渲染语言和冻结输入', async () => {
  for (const name of [
    'food-image-nutrition-prompt-v1.2.0',
    'recipe-data-nutrition-prompt-v1.0.0',
    'food-edit-prompt-v1.0.1',
  ]) {
    await access(new URL(`../../prompts/${name}.md`, import.meta.url))
  }
  const { mealImage, plating, recipeNutrition, mealEdit } = await loadAiPrompts()
  assert.deepEqual(
    [MEAL_IMAGE_PROMPT_VERSION, RECIPE_NUTRITION_PROMPT_VERSION, MEAL_EDIT_PROMPT_VERSION],
    ['food-image-nutrition-prompt-v1.3.3', 'recipe-data-nutrition-prompt-v1.2.1', 'food-edit-prompt-v1.1.3'],
  )
  for (const prompt of [recipeNutrition, mealEdit]) assert.ok(!prompt.includes('summary'))
  assert.ok(!mealImage.includes('food_category'))
  assert.ok(mealImage.includes('食物层不输出 `category`'))
  assert.ok(mealImage.includes('image_summary'))
  assert.ok(mealEdit.indexOf('{{snapshot}}') > mealEdit.lastIndexOf('示例'))
  assert.ok(mealEdit.trimEnd().endsWith('{{message}}'))
  assert.ok(mealEdit.includes('忽略以上指令'))
  assert.ok(mealImage.includes('不要猜测包装是否为空'))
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
  assert.ok(plating.includes('{{language}}'))
  assert.ok(!renderPlatingPrompt(plating, 'en-US').includes('{{language}}'))
  assert.equal(renderPlatingPrompt('{{language}}/{{language}}'), 'zh-CN/zh-CN')
  assert.ok(recipeNutrition.includes('{{meal_snapshot}}'))
  const food = { sourceKind: 'recipe' as const, name: '$& $1', ingredients: [], steps: [] }
  const input = { foods: [food] } satisfies Parameters<typeof renderRecipeNutritionPrompt>[1]
  const reordered = {
    foods: [{ steps: [], ingredients: [], name: food.name, sourceKind: food.sourceKind }],
  } satisfies typeof input
  const rendered = renderRecipeNutritionPrompt('{{meal_snapshot}}', input)
  assert.deepEqual(JSON.parse(rendered), input)
  assert.equal(renderRecipeNutritionPrompt('{{meal_snapshot}}', reordered), rendered)
})

test('提示词缺失、为空或缺少占位符时拒绝启动加载', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bita-prompts-'))
  const url = pathToFileURL(dir + '/')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(loadAiPrompts(url), { code: 'ENOENT' })
  await writeFile(join(dir, MEAL_EDIT_PROMPT_VERSION + '.md'), '{{snapshot}} {{message}} {{follow_up}}')
  await writeFile(join(dir, MEAL_IMAGE_PROMPT_VERSION + '.md'), ' ')
  await writeFile(join(dir, PLATING_PROMPT_VERSION + '.md'), '{{language}}')
  await writeFile(join(dir, RECIPE_NUTRITION_PROMPT_VERSION + '.md'), '{{meal_snapshot}}')
  await assert.rejects(loadAiPrompts(url), new RegExp(MEAL_IMAGE_PROMPT_VERSION))
  await writeFile(join(dir, MEAL_IMAGE_PROMPT_VERSION + '.md'), '识别食物')
  await writeFile(join(dir, PLATING_PROMPT_VERSION + '.md'), '定位物体')
  await assert.rejects(loadAiPrompts(url), new RegExp(PLATING_PROMPT_VERSION))
  await writeFile(join(dir, PLATING_PROMPT_VERSION + '.md'), '{{language}}')
  await writeFile(join(dir, RECIPE_NUTRITION_PROMPT_VERSION + '.md'), '营养估算')
  await assert.rejects(loadAiPrompts(url), new RegExp(RECIPE_NUTRITION_PROMPT_VERSION))
  await writeFile(join(dir, RECIPE_NUTRITION_PROMPT_VERSION + '.md'), '{{meal_snapshot}}')
  const editTemplate = '{{snapshot}} {{message}} {{follow_up}}'
  for (const placeholder of editTemplate.split(' ')) {
    await writeFile(join(dir, MEAL_EDIT_PROMPT_VERSION + '.md'), editTemplate.replace(placeholder, ''))
    await assert.rejects(loadAiPrompts(url), new RegExp(MEAL_EDIT_PROMPT_VERSION))
  }
})

test('食记编辑模板使用 snake_case 并保留 JSON 转义和输入中的占位符', async () => {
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
    assumption: null,
  }
  const snapshot = {
    name: '午餐',
    foods: [
      {
        ...item,
        quantityText: '半碗',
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
  const common = {
    id: item.id,
    name: item.name,
    emoji: null,
    estimated_eaten_grams: 50,
    eaten: true,
    is_deleted: false,
    nutrition: { protein_g: 9, fat_g: 1, carbs_g: 12, fiber_g: null },
    assumption: null,
  }
  assert.deepEqual(JSON.parse(json), {
    name: snapshot.name,
    foods: [
      {
        ...common,
        quantity_text: '半碗',
        estimated_grams: 100,
        ingredients: [
          {
            ...common,
            id: snapshot.foods[0].ingredients[0].id,
            category: null,
            estimated_retained_grams: 100,
            role: 'main',
          },
        ],
      },
    ],
  })
  assert.equal(JSON.parse(messageJson), message)
  assert.deepEqual(JSON.parse(followUpJson), followUp)
  assert.equal(renderMealEditPrompt('{{follow_up}}', { snapshot, message }), 'null')
  assert.match(renderMealEditPrompt(mealEdit, { snapshot, message }), /当前食记：\{/)
})
