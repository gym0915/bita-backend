/**
 * [INPUT]: 使用中断信号、模拟生成器、Responses 流和任务仓储替身。
 * [OUTPUT]: 验证请求取消、重试、最终失败及调用记账。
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
