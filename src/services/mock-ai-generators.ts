/**
 * [INPUT]: 使用任务输入、编辑基准快照、提示词版本和受控故障设置。
 * [OUTPUT]: 生成视觉、营养、对话修改和追问 JSON，模拟调用用量与输出故障。
 * [POS]: 与真实生成器共用 Worker 解析和写库流程。支持取消延迟。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { setTimeout as delay } from 'node:timers/promises'
import { toMealEditPromptSnapshot } from '../prompts/ai-prompts.js'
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
const nutrition = { energy_kcal: 130, protein_g: 8, fat_g: 8, carbs_g: 6, fiber_g: 1 }

function mockMealEdit(job: Extract<Request, { jobType: 'meal_edit' }>, tamper: boolean) {
  const snapshot = toMealEditPromptSnapshot(job.snapshot)
  const food = snapshot.foods.find((item) => !item.is_deleted)
  if (tamper && food) {
    food.name += '（未声明的修改）'
    return { snapshot, changes: [], unresolved: [], summary: '已修改食记。' }
  }

  const hasIntake =
    food?.eaten &&
    [food.estimated_eaten_grams, ...Object.values(food.nutrition)].some((value) => value !== null && value > 0)
  if (!food || !hasIntake || /追问|mock_unchanged/.test(job.payload.message)) {
    return {
      snapshot: null,
      changes: [],
      unresolved: ['其他食物也没有吃吗？'],
      summary: '需要确认其余食物的食用情况。',
    }
  }
  const half = (value: number | null) => (value === null ? null : value / 2)
  const before = food.estimated_eaten_grams
  food.estimated_eaten_grams = half(before)
  food.nutrition.energy_kcal = half(food.nutrition.energy_kcal)
  food.nutrition.protein_g = half(food.nutrition.protein_g)
  food.nutrition.fat_g = half(food.nutrition.fat_g)
  food.nutrition.carbs_g = half(food.nutrition.carbs_g)
  food.nutrition.fiber_g = half(food.nutrition.fiber_g)
  snapshot.summary = `已将${food.name}的摄入量减半。`
  return {
    snapshot,
    changes: [
      {
        food_id: food.id,
        ingredient_id: null,
        status: 'modify',
        before: `原摄入量${before === null ? '' : `${before}g`}`,
        after: '减半',
        display_text: snapshot.summary,
      },
    ],
    unresolved: [],
    summary: snapshot.summary,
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
      summary: inedible ? '图中物体不可食用。' : '番茄和鸡蛋。',
      edible: !inedible,
      foods: inedible
        ? []
        : [
            {
              name: '番茄炒蛋',
              category: 'eggs',
              emoji: '🍳',
              cooking_method: 'saute',
              quantity: { value: 1, unit: 'plate', size: null },
              serving_g: 130,
              nutrition,
              ingredients: [{ name: '鸡蛋', category: 'eggs', emoji: '🥚', role: 'main', estimated_grams: 70 }],
            },
          ],
    }
  }

  const [source] = job.payload.mealSnapshot.foods
  const name = source.name ?? '食谱成品'
  return {
    name,
    summary: '食谱成品营养估算。',
    edible: true,
    foods: [
      {
        name,
        category: source.category ?? null,
        quantity: { value: 1, unit: 'portion', size: null },
        serving_g: 130,
        weight_adjustment_g: null,
        weight_adjustment_reason: '',
        nutrition,
        ingredients: source.ingredients.map(({ name, category }) => ({ name, category: category ?? null })),
        ingredient_analysis: source.ingredients.map(({ id, amounts }) => ({
          ingredient_id: id,
          amounts: amounts.flatMap(({ id: amountId }) =>
            amountId
              ? [{ amount_id: amountId, estimated_input_g: 40, estimated_retained_g: 30, assumption: '估算' }]
              : [],
          ),
          nutrition_basis: { weight_g: 30, food_state: '熟制', reference_per_100g: null, explanation: '按成品估算' },
          nutrition,
        })),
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
