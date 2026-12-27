/**
 * [INPUT]: 使用模型路由、版本化指令、公共流式会话和原生 fetch。
 * [OUTPUT]: 流式读取 DeepSeek Responses 结果、用量和脱敏错误，按字段上报整理进度。
 * [POS]: DeepSeek Responses API 的适配层。外部取消产生可重试错误。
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

export type { ResponsesInput, ResponsesTextFormat }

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

function readUsage(invocation: RecipeInvocationMetrics, usage?: DeepSeekUsage) {
  if (!usage) return
  invocation.inputTokens = tokenCount(usage.input_tokens) ?? tokenCount(usage.prompt_tokens) ?? invocation.inputTokens
  invocation.outputTokens = tokenCount(usage.output_tokens) ?? invocation.outputTokens
  invocation.reasoningTokens = tokenCount(usage.output_tokens_details?.reasoning_tokens) ?? invocation.reasoningTokens
  invocation.totalTokens = tokenCount(usage.total_tokens) ?? invocation.totalTokens
}

export async function invokeDeepSeekResponses(options: AiModelInvokeOptions) {
  const { route, instructions, input, textFormat = { type: 'json_object' }, fetchImpl = fetch } = options
  const session = createStreamingInvocationSession(options)
  let usage: DeepSeekUsage | undefined
  let status = 'request_failed'

  try {
    const url = new URL(route.baseUrl)
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/responses`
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
        instructions,
        input,
        stream: true,
        temperature: route.temperature,
        top_p: route.topP,
        max_output_tokens: route.maxOutputTokens,
        reasoning: { effort: route.reasoningEffort },
        text: { format: textFormat },
      }),
      signal: session.controller.signal,
    })
    session.invocation.providerRequestId = response.headers.get('x-request-id')
    session.controller.signal.throwIfAborted()
    if (!response.ok) {
      const snippet = await readErrorSnippet(response)
      throw session.failure(httpErrorCode(response.status, snippet))
    }
    if (!response.body) throw session.invalidOutput('MISSING_RESPONSE_BODY')

    let completed = false
    let outputText = ''
    await readEventStream(response.body, session.controller.signal, session.resetIdle, (line) => {
      if (!line.startsWith('data:')) return
      const data = line.slice(5).trim()
      if (data === '' || data === '[DONE]') return
      let event: DeepSeekEvent | null
      try {
        event = JSON.parse(data)
      } catch {
        throw session.invalidOutput('INVALID_STREAM_EVENT_JSON')
      }

      switch (event?.type) {
        case 'response.output_text.delta':
          if (typeof event.delta === 'string') {
            session.beginOutput(event.delta)
            outputText += event.delta
            session.advanceStages(outputText)
          }
          break
        case 'response.output_text.done':
          if (!session.hasReceivedDelta() && typeof event.text === 'string') {
            session.beginOutput(event.text)
            outputText = event.text
          }
          break
        case 'response.completed':
          usage = event.response?.usage
          status = event.type
          readUsage(session.invocation, usage)
          completed = true
          break
        case 'response.incomplete':
          usage = event.response?.usage
          status = event.type
          readUsage(session.invocation, usage)
          throw session.invalidOutput('RESPONSE_INCOMPLETE')
        case 'response.failed':
          usage = event.response?.usage
          status = event.type
          readUsage(session.invocation, usage)
          throw session.failure('AI_UPSTREAM_ERROR')
      }
    })

    if (!completed) throw session.invalidOutput('MISSING_COMPLETED_EVENT')
    return session.decodeJsonOutput(outputText)
  } catch (error) {
    throw session.toGenerationError(error)
  } finally {
    const hit = tokenCount(usage?.input_tokens_details?.cached_tokens) ?? tokenCount(usage?.prompt_cache_hit_tokens)
    const inputCount = session.invocation.inputTokens
    const miss =
      tokenCount(usage?.prompt_cache_miss_tokens) ??
      (inputCount !== null && hit !== null && inputCount >= hit ? inputCount - hit : null)
    session.finalize({ status, cacheHitTokens: hit, cacheMissTokens: miss })
  }
}
