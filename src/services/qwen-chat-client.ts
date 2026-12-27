/**
 * [INPUT]: 使用模型路由、版本化指令、公共流式会话和原生 fetch。
 * [OUTPUT]: 通过阿里云百炼 OpenAI 兼容 Chat Completions 流式读取文本或图片分析结果、缓存与推理用量及脱敏错误。
 * [POS]: Qwen（百炼）模型的协议适配层，支持隐式上下文缓存观测与按字段递增进度上报。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  type AiModelInvokeOptions,
  createStreamingInvocationSession,
  httpErrorCode,
  type ResponsesInput,
  type ResponsesTextFormat,
  readErrorSnippet,
  readEventStream,
  tokenCount,
} from './ai-client-shared.js'
import type { RecipeInvocationMetrics } from './recipe-generator.js'

type ChatCompletionUsage = {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  total_tokens?: unknown
  prompt_tokens_details?: { cached_tokens?: unknown }
  completion_tokens_details?: { reasoning_tokens?: unknown }
}

type ChatCompletionChunk = {
  id?: unknown
  error?: { code?: unknown; message?: unknown }
  choices?: {
    delta?: {
      content?: unknown
      reasoning_content?: unknown
    }
    finish_reason?: unknown
  }[]
  usage?: ChatCompletionUsage
}

type ChatMessage =
  | { role: 'system'; content: string }
  | {
      role: 'user'
      content: string | ({ type: 'image_url'; image_url: { url: string } } | { type: 'text'; text: string })[]
    }

function buildMessages(instructions: string, input: ResponsesInput): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: instructions }]
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
    return messages
  }
  for (const item of input) {
    const parts: ({ type: 'image_url'; image_url: { url: string } } | { type: 'text'; text: string })[] =
      item.content.map((part) => ({
        type: 'image_url',
        image_url: { url: part.image_url },
      }))
    // 兼容 OpenAI 视觉协议及 json_object 模式要求，附加极短 JSON 触发提示
    parts.push({ type: 'text', text: '请按系统要求分析图片并返回 JSON。' })
    messages.push({ role: 'user', content: parts })
  }
  return messages
}

function buildResponseFormat(textFormat: ResponsesTextFormat) {
  if (textFormat.type === 'json_object') {
    return { type: 'json_object' }
  }
  return {
    type: 'json_schema',
    json_schema: {
      name: textFormat.name,
      strict: textFormat.strict,
      schema: textFormat.schema,
    },
  }
}

function readUsage(invocation: RecipeInvocationMetrics, usage?: ChatCompletionUsage) {
  if (!usage) return
  invocation.inputTokens = tokenCount(usage.prompt_tokens) ?? invocation.inputTokens
  invocation.outputTokens = tokenCount(usage.completion_tokens) ?? invocation.outputTokens
  invocation.reasoningTokens =
    tokenCount(usage.completion_tokens_details?.reasoning_tokens) ?? invocation.reasoningTokens
  invocation.totalTokens = tokenCount(usage.total_tokens) ?? invocation.totalTokens
}

export async function invokeQwenChatCompletions(options: AiModelInvokeOptions) {
  const { route, instructions, input, textFormat = { type: 'json_object' }, fetchImpl = fetch } = options
  const session = createStreamingInvocationSession(options)
  let usage: ChatCompletionUsage | undefined
  let status = 'request_failed'

  try {
    const url = new URL(route.baseUrl)
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`
    session.notifyStart()
    const response = await fetchImpl(url.href, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${route.apiKey}`,
      },
      body: JSON.stringify({
        model: route.model,
        messages: buildMessages(instructions, input),
        stream: true,
        stream_options: { include_usage: true },
        temperature: route.temperature,
        top_p: route.topP,
        max_tokens: route.maxOutputTokens,
        reasoning_effort: route.reasoningEffort,
        response_format: buildResponseFormat(textFormat),
      }),
      signal: session.controller.signal,
    })
    session.invocation.providerRequestId =
      response.headers.get('x-request-id') ?? response.headers.get('x-dashscope-request-id')
    session.controller.signal.throwIfAborted()
    if (!response.ok) {
      const snippet = await readErrorSnippet(response)
      throw session.failure(httpErrorCode(response.status, snippet))
    }
    if (!response.body) throw session.invalidOutput('MISSING_RESPONSE_BODY')

    let outputText = ''
    let finishReason: string | null = null
    let sawDone = false

    await readEventStream(response.body, session.controller.signal, session.resetIdle, (line) => {
      if (!line.startsWith('data:')) return
      const data = line.slice(5).trim()
      if (data === '') return
      if (data === '[DONE]') {
        sawDone = true
        return
      }
      let chunk: ChatCompletionChunk | null
      try {
        chunk = JSON.parse(data)
      } catch {
        throw session.invalidOutput('INVALID_STREAM_EVENT_JSON')
      }
      if (!chunk || typeof chunk !== 'object') {
        throw session.invalidOutput('INVALID_STREAM_EVENT_JSON')
      }
      if (!session.invocation.providerRequestId && typeof chunk.id === 'string' && chunk.id.trim()) {
        session.invocation.providerRequestId = chunk.id
      }
      if (chunk.error) {
        status = 'chat.failed'
        throw session.failure('AI_UPSTREAM_ERROR')
      }
      if (chunk.usage) {
        usage = chunk.usage
        readUsage(session.invocation, usage)
      }
      const choice = chunk.choices?.[0]
      if (!choice) return
      const contentDelta = choice.delta?.content
      if (typeof contentDelta === 'string' && contentDelta.length > 0) {
        session.beginOutput(contentDelta)
        outputText += contentDelta
        session.advanceStages(outputText)
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
        finishReason = choice.finish_reason
      }
    })

    if (finishReason === 'length') {
      status = 'chat.incomplete'
      throw session.invalidOutput('RESPONSE_INCOMPLETE')
    }
    if (finishReason === 'content_filter') {
      status = 'chat.content_filter'
      throw session.invalidOutput('CONTENT_FILTERED')
    }
    if (finishReason !== 'stop' && !sawDone) {
      throw session.invalidOutput('MISSING_COMPLETED_EVENT')
    }

    status = 'chat.completed'
    return session.decodeJsonOutput(outputText)
  } catch (error) {
    throw session.toGenerationError(error)
  } finally {
    const hit = tokenCount(usage?.prompt_tokens_details?.cached_tokens)
    const inputCount = session.invocation.inputTokens
    const miss = inputCount !== null && hit !== null && inputCount >= hit ? inputCount - hit : null
    session.finalize({ status, cacheHitTokens: hit, cacheMissTokens: miss })
  }
}
