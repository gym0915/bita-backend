/**
 * [INPUT]: 使用食谱模型路由、入谱指令与通用 Responses 客户端。
 * [OUTPUT]: 锁定指定菜名，返回通过食谱 v1 校验的内容和调用用量。
 * [POS]: 透传取消信号。将模型结果转换为食谱 Worker 所需的结果。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { RECIPE_PROMPT_VERSION } from '../prompts/recipe-prompt.js'
import { recipeContentSchema } from '../schemas/recipe.js'
import { invokeDeepSeekResponses } from './deepseek-responses-client.js'
import { RecipeGenerationError, type RecipeGenerator, type RecipeModelRouter } from './recipe-generator.js'

export function createDeepSeekRecipeGenerator({
  routeModel,
  instructions,
  idleTimeoutMs,
  totalTimeoutMs,
  fetchImpl = fetch,
}: {
  routeModel: RecipeModelRouter
  instructions: string
  idleTimeoutMs: number
  totalTimeoutMs: number
  fetchImpl?: typeof fetch
}): RecipeGenerator {
  return async ({
    now = new Date(),
    jobId,
    userId,
    sourceText,
    title,
    attemptNumber,
    maxAttempts,
    onProgressStage,
    signal,
  }) => {
    const result = await invokeDeepSeekResponses({
      route: routeModel({
        now,
        jobId,
        userId,
        ...(attemptNumber !== undefined ? { attemptNumber } : {}),
        ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      }),
      instructions,
      input: sourceText,
      promptVersion: RECIPE_PROMPT_VERSION,
      idleTimeoutMs,
      totalTimeoutMs,
      fetchImpl,
      signal,
      onProgressStage,
    })
    const rawContent =
      title && typeof result.content === 'object' && result.content !== null
        ? { ...result.content, name: title }
        : result.content
    const content = recipeContentSchema.safeParse(rawContent)
    if (!content.success) throw RecipeGenerationError.fromCode('AI_OUTPUT_INVALID', result.invocation)
    return { content: content.data, invocation: result.invocation }
  }
}
