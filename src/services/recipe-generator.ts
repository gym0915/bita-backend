/**
 * [INPUT]: 使用食谱 v1 内容类型。
 * [OUTPUT]: 提供 DeepSeek 模型路由、菜名、进度回调、生成结果、缓存用量和脱敏错误契约。
 * [POS]: Worker 与具体生成器之间的接口。统一定义失败后的重试规则。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { RecipeProgressStage } from '../schemas/jobs.js'
import type { RecipeContent } from '../schemas/recipe.js'

export type AiProvider = 'deepseek'
export type AiReasoningEffort = 'none' | 'low' | 'high' | 'max'
export type DeepSeekReasoningEffort = AiReasoningEffort

export type RecipeModelRoute = {
  provider: AiProvider | string
  baseUrl: string
  apiKey: string
  model: string
  reasoningEffort: AiReasoningEffort
  temperature: number
  topP: number
  maxOutputTokens: number
}

export type RecipeModelRouter = (ctx: {
  now: Date
  jobId: string
  userId: string
  attemptNumber?: number
  maxAttempts?: number
}) => RecipeModelRoute

export type RecipeInvocationMetrics = {
  provider: string
  model: string
  promptVersion: string
  providerRequestId: string | null
  inputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  cacheHitTokens: number | null
  cacheMissTokens: number | null
  totalTokens: number | null
  latencyMs: number
}

export type RecipeGenerationResult = {
  content: RecipeContent
  invocation: RecipeInvocationMetrics
}

export type RecipeGenerator = (input: {
  jobId: string
  userId: string
  sourceText: string
  simpleRecipe?: boolean
  title?: string | null
  attemptNumber?: number
  maxAttempts?: number
  onProgressStage?: (stage: RecipeProgressStage) => void
  signal?: AbortSignal
  now?: Date
}) => Promise<RecipeGenerationResult>

export const recipeGenerationErrors = {
  AI_AUTH_FAILED: { retryable: false, userMessage: '食谱整理服务暂不可用，请稍后再试' },
  AI_QUOTA_EXHAUSTED: { retryable: false, userMessage: '食谱整理服务暂不可用，请稍后再试' },
  AI_BAD_REQUEST: { retryable: false, userMessage: '食谱内容暂时无法整理，请修改后重试' },
  AI_RATE_LIMITED: { retryable: true, userMessage: '当前整理人数较多，请稍后重试' },
  AI_UPSTREAM_ERROR: { retryable: true, userMessage: '食谱整理服务繁忙，请稍后重试' },
  AI_NETWORK_ERROR: { retryable: true, userMessage: '食谱整理连接超时，请稍后重试' },
  AI_TIMEOUT: { retryable: true, userMessage: '食谱整理超时，请稍后重试' },
  AI_OUTPUT_INVALID: { retryable: true, userMessage: '食谱整理结果异常，请稍后重试' },
  JOB_INPUT_INVALID: { retryable: false, userMessage: '食谱原文无效，请重新提交' },
} as const

export type RecipeGenerationErrorCode = keyof typeof recipeGenerationErrors

export type OutputValidationDiagnostic = {
  validationStage: 'response_decode' | 'meal_edit_validation'
  validationRule: string
  fieldPath?: string
  changedFields?: string[]
}

export class RecipeGenerationError extends Error {
  constructor(
    readonly code: RecipeGenerationErrorCode,
    readonly userMessage: string,
    readonly retryable: boolean,
    readonly invocation: RecipeInvocationMetrics,
    readonly validation?: OutputValidationDiagnostic,
  ) {
    super(code)
  }

  static fromCode(
    code: RecipeGenerationErrorCode,
    invocation: RecipeInvocationMetrics,
    validation?: OutputValidationDiagnostic,
  ) {
    const { userMessage, retryable } = recipeGenerationErrors[code]
    return new RecipeGenerationError(code, userMessage, retryable, invocation, validation)
  }
}
