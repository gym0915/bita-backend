/**
 * [INPUT]: 使用食谱模型路由、入谱指令与通用 Responses 客户端。
 * [OUTPUT]: 按简单食谱标记动态关闭思考，锁定指定菜名，返回通过食谱 v1 校验的内容和调用用量。
 * [POS]: 透传取消信号。将模型结果转换为食谱 Worker 所需的结果。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { RECIPE_PROMPT_VERSION } from '../prompts/recipe-prompt.js'
import { recipeContentSchema } from '../schemas/recipe.js'
import { invokeDeepSeekResponses } from './deepseek-responses-client.js'
import { RecipeGenerationError, type RecipeGenerator, type RecipeModelRouter } from './recipe-generator.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function collectStepTips(raw: Record<string, unknown>): string[] {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const section of ['preparation', 'steps'] as const) {
    const items = raw[section]
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!isRecord(item) || !Array.isArray(item.tips)) continue
      for (const tip of item.tips) {
        if (typeof tip !== 'string') continue
        const trimmed = tip.trim()
        if (!trimmed || seen.has(trimmed)) continue
        seen.add(trimmed)
        merged.push(trimmed)
      }
    }
  }
  return merged
}

function normalizeUtensilUses(uses: unknown): unknown {
  if (!Array.isArray(uses)) return uses
  return uses.map((use) => {
    if (typeof use === 'string') return { at: use, anchor: null }
    if (isRecord(use) && !('anchor' in use)) return { ...use, anchor: null }
    return use
  })
}

export function normalizeRecipeContent(raw: unknown, title?: string | null): unknown {
  if (!isRecord(raw)) return raw
  const normalized: Record<string, unknown> = {
    ...raw,
    ...(title ? { name: title } : {}),
    id: typeof raw.id === 'string' ? raw.id : '',
    tips: Array.isArray(raw.tips) ? raw.tips : collectStepTips(raw),
  }
  if (isRecord(raw.time) && typeof raw.time.basis !== 'string') {
    normalized.time = { ...raw.time, basis: '' }
  }
  if (Array.isArray(raw.equipment)) {
    normalized.equipment = raw.equipment.map((item) =>
      isRecord(item)
        ? {
            ...item,
            required: typeof item.required === 'boolean' ? item.required : false,
            uses: normalizeUtensilUses(item.uses),
          }
        : item,
    )
  }
  if (Array.isArray(raw.tools)) {
    normalized.tools = raw.tools.map((item) =>
      isRecord(item) ? { ...item, uses: normalizeUtensilUses(item.uses) } : item,
    )
  }
  return normalized
}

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
    simpleRecipe,
    title,
    attemptNumber,
    maxAttempts,
    onProgressStage,
    signal,
  }) => {
    const route = routeModel({
      now,
      jobId,
      userId,
      ...(attemptNumber !== undefined ? { attemptNumber } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    })
    const recipeComplexity: 'simple' | 'complex' = simpleRecipe ? 'simple' : 'complex'
    const result = await invokeDeepSeekResponses({
      jobType: 'recipe_generate',
      jobId,
      attemptNumber,
      recipeComplexity,
      route: simpleRecipe ? { ...route, reasoningEffort: 'none' } : route,
      instructions,
      input: sourceText,
      promptVersion: RECIPE_PROMPT_VERSION,
      idleTimeoutMs,
      totalTimeoutMs,
      fetchImpl,
      signal,
      onProgressStage,
    })
    const rawContent = normalizeRecipeContent(result.content, title)
    const content = recipeContentSchema.safeParse(rawContent)
    if (!content.success) throw RecipeGenerationError.fromCode('AI_OUTPUT_INVALID', result.invocation)
    return { content: content.data, invocation: result.invocation }
  }
}
