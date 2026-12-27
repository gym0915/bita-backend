/**
 * [INPUT]: 使用中断信号、模拟生成器、Responses 流和任务仓储替身。
 * [OUTPUT]: 验证请求取消、失败记账、菜名锁定和进度写入。
 * [POS]: 独立验证 Worker 停机时的模型请求取消路径。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { createAiJobWorker } from './ai-job-worker.js'
import { invokeDeepSeekResponses } from './deepseek-responses-client.js'
import { createMockAiGenerator } from './mock-ai-generators.js'
import { createMockRecipeGenerator } from './mock-recipe-generator.js'
import { RecipeGenerationError } from './recipe-generator.js'
import { createRecipeJobWorker } from './recipe-job-worker.js'

type Repository = ReturnType<typeof createWorkerJobRepository>

test('Responses 流在外部取消时立即返回可重试错误', async () => {
  const controller = new AbortController()
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const pending = invokeDeepSeekResponses({
    route: {
      provider: 'test',
      baseUrl: 'https://example.com',
      apiKey: 'test',
      model: 'test',
      reasoningEffort: 'none',
      temperature: 0,
      topP: 1,
      maxOutputTokens: 10,
    },
    promptVersion: 'test',
    instructions: 'test',
    input: 'test',
    idleTimeoutMs: 30_000,
    totalTimeoutMs: 30_000,
    signal: controller.signal,
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start() {
            started()
          },
        }),
      ),
  })
  await ready
  const start = performance.now()
  controller.abort()
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof RecipeGenerationError && error.code === 'AI_NETWORK_ERROR' && error.retryable,
  )
  assert.ok(performance.now() - start < 1000)
})

for (const terminal of [false, true]) {
  test(`食谱 Worker 取消后${terminal ? '标记失败' : '抛出重试'}`, async () => {
    const calls: string[] = []
    const repository = {
      claimJob: async () => ({
        kind: 'claimed',
        userId: 'user',
        sourceText: '食谱',
        attemptCount: terminal ? 2 : 1,
        maxAttempts: 2,
      }),
      recordInvocation: async (entry: { errorCode: string }) => {
        calls.push(`invocation:${entry.errorCode}`)
      },
      markJobFailed: async (entry: { errorCode: string }) => {
        calls.push(`failed:${entry.errorCode}`)
      },
    } as unknown as Repository
    const generate = createMockRecipeGenerator({ delayMs: 30_000, mockFailEnabled: false })
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const worker = createRecipeJobWorker(repository, (request) => {
      started()
      return generate(request)
    })
    const controller = new AbortController()
    const pending = worker.processJob('job', controller.signal)
    await ready
    const start = performance.now()
    controller.abort()
    await assert.rejects(pending, { message: 'AI_NETWORK_ERROR' })
    assert.ok(performance.now() - start < 1000)
    assert.deepEqual(
      calls,
      terminal ? ['invocation:AI_NETWORK_ERROR', 'failed:AI_NETWORK_ERROR'] : ['invocation:AI_NETWORK_ERROR'],
    )
  })

  test(`食记 Worker 取消后${terminal ? '标记失败' : '抛出重试'}`, async () => {
    const calls: string[] = []
    const mealId = randomUUID()
    const imageAssetId = randomUUID()
    const repository = {
      claimAiJob: async () => ({
        userId: 'user',
        maxAttempts: 2,
        targetEntityType: 'meal',
        targetEntityId: mealId,
        inputPayload: { mealId, imageAssetId },
      }),
      findReadyImage: async () => ({ objectKey: 'image', mimeType: 'image/png' }),
      recordInvocation: async (entry: { errorCode: string }) => {
        calls.push(`invocation:${entry.errorCode}`)
      },
      markMealJobFailed: async (_attempt: unknown, entry: { errorCode: string }) => {
        calls.push(`failed:${entry.errorCode}`)
      },
    } as unknown as Repository
    const generate = createMockAiGenerator({ delayMs: 30_000 })
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const worker = createAiJobWorker(
      repository,
      (request) => {
        started()
        return generate(request)
      },
      { mealImage: 'test', plating: 'test', recipeNutrition: 'test', mealEdit: 'test' },
    )
    const controller = new AbortController()
    const pending = worker.processJob('job', 'meal_image_analysis', terminal ? 2 : 1, controller.signal)
    await ready
    const start = performance.now()
    controller.abort()
    if (terminal) await pending
    else await assert.rejects(pending, { message: 'AI_NETWORK_ERROR' })
    assert.ok(performance.now() - start < 1000)
    assert.deepEqual(
      calls,
      terminal ? ['invocation:AI_NETWORK_ERROR', 'failed:AI_NETWORK_ERROR'] : ['invocation:AI_NETWORK_ERROR'],
    )
  })
}

test('食谱 Worker 锁定菜名并按序写入进度，忽略写入失败', async () => {
  const stages: string[] = []
  const mock = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  let savedName = ''
  const repository = {
    claimJob: async () => ({
      kind: 'claimed',
      userId: 'user',
      sourceText: '原文',
      title: '确定菜名',
      plateSeedId: null,
      attemptCount: 1,
      maxAttempts: 2,
    }),
    updateProgressStage: async (_jobId: string, stage: string) => {
      stages.push(stage)
      if (stage === 'extracting_ingredients') throw new Error('数据库故障')
    },
    recordInvocation: async () => {},
    completeJob: async ({ content }: { content: { name: string } }) => {
      savedName = content.name
    },
  } as unknown as Repository
  const worker = createRecipeJobWorker(repository, async (input) => {
    assert.equal(input.sourceText, '【确定菜名】确定菜名\n\n原文')
    input.onProgressStage?.('thinking')
    input.onProgressStage?.('extracting_ingredients')
    input.onProgressStage?.('structuring_steps')
    return mock(input)
  })
  await worker.processJob('job')
  assert.equal(savedName, '确定菜名')
  assert.deepEqual(stages, ['thinking', 'extracting_ingredients', 'structuring_steps', 'saving'])
})

test('简单食谱与末次重试跳过 thinking 初始阶段，日志携带 recipeComplexity', async (t) => {
  const logs = t.mock.method(console, 'log', () => {})
  const mock = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  for (const [label, claimPatch, expectedComplexity, expectedFirstStage] of [
    ['简单食谱首次', { simpleRecipe: true, attemptCount: 1, maxAttempts: 3 }, 'simple', 'awaiting_output'],
    ['复杂食谱末次重试', { attemptCount: 3, maxAttempts: 3 }, 'complex', 'awaiting_output'],
  ] as const) {
    const stages: string[] = []
    const repository = {
      claimJob: async () => ({
        kind: 'claimed',
        userId: 'user',
        traceId: null,
        sourceText: '原文',
        title: label,
        plateSeedId: null,
        ...claimPatch,
      }),
      updateProgressStage: async (_jobId: string, stage: string) => {
        stages.push(stage)
      },
      recordInvocation: async () => {},
      completeJob: async () => 'recipe-1',
    } as unknown as Repository
    const worker = createRecipeJobWorker(repository, async (input) => {
      input.onProgressStage?.('awaiting_output')
      input.onProgressStage?.('generating')
      return mock(input)
    })
    await worker.processJob(`job-${expectedComplexity}`)
    assert.deepEqual(stages, [expectedFirstStage, 'generating', 'saving'])
    const jobLogs = logs.mock.calls
      .map((call) => JSON.parse(String(call.arguments[0])))
      .filter((entry) => entry.jobId === `job-${expectedComplexity}`)
    assert.deepEqual(
      jobLogs.map((entry) => [entry.event, entry.recipeComplexity]),
      [
        ['job_processing', expectedComplexity],
        ['job_succeeded', expectedComplexity],
      ],
    )
  }
})
