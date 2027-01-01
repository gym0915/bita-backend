/**
 * [INPUT]: 使用测试 fetch、OpenAI 兼容 Chat Completions SSE 流和模型路由。
 * [OUTPUT]: 验证 Qwen 文本/多模态请求、json_schema、缓存用量日志、错误分类、超时与 provider 路由分发。
 * [POS]: 独立验证 Qwen（百炼）协议适配与统一模型门面，测试期间不发送网络请求。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { RECIPE_PROMPT_VERSION } from '../prompts/recipe-prompt.js'
import { invokeAiModel } from './ai-model-client.js'
import { invokeQwenChatCompletions } from './qwen-chat-client.js'
import { RecipeGenerationError, type RecipeGenerationErrorCode, type RecipeModelRoute } from './recipe-generator.js'

const qwenRoute: RecipeModelRoute = {
  provider: 'qwen',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKey: 'test-qwen-key',
  model: 'qwen3.7-plus',
  reasoningEffort: 'low',
  temperature: 0.2,
  topP: 1,
  maxOutputTokens: 131_072,
}

const instructions = '请按系统指令输出 JSON 对象'
const encoder = new TextEncoder()
const headers = { 'x-dashscope-request-id': 'dashscope-req-1', 'Content-Type': 'text/event-stream' }

function sseChunk(payload: object) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

async function expectError(
  pending: Promise<unknown>,
  code: RecipeGenerationErrorCode,
  {
    retryable = true,
    requestId = 'dashscope-req-1',
    validationRule,
  }: {
    retryable?: boolean
    requestId?: string | null
    validationRule?: string
  } = {},
) {
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof RecipeGenerationError)
    assert.equal(error.code, code)
    assert.equal(error.retryable, retryable)
    assert.equal(error.invocation.provider, 'qwen')
    assert.equal(error.invocation.model, 'qwen3.7-plus')
    assert.equal(error.invocation.providerRequestId, requestId)
    if (validationRule) {
      assert.equal(error.validation?.validationRule, validationRule)
    }
    return true
  })
}

test('Qwen 文本流式请求按 OpenAI Chat Completions 发送参数，拼接 UTF-8 分片并统计隐式缓存与思考用量', async (t) => {
  const logs = t.mock.method(console, 'log', () => {})
  const stages: string[] = []
  const json = JSON.stringify({
    name: '番茄炒蛋',
    preparation: [],
    steps: [],
    ingredients: [],
    tips: [],
  })
  const stream = [
    ': keep-alive\n',
    sseChunk({
      id: 'chatcmpl-1',
      choices: [{ delta: { reasoning_content: '先分析食材与步骤' }, finish_reason: null }],
    }),
    sseChunk({
      id: 'chatcmpl-1',
      choices: [{ delta: { content: json.slice(0, 22) }, finish_reason: null }],
    }),
    sseChunk({
      id: 'chatcmpl-1',
      choices: [{ delta: { content: json.slice(22) }, finish_reason: null }],
    }),
    sseChunk({
      id: 'chatcmpl-1',
      choices: [{ delta: {}, finish_reason: 'stop' }],
    }),
    sseChunk({
      id: 'chatcmpl-1',
      choices: [],
      usage: {
        prompt_tokens: 1500,
        completion_tokens: 320,
        total_tokens: 1820,
        prompt_tokens_details: { cached_tokens: 1200 },
        completion_tokens_details: { reasoning_tokens: 180 },
      },
    }),
    'data: [DONE]\n\n',
  ].join('')

  const result = await invokeQwenChatCompletions({
    route: qwenRoute,
    jobType: 'recipe_generate',
    jobId: 'job-qwen-1',
    attemptNumber: 1,
    recipeComplexity: 'complex',
    promptVersion: RECIPE_PROMPT_VERSION,
    instructions,
    input: '切番茄打鸡蛋',
    idleTimeoutMs: 1000,
    totalTimeoutMs: 2000,
    onProgressStage: (stage) => stages.push(stage),
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
      assert.equal(init?.method, 'POST')
      const reqHeaders = new Headers(init?.headers)
      assert.equal(reqHeaders.get('authorization'), 'Bearer test-qwen-key')
      assert.equal(reqHeaders.get('accept'), 'text/event-stream')
      assert.equal(reqHeaders.get('content-type'), 'application/json')
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: 'qwen3.7-plus',
        messages: [
          { role: 'system', content: instructions },
          { role: 'user', content: '切番茄打鸡蛋' },
        ],
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0.2,
        top_p: 1,
        max_tokens: 131_072,
        reasoning_effort: 'low',
        response_format: { type: 'json_object' },
      })
      const bytes = encoder.encode(stream)
      const body = new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 11) controller.enqueue(bytes.slice(i, i + 11))
          controller.close()
        },
      })
      return new Response(body, { headers })
    },
  })

  assert.deepEqual(result.content, { name: '番茄炒蛋', preparation: [], steps: [], ingredients: [], tips: [] })
  assert.deepEqual(result.invocation, {
    provider: 'qwen',
    model: 'qwen3.7-plus',
    promptVersion: RECIPE_PROMPT_VERSION,
    providerRequestId: 'dashscope-req-1',
    inputTokens: 1500,
    outputTokens: 320,
    reasoningTokens: 180,
    cacheHitTokens: 1200,
    cacheMissTokens: 300,
    totalTokens: 1820,
    latencyMs: result.invocation.latencyMs,
  })
  assert.deepEqual(stages, [
    'thinking',
    'generating',
    'structuring_prep',
    'structuring_steps',
    'extracting_ingredients',
    'polishing',
  ])
  const usageLog = JSON.parse(String(logs.mock.calls.at(-1)?.arguments[0]))
  assert.equal(usageLog.event, 'model_usage')
  assert.equal(usageLog.provider, 'qwen')
  assert.equal(usageLog.cacheHitTokens, 1200)
  assert.equal(usageLog.cacheMissTokens, 300)
  assert.equal(usageLog.status, 'chat.completed')
})

test('Qwen 多模态图片输入转换 image_url，支持 json_schema 包装与关闭思考进度', async () => {
  const stages: string[] = []
  const schema = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  }
  const stream =
    sseChunk({ id: 'chatcmpl-img-1', choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] }) +
    'data: [DONE]\n\n'

  const result = await invokeQwenChatCompletions({
    route: {
      ...qwenRoute,
      baseUrl: 'https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/',
      reasoningEffort: 'none',
    },
    promptVersion: 'plating-v1',
    instructions: '识别摆盘主体',
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA' }] }],
    textFormat: { type: 'json_schema', name: 'plating_recognition', strict: true, schema },
    idleTimeoutMs: 1000,
    totalTimeoutMs: 2000,
    onProgressStage: (stage) => stages.push(stage),
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions')
      const body = JSON.parse(String(init?.body))
      assert.equal(body.reasoning_effort, 'none')
      assert.deepEqual(body.response_format, {
        type: 'json_schema',
        json_schema: { name: 'plating_recognition', strict: true, schema },
      })
      assert.deepEqual(body.messages, [
        { role: 'system', content: '识别摆盘主体' },
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
            { type: 'text', text: '请按系统要求分析图片并返回 JSON。' },
          ],
        },
      ])
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    },
  })

  assert.deepEqual(result.content, { ok: true })
  assert.equal(result.invocation.providerRequestId, 'chatcmpl-img-1')
  assert.deepEqual(stages, ['awaiting_output', 'generating'])
})

test('Qwen 错误分类识别百炼欠费、鉴权失败、限流与截断并保留用量', async () => {
  await expectError(
    invokeQwenChatCompletions({
      route: qwenRoute,
      promptVersion: RECIPE_PROMPT_VERSION,
      instructions,
      input: '番茄',
      idleTimeoutMs: 1000,
      totalTimeoutMs: 2000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 'Arrearage', message: 'Access denied' }), { status: 403, headers }),
    }),
    'AI_QUOTA_EXHAUSTED',
    { retryable: false },
  )

  await expectError(
    invokeQwenChatCompletions({
      route: qwenRoute,
      promptVersion: RECIPE_PROMPT_VERSION,
      instructions,
      input: '番茄',
      idleTimeoutMs: 1000,
      totalTimeoutMs: 2000,
      fetchImpl: async () => new Response('rate limit', { status: 429, headers }),
    }),
    'AI_RATE_LIMITED',
    { retryable: true },
  )

  const truncated =
    sseChunk({ id: 'chatcmpl-cut', choices: [{ delta: { content: '{"name":"半截' }, finish_reason: 'length' }] }) +
    sseChunk({
      id: 'chatcmpl-cut',
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        prompt_cache_hit_tokens: 40,
        prompt_cache_miss_tokens: 57,
        prompt_tokens_details: { cached_tokens: 20 },
      },
    }) +
    'data: [DONE]\n\n'

  await assert.rejects(
    invokeQwenChatCompletions({
      route: qwenRoute,
      promptVersion: RECIPE_PROMPT_VERSION,
      instructions,
      input: '番茄',
      idleTimeoutMs: 1000,
      totalTimeoutMs: 2000,
      fetchImpl: async () => new Response(truncated, { headers }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof RecipeGenerationError)
      assert.equal(error.code, 'AI_OUTPUT_INVALID')
      assert.equal(error.validation?.validationRule, 'RESPONSE_INCOMPLETE')
      assert.equal(error.invocation.cacheHitTokens, 40)
      assert.equal(error.invocation.cacheMissTokens, 57)
      assert.equal(error.invocation.inputTokens, 100)
      assert.equal(error.invocation.outputTokens, 50)
      assert.equal(error.invocation.totalTokens, 150)
      return true
    },
  )

  await expectError(
    invokeQwenChatCompletions({
      route: qwenRoute,
      promptVersion: RECIPE_PROMPT_VERSION,
      instructions,
      input: '番茄',
      idleTimeoutMs: 1000,
      totalTimeoutMs: 2000,
      fetchImpl: async () =>
        new Response(sseChunk({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: null }] }), { headers }),
    }),
    'AI_OUTPUT_INVALID',
    { validationRule: 'MISSING_COMPLETED_EVENT' },
  )
})

test('Qwen 空闲超时与 reasoning_content 刷新计时及总超时均正常生效', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const body = new TransformStream<Uint8Array, Uint8Array>()
  const writer = body.writable.getWriter()
  let signal: AbortSignal | null | undefined

  const pending = invokeQwenChatCompletions({
    route: qwenRoute,
    promptVersion: RECIPE_PROMPT_VERSION,
    instructions,
    input: '番茄',
    idleTimeoutMs: 50,
    totalTimeoutMs: 120,
    fetchImpl: async (_url, init) => {
      signal = init?.signal
      return new Response(body.readable, { headers })
    },
  })
  const checked = expectError(pending, 'AI_TIMEOUT')
  await setImmediate()
  for (const chunk of [
    ': ping\r\n',
    sseChunk({ choices: [{ delta: { reasoning_content: '思考中' }, finish_reason: null }] }),
  ]) {
    t.mock.timers.tick(40)
    await writer.write(encoder.encode(chunk))
    await setImmediate()
    assert.equal(signal?.aborted, false)
  }
  t.mock.timers.tick(39)
  assert.equal(signal?.aborted, false)
  t.mock.timers.tick(1)
  await checked
  assert.equal(signal?.aborted, true)
  writer.releaseLock()
})

test('invokeAiModel 按 route.provider 自动路由到 Qwen Chat Completions 或 DeepSeek Responses', async () => {
  const urls: string[] = []
  await invokeAiModel({
    route: qwenRoute,
    promptVersion: RECIPE_PROMPT_VERSION,
    instructions,
    input: '测试 Qwen',
    idleTimeoutMs: 1000,
    totalTimeoutMs: 2000,
    fetchImpl: async (url) => {
      urls.push(String(url))
      return new Response(
        sseChunk({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n',
        { headers },
      )
    },
  })
  await invokeAiModel({
    route: { ...qwenRoute, provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
    promptVersion: RECIPE_PROMPT_VERSION,
    instructions,
    input: '测试 DeepSeek',
    idleTimeoutMs: 1000,
    totalTimeoutMs: 2000,
    fetchImpl: async (url) => {
      urls.push(String(url))
      const data =
        `data: ${JSON.stringify({ type: 'response.output_text.done', text: '{"ok":true}' })}\n\n` +
        `data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`
      return new Response(data, { headers })
    },
  })

  assert.deepEqual(urls, [
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    'https://api.deepseek.com/responses',
  ])
})
