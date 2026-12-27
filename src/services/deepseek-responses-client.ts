/**
 * [INPUT]: 使用模型路由、版本化指令和原生 fetch。
 * [OUTPUT]: 流式读取 Responses 结果、用量和脱敏错误，按字段上报整理进度。
 * [POS]: DeepSeek Responses API 的适配层。外部取消产生可重试错误。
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

type DeepSeekUsage = {
  input_tokens_details?: { cached_tokens?: unknown }
  prompt_cache_hit_tokens?: unknown
  prompt_cache_miss_tokens?: unknown
  prompt_tokens?: unknown
  input_tokens?: unknown
  output_tokens?: unknown
  output_tokens_details?: { reasoning_tokens?: unknown }
  total_tokens?: unknown
}

type DeepSeekEvent = {
  type?: string
  delta?: unknown
  text?: unknown
  response?: { usage?: DeepSeekUsage }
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

function isQuotaExhaustedBody(snippet: string): boolean {
  if (!snippet) return false
  const lower = snippet.toLowerCase()
  return QUOTA_EXHAUSTED_PATTERNS.some((pattern) => lower.includes(pattern))
}

async function readErrorSnippet(response: Response): Promise<string> {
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

function httpErrorCode(status: number, bodySnippet = ''): RecipeGenerationErrorCode {
  if (status === 402) return 'AI_QUOTA_EXHAUSTED'
  if ((status === 400 || status === 401 || status === 403 || status === 429) && isQuotaExhaustedBody(bodySnippet)) {
    return 'AI_QUOTA_EXHAUSTED'
  }
  if (status === 401 || status === 403) return 'AI_AUTH_FAILED'
  if (status === 400 || status === 422) return 'AI_BAD_REQUEST'
  if (status === 429) return 'AI_RATE_LIMITED'
  return 'AI_UPSTREAM_ERROR'
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null
}

function readUsage(invocation: RecipeInvocationMetrics, usage?: DeepSeekUsage) {
  if (!usage) return
  invocation.inputTokens = tokenCount(usage.input_tokens) ?? tokenCount(usage.prompt_tokens) ?? invocation.inputTokens
  invocation.outputTokens = tokenCount(usage.output_tokens) ?? invocation.outputTokens
  invocation.reasoningTokens = tokenCount(usage.output_tokens_details?.reasoning_tokens) ?? invocation.reasoningTokens
  invocation.totalTokens = tokenCount(usage.total_tokens) ?? invocation.totalTokens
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

function extractJsonObject(text: string): unknown {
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

async function readEventStream(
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

export async function invokeDeepSeekResponses({
  route,
  jobType,
  jobId,
  attemptNumber,
  recipeComplexity,
  promptVersion,
  instructions,
  input,
  textFormat = { type: 'json_object' },
  idleTimeoutMs,
  totalTimeoutMs,
  fetchImpl = fetch,
  signal,
  onProgressStage,
}: {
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
}) {
  let usage: DeepSeekUsage | undefined
  let status = 'request_failed'
  const start = performance.now()
  const invocation: RecipeInvocationMetrics = {
    provider: route.provider,
    model: route.model,
    promptVersion,
    providerRequestId: null,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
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

  try {
    const url = new URL(route.baseUrl)
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/responses`
    onProgressStage?.(route.reasoningEffort === 'none' ? 'awaiting_output' : 'thinking')
    const response = await fetchImpl(url.href, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${route.apiKey}`,
      },
      body: JSON.stringify({
        model: route.model,
        instructions,
        input,
        stream: true,
        temperature: route.temperature,
        top_p: route.topP,
        max_output_tokens: route.maxOutputTokens,
        reasoning: { effort: route.reasoningEffort },
        text: { format: textFormat },
      }),
      signal: controller.signal,
    })
    invocation.providerRequestId = response.headers.get('x-request-id')
    controller.signal.throwIfAborted()
    if (!response.ok) {
      const snippet = await readErrorSnippet(response)
      throw failure(httpErrorCode(response.status, snippet))
    }
    if (!response.body) throw invalidOutput('MISSING_RESPONSE_BODY')

    let completed = false
    let receivedDelta = false
    const beginOutput = (text: string) => {
      if (receivedDelta || !text.trim()) return
      receivedDelta = true
      onProgressStage?.('generating')
    }
    let outputText = ''
    let stageIndex = -1
    const stages = [
      { stage: 'structuring_prep', keys: ['"preparation"'] },
      { stage: 'structuring_steps', keys: ['"steps"'] },
      { stage: 'extracting_ingredients', keys: ['"ingredients"'] },
      { stage: 'polishing', keys: ['"time"', '"equipment"', '"tips"'] },
    ] as const
    await readEventStream(response.body, controller.signal, resetIdle, (line) => {
      if (!line.startsWith('data:')) return
      const data = line.slice(5).trim()
      if (data === '' || data === '[DONE]') return
      let event: DeepSeekEvent | null
      try {
        event = JSON.parse(data)
      } catch {
        throw invalidOutput('INVALID_STREAM_EVENT_JSON')
      }

      switch (event?.type) {
        case 'response.output_text.delta':
          if (typeof event.delta === 'string') {
            beginOutput(event.delta)
            outputText += event.delta
            for (let i = stageIndex + 1; i < stages.length; i += 1) {
              if (stages[i].keys.some((key) => outputText.includes(key))) {
                stageIndex = i
                onProgressStage?.(stages[i].stage)
              }
            }
          }
          break
        case 'response.output_text.done':
          if (!receivedDelta && typeof event.text === 'string') {
            beginOutput(event.text)
            outputText = event.text
          }
          break
        case 'response.completed':
          usage = event.response?.usage
          status = event.type
          readUsage(invocation, usage)
          completed = true
          break
        case 'response.incomplete':
          usage = event.response?.usage
          status = event.type
          readUsage(invocation, usage)
          throw invalidOutput('RESPONSE_INCOMPLETE')
        case 'response.failed':
          usage = event.response?.usage
          status = event.type
          readUsage(invocation, usage)
          throw failure('AI_UPSTREAM_ERROR')
      }
    })

    if (!completed) throw invalidOutput('MISSING_COMPLETED_EVENT')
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
  } catch (error) {
    if (signal?.aborted) throw failure('AI_NETWORK_ERROR')
    if (controller.signal.aborted) throw failure('AI_TIMEOUT')
    if (error instanceof RecipeGenerationError) throw error
    throw failure('AI_NETWORK_ERROR')
  } finally {
    signal?.removeEventListener('abort', abort)
    clearTimeout(idleTimer)
    clearTimeout(totalTimer)
    const hit = tokenCount(usage?.input_tokens_details?.cached_tokens) ?? tokenCount(usage?.prompt_cache_hit_tokens)
    const inputCount = invocation.inputTokens
    const miss =
      tokenCount(usage?.prompt_cache_miss_tokens) ??
      (inputCount !== null && hit !== null && inputCount >= hit ? inputCount - hit : null)
    workerLogger.info({
      event: 'model_usage',
      jobType,
      jobId,
      attemptNumber,
      ...(recipeComplexity ? { recipeComplexity } : {}),
      reasoningEffort: route.reasoningEffort,
      ...metrics(),
      status,
      cacheHitTokens: hit,
      cacheMissTokens: miss,
    })
  }
}
