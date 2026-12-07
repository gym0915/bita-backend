/**
 * [INPUT]: 使用 Worker 配置、Mock 生成器和食谱 v1 内容校验。
 * [OUTPUT]: 验证完整模板、Unicode 标题、配置边界和模拟失败开关。
 * [POS]: 覆盖 Worker 配置和生成器的单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getWorkerConfig } from '../config.js'
import { recipeContentSchema } from '../schemas/recipe.js'
import { createMockRecipeGenerator } from './mock-recipe-generator.js'

const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
const input = { jobId: 'a1b2c3d4', userId: 'test-user' }

test('固定食谱 v1 模板通过校验，计时和锚点均引用步骤原文', async () => {
  const recipe = await generate({ ...input, sourceText: '番茄炒蛋' })
  assert.deepEqual(recipeContentSchema.parse(recipe), recipe)
  assert.equal(recipe.name, '番茄炒蛋（#a1b2）')
  assert.ok(recipe.review?.length)
  assert.ok(recipe.season.length > 0)
  assert.ok(recipe.cuisine_tags.length > 0)
  assert.equal(recipe.time.basis, '部分估算')
  assert.ok(recipe.flavor.taste && Array.from(recipe.flavor.taste).length <= 2)
  assert.ok(recipe.flavor.mouthfeel && Array.from(recipe.flavor.mouthfeel).length <= 2)
  assert.deepEqual(new Set(recipe.ingredients.map(({ role }) => role)), new Set(['main', 'supporting', 'seasoning']))

  const steps = [...recipe.preparation, ...recipe.steps]
  assert.ok(steps.some(({ timers }) => timers.length > 0))
  assert.ok(steps.some(({ highlights }) => highlights.length > 0))
  assert.deepEqual(steps.flatMap(({ tips }) => tips), recipe.tips)
  for (const { details, timers, highlights } of steps) {
    for (const timer of timers) {
      assert.ok(timer.seconds >= 300 && timer.seconds <= 21_600)
      assert.ok(details.includes(timer.text))
    }
    for (const highlight of highlights) assert.ok(details.includes(highlight))
  }
  for (const { uses } of [...recipe.ingredients, ...recipe.tools, ...recipe.equipment]) {
    for (const { at, anchor } of uses) {
      const step = steps.find(({ step }) => step === at)
      assert.ok(step)
      if (anchor !== null) assert.ok(step.details.includes(anchor))
    }
  }
  assert.ok(recipe.ingredients.every(({ uses }) => uses.every((use) => use.quantity_modifier === null)))
})

test('标题取首个非空行的前 12 个 Unicode 字符', async () => {
  for (const [sourceText, title] of [
    ['  \r\n  [MOCK_FAIL] 清蒸鲈鱼 [MOCK_FAIL] \r\n第二行', '清蒸鲈鱼'],
    [`🍅${'蛋'.repeat(50)}`, `🍅${'蛋'.repeat(11)}`],
    ['！？', '！？'],
    ['   \n  ', '测试食谱'],
    ['[MOCK_FAIL]\n第二行', '测试食谱'],
  ]) {
    const result = await generate({ ...input, sourceText })
    assert.equal(recipeContentSchema.parse(result).name, `${title}（#a1b2）`)
  }
})

test('仅启用模拟失败时拒绝带标记的原文', async () => {
  const sourceText = '番茄 [MOCK_FAIL]'
  const failEnabled = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: true })
  await assert.rejects(failEnabled({ ...input, sourceText }), { message: 'MOCK_RECIPE_GENERATION_FAILED' })
  await failEnabled({ ...input, sourceText: '番茄' })
  assert.equal((await generate({ ...input, sourceText })).name, '番茄（#a1b2）')
})

test('Worker 配置独立校验，生产环境强制关闭模拟失败', () => {
  const previous = process.env
  const databaseUrl = 'postgresql://localhost/bita_test'
  process.env = { DATABASE_URL: databaseUrl, HOST: '无效 主机', PORT: '-1' }
  try {
    assert.deepEqual(getWorkerConfig(), {
      databaseUrl, workerConcurrency: 3, mockDelayMs: 4000, mockFailEnabled: false,
    })
    process.env.MOCK_FAIL_ENABLED = 'true'
    assert.equal(getWorkerConfig().mockFailEnabled, false)

    process.env.NODE_ENV = 'test'
    process.env.WORKER_CONCURRENCY = '10'
    process.env.MOCK_JOB_DELAY_MS = '0'
    assert.deepEqual(getWorkerConfig(), {
      databaseUrl, workerConcurrency: 10, mockDelayMs: 0, mockFailEnabled: true,
    })
    process.env.MOCK_JOB_DELAY_MS = '60000'
    assert.equal(getWorkerConfig().mockDelayMs, 60_000)

    for (const [key, value] of [
      ['DATABASE_URL', 'https://localhost/bita_test'],
      ['NODE_ENV', 'staging'],
      ['WORKER_CONCURRENCY', '0'],
      ['WORKER_CONCURRENCY', '11'],
      ['WORKER_CONCURRENCY', '1.5'],
      ['MOCK_JOB_DELAY_MS', '-1'],
      ['MOCK_JOB_DELAY_MS', '60001'],
      ['MOCK_FAIL_ENABLED', '1'],
    ]) {
      const valid = process.env[key]
      process.env[key] = value
      assert.throws(getWorkerConfig, new RegExp(key))
      process.env[key] = valid
    }
  } finally {
    process.env = previous
  }
})
