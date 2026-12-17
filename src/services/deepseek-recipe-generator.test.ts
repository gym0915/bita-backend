/**
 * [INPUT]: 使用测试 fetch、SSE 流和合法食谱模板。
 * [OUTPUT]: 验证请求格式、流解析、进度顺序、错误分类和用量保留。
 * [POS]: 独立验证 DeepSeek 协议，测试期间不发送网络请求。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { RECIPE_PROMPT_VERSION } from '../prompts/recipe-prompt.js'
import { createDeepSeekRecipeGenerator } from './deepseek-recipe-generator.js'
import { invokeDeepSeekResponses } from './deepseek-responses-client.js'
import { createMockRecipeGenerator } from './mock-recipe-generator.js'
import { RecipeGenerationError, type RecipeGenerationErrorCode, type RecipeModelRoute } from './recipe-generator.js'

const route: RecipeModelRoute = {
  provider: 'deepseek',
  baseUrl: 'https://deepseek.example/v1/',
  apiKey: 'test-provider-key',
  model: 'deepseek-flash',
  reasoningEffort: 'high',
  temperature: 0.2,
  topP: 1,
  maxOutputTokens: 16384,
}
const input = {
  jobId: 'a1b2c3d4',
  userId: 'test-user',
  sourceText: '切番茄，打鸡蛋。',
  now: new Date('2026-07-01T00:00:00Z'),
}
const instructions = '按食谱契约输出 JSON 对象'
const requestId = 'provider-id-1'
const encoder = new TextEncoder()
const usage = {
  input_tokens: 10,
  output_tokens: 12,
  output_tokens_details: { reasoning_tokens: 3 },
  total_tokens: 22,
}
const expectedUsage = { inputTokens: 10, outputTokens: 12, reasoningTokens: 3, totalTokens: 22 }
const headers = { 'x-request-id': requestId, 'Content-Type': 'text/event-stream' }

function event(type: string, fields: object = {}) {
  return 'data: ' + JSON.stringify({ type, ...fields }) + '\r\n\r\n'
}

function finalEvent(type = 'response.completed') {
  return event(type, { response: { usage } })
}

function generate(fetchImpl: typeof fetch) {
  return createDeepSeekRecipeGenerator({
    routeModel: (context) => {
      assert.deepEqual(context, { now: input.now, jobId: input.jobId, userId: input.userId })
      return route
    },
    instructions,
    fetchImpl,
    idleTimeoutMs: 50,
    totalTimeoutMs: 120,
  })(input)
}

async function checkError(
  pending: ReturnType<typeof generate>,
  code: RecipeGenerationErrorCode,
  {
    retryable = true,
    request = requestId,
    hasUsage = false,
  }: {
    retryable?: boolean
    request?: string | null
    hasUsage?: boolean
  } = {},
) {
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof RecipeGenerationError)
    assert.equal(error.message, code)
    assert.equal(error.code, code)
    assert.equal(error.retryable, retryable)
    const { invocation } = error
    assert.equal(invocation.providerRequestId, request)
    assert.equal(invocation.model, route.model)
    assert.equal(invocation.promptVersion, RECIPE_PROMPT_VERSION)
    assert.ok(invocation.latencyMs >= 0)
    for (const [key, value] of Object.entries(expectedUsage)) {
      assert.equal(invocation[key as keyof typeof expectedUsage], hasUsage ? value : null)
    }
    return true
  })
}

test('发送路由参数，拼接跨行及跨 UTF-8 字节的 SSE 分片', async () => {
  const { content } = await createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })(input)
  const json = JSON.stringify(content)
  const data = [
    ': keep-alive\r\n',
    'event: update\r\n',
    event('response.reasoning_text.delta', { delta: '这一段思考不属于食谱' }),
    event('response.reasoning_text.done'),
    event('response.output_text.delta', { delta: json.slice(0, 33) }),
    event('response.output_text.delta', { delta: json.slice(33) }),
    event('response.output_text.done', { text: '忽略此冗余输出' }),
    finalEvent(),
    'data: [DONE]',
  ].join('')
  const result = await generate(async (url, init) => {
    assert.equal(url, 'https://deepseek.example/v1/responses')
    assert.equal(init?.method, 'POST')
    const requestHeaders = new Headers(init?.headers)
    assert.equal(requestHeaders.get('authorization'), 'Bearer test-provider-key')
    assert.equal(requestHeaders.get('accept'), 'text/event-stream')
    assert.equal(requestHeaders.get('content-type'), 'application/json')
    assert.deepEqual(JSON.parse(String(init?.body)), {
      model: route.model,
      instructions,
      input: input.sourceText,
      stream: true,
      temperature: 0.2,
      top_p: 1,
      max_output_tokens: 16384,
      reasoning: { effort: 'high' },
      text: { format: { type: 'json_object' } },
    })
    assert.ok(init?.signal)
    const bytes = encoder.encode(data)
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
        controller.close()
      },
    })
    return new Response(body, { headers })
  })
  assert.deepEqual(result.content, content)
  assert.deepEqual(result.invocation, {
    provider: route.provider,
    model: route.model,
    promptVersion: RECIPE_PROMPT_VERSION,
    providerRequestId: requestId,
    ...expectedUsage,
    latencyMs: result.invocation.latencyMs,
  })
})

test('没有 delta 时使用 done 内容，提取说明和代码块中的平衡 JSON', async () => {
  const { content } = await createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })(input)
  const recipe = { ...content, name: '番茄 {蛋} "蒸" \\汤' }
  const fence = String.fromCharCode(96).repeat(3)
  const wrapped = ['先忽略 {无法解析}：', fence + 'json', JSON.stringify(recipe), fence, '以上是食谱。'].join('\n')
  const result = await generate(
    async () =>
      new Response(event('response.output_text.done', { text: wrapped }) + finalEvent().trimEnd(), { headers }),
  )
  assert.deepEqual(result.content, recipe)
})

test('空闲超时中止未结束的流并保留请求 ID', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let signal: AbortSignal | null | undefined
  const pending = generate(async (_url, init) => {
    signal = init?.signal
    return new Response(new ReadableStream(), { headers })
  })
  const checked = checkError(pending, 'AI_TIMEOUT')
  await setImmediate()
  t.mock.timers.tick(49)
  assert.equal(signal?.aborted, false)
  t.mock.timers.tick(1)
  await checked
  assert.equal(signal?.aborted, true)
})

test('心跳和推理分片刷新空闲计时，总超时仍会中止请求', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const body = new TransformStream<Uint8Array, Uint8Array>()
  const writer = body.writable.getWriter()
  let signal: AbortSignal | null | undefined
  const pending = generate(async (_url, init) => {
    signal = init?.signal
    return new Response(body.readable, { headers })
  })
  const checked = checkError(pending, 'AI_TIMEOUT')
  await setImmediate()
  for (const chunk of [': ping\r\n', event('response.reasoning_text.delta', { delta: '推理' })]) {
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

for (const [status, code, retryable] of [
  [401, 'AI_AUTH_FAILED', false],
  [403, 'AI_AUTH_FAILED', false],
  [400, 'AI_BAD_REQUEST', false],
  [422, 'AI_BAD_REQUEST', false],
  [429, 'AI_RATE_LIMITED', true],
  [503, 'AI_UPSTREAM_ERROR', true],
] as const) {
  test('HTTP ' + status + ' 返回脱敏错误并保留请求 ID', async () => {
    await checkError(
      generate(async () => new Response('上游敏感响应', { status, headers })),
      code,
      { retryable },
    )
  })
}

test('网络错误仅保留固定错误码', async () => {
  await checkError(
    generate(async () => {
      throw new Error('上游连接详细信息 ' + route.apiKey)
    }),
    'AI_NETWORK_ERROR',
    { request: null },
  )
})

for (const [label, code, stream, hasUsage] of [
  ['流失败事件', 'AI_UPSTREAM_ERROR', finalEvent('response.failed'), true],
  ['流不完整事件', 'AI_OUTPUT_INVALID', finalEvent('response.incomplete'), true],
  ['缺少完成事件', 'AI_OUTPUT_INVALID', event('response.output_text.done', { text: '{}' }), false],
  ['空输出', 'AI_OUTPUT_INVALID', finalEvent(), true],
  ['非法 JSON', 'AI_OUTPUT_INVALID', event('response.output_text.delta', { delta: '{' }) + finalEvent(), true],
  [
    '非法食谱',
    'AI_OUTPUT_INVALID',
    event('response.output_text.done', { text: '{"name":"食谱"}' }) + finalEvent(),
    true,
  ],
] as const) {
  test(label + '返回固定错误码并保留已知用量', async () => {
    await checkError(
      generate(async () => new Response(stream, { headers })),
      code,
      { hasUsage },
    )
  })
}

test('流式阶段按字段出现顺序递增，跳过迟到字段', async () => {
  const stages: string[] = []
  const chunks = ['{"ingre', 'dients":[],"steps":[],', '"preparation":[],"tips":[]}']
  const data = chunks.map((delta) => event('response.output_text.delta', { delta })).join('') + finalEvent()
  await invokeDeepSeekResponses({
    route,
    promptVersion: RECIPE_PROMPT_VERSION,
    instructions,
    input: input.sourceText,
    idleTimeoutMs: 1000,
    totalTimeoutMs: 2000,
    fetchImpl: async () => new Response(data, { headers }),
    onProgressStage: (stage) => stages.push(stage),
  })
  assert.deepEqual(stages, ['thinking', 'extracting_ingredients', 'structuring_steps', 'polishing'])
})
