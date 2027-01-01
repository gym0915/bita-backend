/**
 * [INPUT]: 使用结构化日志、食谱进度契约、模型路由和生成器错误类型。
 * [OUTPUT]: 提供跨模型协议共享的流式请求会话、双超时控制、SSE 读取、JSON 提取、错误分类、缓存用量解析和用量日志。
 * [POS]: DeepSeek Responses 与 Qwen Chat Completions 适配层的公共底层模块。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { workerLogger } from '../lib/logger.js'
import type { RecipeProgressStage } from '../schemas/jobs.js'
import {
  RecipeGenerationError,
  type RecipeGenerationErrorCode,
  type RecipeInvocationMetrics,
  type RecipeModelRoute,
} from './recipe-generator.js'

export type ResponsesInput =
  | string
  | {
      role: 'user'
      content: { type: 'input_image'; image_url: string }[]
    }[]

export type ResponsesTextFormat =
  | { type: 'json_object' }
  | {
      type: 'json_schema'
      name: string
      strict: true
      schema: object
    }

export type AiModelInvokeOptions = {
  route: RecipeModelRoute
  jobType?: string
  jobId?: string
  attemptNumber?: number
  recipeComplexity?: 'simple' | 'complex'
  promptVersion: string
  instructions: string
  input: ResponsesInput
  textFormat?: ResponsesTextFormat
  idleTimeoutMs: number
  totalTimeoutMs: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  onProgressStage?: (stage: RecipeProgressStage) => void
}

const QUOTA_EXHAUSTED_PATTERNS = [
  'insufficient_balance',
  'insufficient_quota',
  'arrearage',
  'quota_exceeded',
  'account_overdue',
  'balance_not_enough',
  '余额不足',
  '欠费',
] as const

const MAX_ERROR_SNIPPET_BYTES = 4096

const RECIPE_PROGRESS_STAGES = [
  { stage: 'structuring_prep', keys: ['"preparation"'] },
  { stage: 'structuring_steps', keys: ['"steps"'] },
  { stage: 'extracting_ingredients', keys: ['"ingredients"'] },
  { stage: 'polishing', keys: ['"time"', '"equipment"', '"tips"'] },
] as const

function isQuotaExhaustedBody(snippet: string): boolean {
  if (!snippet) return false
  const lower = snippet.toLowerCase()
  return QUOTA_EXHAUSTED_PATTERNS.some((pattern) => lower.includes(pattern))
}

export async function readErrorSnippet(response: Response): Promise<string> {
  const body = response.body
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let collected = ''
  let bytes = 0
  try {
    while (bytes < MAX_ERROR_SNIPPET_BYTES) {
      const { value, done } = await reader.read()
      if (done || !value) break
      const remain = MAX_ERROR_SNIPPET_BYTES - bytes
      const slice = value.byteLength > remain ? value.subarray(0, remain) : value
      collected += decoder.decode(slice, { stream: true })
      bytes += slice.byteLength
    }
    collected += decoder.decode()
    return collected
  } catch {
    return collected
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export function httpErrorCode(status: number, bodySnippet = ''): RecipeGenerationErrorCode {
  if (status === 402) return 'AI_QUOTA_EXHAUSTED'
  if ((status === 400 || status === 401 || status === 403 || status === 429) && isQuotaExhaustedBody(bodySnippet)) {
    return 'AI_QUOTA_EXHAUSTED'
  }
  if (status === 401 || status === 403) return 'AI_AUTH_FAILED'
  if (status === 400 || status === 422) return 'AI_BAD_REQUEST'
  if (status === 429) return 'AI_RATE_LIMITED'
  return 'AI_UPSTREAM_ERROR'
}

export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null
}

export function readCacheUsage(
  invocation: RecipeInvocationMetrics,
  usage: { prompt_cache_hit_tokens?: unknown; prompt_cache_miss_tokens?: unknown },
  cachedTokens: unknown,
) {
  const hit = tokenCount(usage.prompt_cache_hit_tokens) ?? tokenCount(cachedTokens)
  const input = invocation.inputTokens
  invocation.cacheHitTokens = hit
  invocation.cacheMissTokens =
    tokenCount(usage.prompt_cache_miss_tokens) ?? (input !== null && hit !== null && input >= hit ? input - hit : null)
}

function findObjectEnd(text: string, start: number) {
  let depth = 0
  let quoted = false
  let escaped = false

  for (let i = start; i < text.length; i += 1) {
    const char = text[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else {
      if (char === '"') quoted = true
      if (char === '{') depth += 1
      if (char === '}') {
        depth -= 1
        if (depth === 0) return i + 1
      }
    }
  }
  return -1
}

export function extractJsonObject(text: string): unknown {
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor)
    if (start === -1) break
    const end = findObjectEnd(text, start)
    if (end === -1) break
    try {
      return JSON.parse(text.slice(start, end))
    } catch {
      cursor = end
    }
  }
  throw new SyntaxError()
}

export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onChunk: () => void,
  onLine: (line: string) => void,
) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })

  try {
    signal.throwIfAborted()
    while (true) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        finished = true
        break
      }
      if (!value.length) continue
      onChunk()
      const lines = (buffer + decoder.decode(value, { stream: true })).split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) onLine(line)
    }
    const finalLine = buffer + decoder.decode()
    if (finalLine) onLine(finalLine)
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!finished && !signal.aborted) cancel()
    reader.releaseLock()
  }
}

export function createStreamingInvocationSession({
  route,
  jobType,
  jobId,
  attemptNumber,
  recipeComplexity,
  promptVersion,
  idleTimeoutMs,
  totalTimeoutMs,
  signal,
  onProgressStage,
}: Pick<
  AiModelInvokeOptions,
  | 'route'
  | 'jobType'
  | 'jobId'
  | 'attemptNumber'
  | 'recipeComplexity'
  | 'promptVersion'
  | 'idleTimeoutMs'
  | 'totalTimeoutMs'
  | 'signal'
  | 'onProgressStage'
>) {
  const start = performance.now()
  const invocation: RecipeInvocationMetrics = {
    provider: route.provider,
    model: route.model,
    promptVersion,
    providerRequestId: null,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cacheHitTokens: null,
    cacheMissTokens: null,
    totalTokens: null,
    latencyMs: 0,
  }
  const metrics = () => ({ ...invocation, latencyMs: Math.round(performance.now() - start) })
  const failure = (code: RecipeGenerationErrorCode) => RecipeGenerationError.fromCode(code, metrics())
  const invalidOutput = (validationRule: string) =>
    RecipeGenerationError.fromCode('AI_OUTPUT_INVALID', metrics(), {
      validationStage: 'response_decode',
      validationRule,
    })

  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const totalTimer = setTimeout(abort, totalTimeoutMs)
  let idleTimer = setTimeout(abort, idleTimeoutMs)
  const resetIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(abort, idleTimeoutMs)
  }

  let receivedDelta = false
  let stageIndex = -1
  const notifyStart = () => {
    onProgressStage?.(route.reasoningEffort === 'none' ? 'awaiting_output' : 'thinking')
  }
  const beginOutput = (text: string) => {
    if (receivedDelta || !text.trim()) return
    receivedDelta = true
    onProgressStage?.('generating')
  }
  const advanceStages = (accumulatedText: string) => {
    for (let i = stageIndex + 1; i < RECIPE_PROGRESS_STAGES.length; i += 1) {
      if (RECIPE_PROGRESS_STAGES[i].keys.some((key) => accumulatedText.includes(key))) {
        stageIndex = i
        onProgressStage?.(RECIPE_PROGRESS_STAGES[i].stage)
      }
    }
  }

  const decodeJsonOutput = (outputText: string) => {
    if (!outputText.trim()) throw invalidOutput('EMPTY_OUTPUT_TEXT')
    try {
      const content = extractJsonObject(outputText)
      return { content, invocation: metrics() }
    } catch {
      if (process.env.NODE_ENV !== 'production' && !process.env.NODE_TEST_CONTEXT) {
        console.error('\n========== [模型原始输出无法解析为 JSON] ==========')
        console.error(outputText)
        console.error('==================================================\n')
      }
      throw invalidOutput('OUTPUT_JSON_OBJECT_INVALID')
    }
  }

  const toGenerationError = (error: unknown): RecipeGenerationError => {
    if (signal?.aborted) return failure('AI_NETWORK_ERROR')
    if (controller.signal.aborted) return failure('AI_TIMEOUT')
    if (error instanceof RecipeGenerationError) return error
    return failure('AI_NETWORK_ERROR')
  }

  const finalize = (status: string) => {
    signal?.removeEventListener('abort', abort)
    clearTimeout(idleTimer)
    clearTimeout(totalTimer)
    workerLogger.info({
      event: 'model_usage',
      jobType,
      jobId,
      attemptNumber,
      ...(recipeComplexity ? { recipeComplexity } : {}),
      reasoningEffort: route.reasoningEffort,
      ...metrics(),
      status,
    })
  }

  return {
    invocation,
    controller,
    resetIdle,
    metrics,
    failure,
    invalidOutput,
    notifyStart,
    beginOutput,
    advanceStages,
    hasReceivedDelta: () => receivedDelta,
    decodeJsonOutput,
    toGenerationError,
    finalize,
  }
}
