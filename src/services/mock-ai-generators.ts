/**
 * [INPUT]: 使用任务输入、ai-prompts 的食材短序号、编辑基准快照、提示词版本和受控故障设置。
 * [OUTPUT]: 生成视觉、每 100g 营养基准、对话修改 Patch 指令和追问 JSON，模拟调用用量与输出故障。
 * [POS]: 与真实生成器共用 Worker 解析和写库流程。支持取消延迟。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { setTimeout as delay } from 'node:timers/promises'
import { formatRecipeIngredientRef } from '../prompts/ai-prompts.js'
import type { MealAiGenerator } from './ai-job-worker.js'
import { AiGenerationError } from './ai-model-router.js'

type MockFault = 'timeout' | 'invalid_json' | 'auth' | 'bad_request' | 'inedible' | 'silent_tampering'
type Request = Parameters<MealAiGenerator>[0]

const faultBySuffix: Record<string, MockFault> = {
  '0001': 'timeout',
  '0002': 'invalid_json',
  '0003': 'auth',
  '0004': 'inedible',
  '0005': 'bad_request',
  '0006': 'silent_tampering',
}
const nutrition = { protein_g: 8, fat_g: 8, carbs_g: 6, fiber_g: 1 }

function mockMealEdit(job: Extract<Request, { jobType: 'meal_edit' }>, tamper: boolean) {
  if (tamper) {
    return { ops: [{ op: 'scale_food', food_ref: 'F999', ratio: 0.5 }], unresolved: [] }
  }

  const food = job.snapshot.foods.find((item) => !item.isDeleted)
  const hasIntake = Boolean(food?.eaten && food.estimatedEatenGrams !== null && food.estimatedEatenGrams > 0)
  if (!food || !hasIntake || /追问|mock_unchanged/.test(job.payload.message)) {
    return { ops: [], unresolved: [] }
  }
  return {
    ops: [{ op: 'scale_food', food_ref: 'F1', ratio: 0.5 }],
    unresolved: [],
  }
}

function mockContent(job: Request, fault: MockFault | undefined) {
  if (job.jobType === 'meal_edit') return mockMealEdit(job, fault === 'silent_tampering')
  const inedible = fault === 'inedible'
  if (job.jobType === 'plating_recognition') {
    const name = inedible ? '杯垫' : job.payload.language.startsWith('en') ? 'Scrambled eggs' : '番茄炒蛋'
    return {
      name,
      edible: !inedible,
      is_platable: !inedible,
      subject_points: inedible ? null : [160, 180, 810, 820],
      negative_points: inedible ? [] : [[610, 800]],
    }
  }
  if (job.jobType === 'meal_image_analysis') {
    return {
      name: inedible ? '杯垫' : '番茄炒蛋',
      edible: !inedible,
      foods: inedible
        ? []
        : [
            {
              name: '番茄炒蛋',
              emoji: '🍳',
              cooking_method: 'saute',
              quantity: { value: 1, unit: 'plate', size: null },
              serving_g: 130,
              nutrition,
              ingredients: [
                { name: '鸡蛋', category: 'eggs', emoji: '🥚', role: 'main', estimated_grams: 70, per_100g: nutrition },
              ],
            },
          ],
    }
  }

  const [source] = job.payload.mealSnapshot.foods
  return {
    foods: [
      {
        ingredients: source.ingredients.map((_, index) => ({
          ingredient_id: formatRecipeIngredientRef(index),
          role: 'main',
          estimated_retained_g: 30,
          per_100g: nutrition,
        })),
        assumption: '',
      },
    ],
  }
}

export function createMockAiGenerator({
  delayMs = 0,
  mockFailEnabled = false,
  faultFor,
}: {
  delayMs?: number
  mockFailEnabled?: boolean
  faultFor?: (job: Request) => MockFault | undefined
} = {}): MealAiGenerator {
  return async (job) => {
    const start = performance.now()
    const id =
      job.jobType === 'recipe_nutrition' || job.jobType === 'meal_edit' ? job.payload.mealId : job.payload.imageAssetId
    const fault = faultFor?.(job) ?? (mockFailEnabled ? faultBySuffix[id.slice(-4)] : undefined)
    const metrics = () => ({
      provider: 'mock',
      model: 'mock-ai-v1',
      promptVersion: job.promptVersion,
      providerRequestId: null,
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cacheHitTokens: null,
      cacheMissTokens: null,
      totalTokens: null,
      latencyMs: Math.round(performance.now() - start),
    })
    try {
      job.signal?.throwIfAborted()
      if (delayMs > 0) await delay(delayMs, undefined, { signal: job.signal })
    } catch (error) {
      if (job.signal?.aborted) throw AiGenerationError.fromCode('AI_NETWORK_ERROR', metrics())
      throw error
    }
    const invocation = metrics()
    if (fault === 'timeout') throw AiGenerationError.fromCode('AI_TIMEOUT', invocation)
    if (fault === 'invalid_json') throw AiGenerationError.fromCode('AI_OUTPUT_INVALID', invocation)
    if (fault === 'auth') throw AiGenerationError.fromCode('AI_AUTH_FAILED', invocation)
    if (fault === 'bad_request') throw AiGenerationError.fromCode('AI_BAD_REQUEST', invocation)

    return { content: mockContent(job, fault), invocation }
  }
}
