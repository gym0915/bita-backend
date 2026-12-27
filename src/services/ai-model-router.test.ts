/**
 * [INPUT]: 测试 AI 模型路由器的推理强度继承与最后一次重试降级逻辑。
 * [OUTPUT]: 验证全局推理强度透传、单任务覆写以及最后一次重试强制关闭推理。
 * [POS]: 守护 ai-model-router 的路由契约与兜底策略。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { type AiModelRoute, createAiModelRouter, isFinalRetry } from './ai-model-router.js'

const baseRoute: AiModelRoute = {
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'test-key',
  model: 'deepseek-flash',
  reasoningEffort: 'low',
  temperature: 0.3,
  topP: 0.95,
  maxOutputTokens: 8_192,
  idleTimeoutMs: 30_000,
  totalTimeoutMs: 120_000,
}

const baseCtx = { jobId: 'job-1', userId: 'user-1', now: new Date('2026-12-22T00:00:00Z') }

test('isFinalRetry 仅在多次尝试的最后一次重试返回 true', () => {
  assert.equal(isFinalRetry(undefined, undefined), false)
  assert.equal(isFinalRetry(1, 1), false)
  assert.equal(isFinalRetry(1, 2), false)
  assert.equal(isFinalRetry(2, 3), false)
  assert.equal(isFinalRetry(2, 2), true)
  assert.equal(isFinalRetry(3, 3), true)
})

test('meal_image_analysis 与 recipe_nutrition 默认继承全局 reasoningEffort，plating 与 meal_edit 默认 none', () => {
  const routeModel = createAiModelRouter(baseRoute)

  assert.equal(
    routeModel({ ...baseCtx, jobType: 'recipe_generate', attemptNumber: 1, maxAttempts: 2 }).reasoningEffort,
    'low',
  )
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'recipe_nutrition', attemptNumber: 1, maxAttempts: 2 }).reasoningEffort,
    'low',
  )
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'meal_image_analysis', attemptNumber: 1, maxAttempts: 2 }).reasoningEffort,
    'low',
  )
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'plating_recognition', attemptNumber: 1, maxAttempts: 2 }).reasoningEffort,
    'none',
  )
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'meal_edit', attemptNumber: 1, maxAttempts: 2 }).reasoningEffort,
    'none',
  )
})

test('最后一次重试时所有任务均强制关闭推理（reasoningEffort = none），覆盖单任务配置', () => {
  const routeModel = createAiModelRouter(baseRoute, {
    recipe_nutrition: { reasoningEffort: 'high' },
    meal_image_analysis: { reasoningEffort: 'high' },
  })

  // 首次尝试按 override 走 high
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'recipe_nutrition', attemptNumber: 1, maxAttempts: 2 }).reasoningEffort,
    'high',
  )
  // 非最后一次重试（2/3）保持原配置
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'recipe_nutrition', attemptNumber: 2, maxAttempts: 3 }).reasoningEffort,
    'high',
  )
  // 最后一次重试（2/2 或 3/3）强制关闭推理
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'recipe_nutrition', attemptNumber: 2, maxAttempts: 2 }).reasoningEffort,
    'none',
  )
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'meal_image_analysis', attemptNumber: 2, maxAttempts: 2 }).reasoningEffort,
    'none',
  )
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'recipe_generate', attemptNumber: 3, maxAttempts: 3 }).reasoningEffort,
    'none',
  )
  assert.equal(
    routeModel({ ...baseCtx, jobType: 'recipe_triage', attemptNumber: 2, maxAttempts: 2 }).reasoningEffort,
    'none',
  )
})

test('子任务保持默认输出上限，支持按任务覆盖 maxOutputTokens', () => {
  const routeModel = createAiModelRouter(
    { ...baseRoute, provider: 'qwen', model: 'qwen3.7-plus', maxOutputTokens: 131_072 },
    {
      plating_recognition: { maxOutputTokens: 4_096 },
      meal_image_analysis: { maxOutputTokens: 32_768 },
    },
  )

  assert.equal(routeModel({ ...baseCtx, jobType: 'recipe_generate' }).maxOutputTokens, 131_072)
  assert.equal(routeModel({ ...baseCtx, jobType: 'plating_recognition' }).maxOutputTokens, 4_096)
  assert.equal(routeModel({ ...baseCtx, jobType: 'meal_image_analysis' }).maxOutputTokens, 32_768)
  assert.equal(routeModel({ ...baseCtx, jobType: 'recipe_nutrition' }).maxOutputTokens, 16_384)
  assert.equal(routeModel({ ...baseCtx, jobType: 'meal_edit' }).maxOutputTokens, 16_384)
})
