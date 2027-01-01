/**
 * [INPUT]: 使用 Worker 配置、Mock 生成器和食谱 v1 内容校验。
 * [OUTPUT]: 验证注销轮询默认间隔。验证 Mock 食谱、模式兼容、模型配置和存储隔离。
 * [POS]: 覆盖 Worker 配置和生成器的单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getConfig, getWorkerConfig } from '../config.js'
import { recipeContentSchema } from '../schemas/recipe.js'
import { createMockRecipeGenerator } from './mock-recipe-generator.js'

const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
const input = { jobId: 'a1b2c3d4', userId: 'test-user' }

test('固定食谱 v1 模板通过校验，计时和锚点均引用步骤原文', async () => {
  const { content: recipe, invocation } = await generate({ ...input, sourceText: '番茄炒蛋' })
  assert.deepEqual(recipeContentSchema.parse(recipe), recipe)
  assert.deepEqual(invocation, {
    provider: 'mock',
    model: 'mock',
    promptVersion: 'recipe-structuring-prompt-v1.3.1',
    providerRequestId: null,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cacheHitTokens: null,
    cacheMissTokens: null,
    totalTokens: null,
    latencyMs: invocation.latencyMs,
  })
  assert.ok(invocation.latencyMs >= 0)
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
  assert.deepEqual(
    steps.flatMap(({ tips }) => tips),
    recipe.tips,
  )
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
    assert.equal(recipeContentSchema.parse(result.content).name, `${title}（#a1b2）`)
  }
})

test('仅启用模拟失败时拒绝带标记的原文', async () => {
  const sourceText = '番茄 [MOCK_FAIL]'
  const failEnabled = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: true })
  await assert.rejects(failEnabled({ ...input, sourceText }), {
    message: 'AI_UPSTREAM_ERROR',
    retryable: true,
  })
  await failEnabled({ ...input, sourceText: '番茄' })
  assert.equal((await generate({ ...input, sourceText })).content.name, '番茄（#a1b2）')
})

const databaseUrl = 'postgresql://localhost/bita_test'

test('API 无需模型密钥，可配置任务上限与尝试次数', () => {
  const env = {
    DATABASE_URL: databaseUrl,
    JWT_SECRET: 'x'.repeat(32),
    DEEPSEEK_API_KEY: '',
    S3_BUCKET: 'test-bucket',
    S3_ACCESS_KEY: 'test-access',
    S3_SECRET_KEY: 'test-secret',
  }
  const defaults = getConfig(env)
  assert.equal(defaults.userMaxActiveJobs, 5)
  assert.equal(defaults.recipeJobMaxAttempts, 2)
  assert.equal(defaults.jobQueueTimeoutMs, 120_000)
  assert.equal(defaults.jobTimeoutSweepIntervalMs, 30_000)
  assert.equal(defaults.jobProcessingStaleMs, 480_000)
  assert.equal(getConfig({ ...env, USER_MAX_ACTIVE_JOBS: '20' }).userMaxActiveJobs, 20)
  assert.equal(getConfig({ ...env, RECIPE_JOB_MAX_ATTEMPTS: '1' }).recipeJobMaxAttempts, 1)
  assert.equal(getConfig({ ...env, JOB_QUEUE_TIMEOUT_MS: '15000' }).jobQueueTimeoutMs, 15_000)
  assert.equal(getConfig({ ...env, JOB_TIMEOUT_SWEEP_INTERVAL_MS: '0' }).jobTimeoutSweepIntervalMs, 0)
  assert.equal(getConfig({ ...env, AI_TOTAL_TIMEOUT_MS: '180000' }).jobProcessingStaleMs, 300_000)
  assert.equal(
    getConfig({ ...env, AI_TOTAL_TIMEOUT_MS: '180000', JOB_PROCESSING_STALE_MS: '60000' }).jobProcessingStaleMs,
    60_000,
  )
  for (const [key, value] of [
    ['USER_MAX_ACTIVE_JOBS', '0'],
    ['USER_MAX_ACTIVE_JOBS', '21'],
    ['USER_MAX_ACTIVE_JOBS', '1.5'],
    ['RECIPE_JOB_MAX_ATTEMPTS', '0'],
    ['RECIPE_JOB_MAX_ATTEMPTS', '6'],
    ['JOB_QUEUE_TIMEOUT_MS', '4999'],
    ['JOB_QUEUE_TIMEOUT_MS', '600001'],
    ['JOB_TIMEOUT_SWEEP_INTERVAL_MS', '300001'],
    ['AI_TOTAL_TIMEOUT_MS', '9999'],
    ['AI_TOTAL_TIMEOUT_MS', '480001'],
    ['JOB_PROCESSING_STALE_MS', '9999'],
    ['JOB_PROCESSING_STALE_MS', '1800001'],
  ]) {
    assert.throws(() => getConfig({ ...env, [key]: value }), new RegExp(key))
  }
})

test('Worker 默认使用 DeepSeek，只校验自己的配置', () => {
  const env = { DATABASE_URL: databaseUrl, HOST: '无效 主机', PORT: '-1' }
  assert.throws(() => getWorkerConfig(env), /DEEPSEEK_API_KEY/)
  assert.throws(() => getWorkerConfig({ ...env, DEEPSEEK_API_KEY: '  ' }), /DEEPSEEK_API_KEY/)
  const llm = { ...env, DEEPSEEK_API_KEY: 'test-key' }
  assert.deepEqual(getWorkerConfig({ ...llm, MOCK_FAIL_ENABLED: 'irrelevant' }), {
    databaseUrl,
    workerConcurrency: 3,
    accountDeletionPollIntervalMs: 5000,
    mode: 'llm',
    route: {
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'test-key',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      temperature: 0.2,
      topP: 1,
      maxOutputTokens: 32768,
    },
    idleTimeoutMs: 60_000,
    totalTimeoutMs: 360_000,
    triage: { model: 'deepseek-flash', reasoningEffort: 'none', maxOutputTokens: 8192, totalTimeoutMs: 60_000 },
  })
  for (const [key, value] of [
    ['DATABASE_URL', 'https://localhost/bita_test'],
    ['NODE_ENV', 'staging'],
    ['RECIPE_GENERATOR_MODE', 'unknown'],
    ['WORKER_CONCURRENCY', '0'],
    ['WORKER_CONCURRENCY', '11'],
    ['WORKER_CONCURRENCY', '1.5'],
    ['DEEPSEEK_BASE_URL', 'ftp://localhost'],
    ['DEEPSEEK_MODEL', '  '],
    ['DEEPSEEK_REASONING_EFFORT', 'medium'],
    ['DEEPSEEK_TEMPERATURE', '2.1'],
    ['DEEPSEEK_TEMPERATURE', ''],
    ['DEEPSEEK_TOP_P', '0'],
    ['DEEPSEEK_TOP_P', '1.1'],
    ['DEEPSEEK_MAX_OUTPUT_TOKENS', '1023'],
    ['DEEPSEEK_MAX_OUTPUT_TOKENS', '131073'],
    ['AI_STREAM_IDLE_TIMEOUT_MS', '4999'],
    ['AI_STREAM_IDLE_TIMEOUT_MS', '180001'],
    ['AI_TOTAL_TIMEOUT_MS', '9999'],
    ['AI_TOTAL_TIMEOUT_MS', '480001'],
  ]) {
    assert.throws(() => getWorkerConfig({ ...llm, [key]: value }), new RegExp(key))
  }
  assert.throws(
    () =>
      getWorkerConfig({
        ...llm,
        AI_STREAM_IDLE_TIMEOUT_MS: '10001',
        AI_TOTAL_TIMEOUT_MS: '10000',
      }),
    /AI_TOTAL_TIMEOUT_MS/,
  )
  const equalTimers = getWorkerConfig({
    ...llm,
    AI_STREAM_IDLE_TIMEOUT_MS: '10000',
    AI_TOTAL_TIMEOUT_MS: '10000',
  })
  assert.equal(equalTimers.mode, 'llm')
  assert.equal(equalTimers.totalTimeoutMs, equalTimers.idleTimeoutMs)
})

test('Mock 仅在非生产环境启用，且无需 DeepSeek 密钥', () => {
  const mock = { DATABASE_URL: databaseUrl, RECIPE_GENERATOR_MODE: 'mock' }
  assert.throws(() => getWorkerConfig(mock), /RECIPE_GENERATOR_MODE/)

  const env = { ...mock, NODE_ENV: 'test', DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: '无效' }
  assert.deepEqual(getWorkerConfig(env), {
    databaseUrl,
    workerConcurrency: 3,
    accountDeletionPollIntervalMs: 5000,
    mode: 'mock',
    mockDelayMs: 4000,
    mockFailEnabled: false,
  })
  assert.deepEqual(
    getWorkerConfig({
      ...env,
      WORKER_CONCURRENCY: '10',
      MOCK_JOB_DELAY_MS: '0',
      MOCK_FAIL_ENABLED: 'true',
    }),
    {
      databaseUrl,
      workerConcurrency: 10,
      accountDeletionPollIntervalMs: 5000,
      mode: 'mock',
      mockDelayMs: 0,
      mockFailEnabled: true,
    },
  )
  for (const [key, value] of [
    ['MOCK_JOB_DELAY_MS', '-1'],
    ['MOCK_JOB_DELAY_MS', '60001'],
    ['MOCK_FAIL_ENABLED', '1'],
  ]) {
    assert.throws(() => getWorkerConfig({ ...env, [key]: value }), new RegExp(key))
  }
})

test('AI 模式优先并隔离视觉 Worker 的存储与场景配置', () => {
  const common = { DATABASE_URL: 'postgresql://localhost/bita_test', NODE_ENV: 'test' }
  const mock = getWorkerConfig(
    { ...common, AI_GENERATOR_MODE: 'mock', RECIPE_GENERATOR_MODE: '旧配置' },
    {
      enableMealJobs: true,
    },
  )
  assert.equal(mock.mode, 'mock')
  assert.equal(mock.storage, undefined)
  assert.throws(
    () => getWorkerConfig({ ...common, NODE_ENV: 'production', AI_GENERATOR_MODE: 'mock' }),
    /AI_GENERATOR_MODE/,
  )

  const llm = { ...common, AI_GENERATOR_MODE: 'llm', DEEPSEEK_API_KEY: '测试密钥' }
  assert.throws(() => getWorkerConfig(llm, { enableMealJobs: true }), /S3_BUCKET/)
  const storage = { S3_BUCKET: '测试桶', S3_ACCESS_KEY: '测试访问凭证', S3_SECRET_KEY: '测试存储凭证' }
  const visual = getWorkerConfig(
    {
      ...llm,
      ...storage,
      DEEPSEEK_PLATING_MODEL: '视觉模型',
      DEEPSEEK_PLATING_REASONING_EFFORT: 'low',
    },
    { enableMealJobs: true },
  )
  assert.equal(visual.mode, 'llm')
  assert.equal(visual.storage?.bucket, storage.S3_BUCKET)
  assert.deepEqual(visual.mealRoutes?.plating_recognition, { model: '视觉模型', reasoningEffort: 'low' })
})

test('Worker 支持切换 Qwen 供应商，复用通用参数并隔离供应商模型名', () => {
  const base = { DATABASE_URL: databaseUrl, AI_PROVIDER: 'qwen' }
  assert.throws(() => getWorkerConfig(base), /QWEN_API_KEY/)
  assert.throws(() => getWorkerConfig({ ...base, QWEN_API_KEY: '  ' }), /QWEN_API_KEY/)
  assert.throws(() => getWorkerConfig({ DATABASE_URL: databaseUrl, AI_PROVIDER: 'unknown' }), /AI_PROVIDER/)

  const qwenDefault = getWorkerConfig({ ...base, QWEN_API_KEY: 'qwen-key' })
  assert.equal(qwenDefault.mode, 'llm')
  assert.deepEqual(qwenDefault.route, {
    provider: 'qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'qwen-key',
    model: 'qwen3.7-plus',
    reasoningEffort: 'low',
    temperature: 0.2,
    topP: 1,
    maxOutputTokens: 131_072,
  })
  assert.deepEqual(qwenDefault.triage, {
    model: 'qwen3.7-plus',
    reasoningEffort: 'none',
    maxOutputTokens: 8192,
    totalTimeoutMs: 60_000,
  })

  // 兼容 DASHSCOPE_API_KEY 回退与旧 DEEPSEEK_* 通用调优参数，但避免 DeepSeek 模型名串台到 Qwen
  const storage = { S3_BUCKET: '测试桶', S3_ACCESS_KEY: 'ak', S3_SECRET_KEY: 'sk' }
  const qwenCompat = getWorkerConfig(
    {
      ...base,
      ...storage,
      DASHSCOPE_API_KEY: 'dashscope-key',
      DEEPSEEK_MODEL: 'deepseek-flash',
      DEEPSEEK_TRIAGE_MODEL: 'deepseek-triage',
      DEEPSEEK_PLATING_MODEL: 'deepseek-plating',
      DEEPSEEK_REASONING_EFFORT: 'high',
      DEEPSEEK_PLATING_REASONING_EFFORT: 'none',
      AI_REASONING_EFFORT: 'low',
      AI_MAX_OUTPUT_TOKENS: '131072',
      AI_PLATING_MAX_OUTPUT_TOKENS: '4096',
    },
    { enableMealJobs: true },
  )
  assert.equal(qwenCompat.mode, 'llm')
  assert.equal(qwenCompat.route.apiKey, 'dashscope-key')
  assert.equal(qwenCompat.route.model, 'qwen3.7-plus')
  assert.equal(qwenCompat.route.reasoningEffort, 'low')
  assert.equal(qwenCompat.route.maxOutputTokens, 131_072)
  assert.equal(qwenCompat.triage.model, 'qwen3.7-plus')
  assert.deepEqual(qwenCompat.mealRoutes?.plating_recognition, {
    model: undefined,
    reasoningEffort: 'none',
    maxOutputTokens: 4096,
  })

  assert.throws(
    () => getWorkerConfig({ ...base, QWEN_API_KEY: 'k', AI_MAX_OUTPUT_TOKENS: '131073' }),
    /AI_MAX_OUTPUT_TOKENS/,
  )
  assert.throws(() => getWorkerConfig({ ...base, QWEN_API_KEY: 'k', QWEN_BASE_URL: 'ftp://bad' }), /QWEN_BASE_URL/)
})
