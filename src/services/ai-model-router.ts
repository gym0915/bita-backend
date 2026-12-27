/**
 * [INPUT]: 使用 AI 任务类型、Worker 模型配置和供应商请求契约。
 * [OUTPUT]: 按任务选择模型参数与超时。为 Worker 提供通用用量和错误类型。
 * [POS]: 统一入谱、视觉和食谱营养任务的模型路由。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { AiJobType } from '../schemas/jobs.js'
import type { RecipeInvocationMetrics, RecipeModelRoute } from './recipe-generator.js'

export { RecipeGenerationError as AiGenerationError } from './recipe-generator.js'
export type AiInvocationMetrics = RecipeInvocationMetrics
export type AiModelRoute = RecipeModelRoute & { idleTimeoutMs: number; totalTimeoutMs: number }
export type AiModelRouter = (ctx: {
  jobType: AiJobType
  jobId: string
  userId: string
  now: Date
  attemptNumber?: number
  maxAttempts?: number
}) => AiModelRoute

export function isFinalRetry(attemptNumber?: number, maxAttempts?: number): boolean {
  return attemptNumber !== undefined && maxAttempts !== undefined && attemptNumber > 1 && attemptNumber >= maxAttempts
}

type ModelOverride = Partial<Pick<RecipeModelRoute, 'model' | 'reasoningEffort' | 'maxOutputTokens'>>
type MealRoutes = Partial<Record<Exclude<AiJobType, 'recipe_generate' | 'recipe_triage'>, ModelOverride>>
const mealDefaults = {
  meal_image_analysis: { temperature: 0.2, maxOutputTokens: 16_384 },
  plating_recognition: { reasoningEffort: 'none', temperature: 0.1, maxOutputTokens: 2_048 },
  recipe_nutrition: { temperature: 0.2, maxOutputTokens: 16_384 },
  meal_edit: { reasoningEffort: 'none', temperature: 0.2, maxOutputTokens: 16_384 },
} satisfies Record<Exclude<AiJobType, 'recipe_generate' | 'recipe_triage'>, Partial<AiModelRoute>>

export function createAiModelRouter(route: AiModelRoute, overrides: MealRoutes = {}): AiModelRouter {
  return ({ jobType, attemptNumber, maxAttempts }) => {
    const fallbackNoReasoning = isFinalRetry(attemptNumber, maxAttempts)
    if (jobType === 'recipe_generate' || jobType === 'recipe_triage') {
      return fallbackNoReasoning ? { ...route, reasoningEffort: 'none' } : route
    }

    const defaults = mealDefaults[jobType]
    const defaultReasoning = 'reasoningEffort' in defaults ? defaults.reasoningEffort : route.reasoningEffort
    return {
      ...route,
      ...defaults,
      model: overrides[jobType]?.model ?? route.model,
      reasoningEffort: fallbackNoReasoning ? 'none' : (overrides[jobType]?.reasoningEffort ?? defaultReasoning),
      maxOutputTokens: overrides[jobType]?.maxOutputTokens ?? defaults.maxOutputTokens,
    }
  }
}
