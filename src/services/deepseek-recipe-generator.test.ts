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
import { recipeContentSchema } from '../schemas/recipe.js'
import { createDeepSeekRecipeGenerator, normalizeRecipeContent } from './deepseek-recipe-generator.js'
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
const expectedUsage = {
  inputTokens: 10,
  outputTokens: 12,
  reasoningTokens: 3,
  cacheHitTokens: null,
  cacheMissTokens: null,
  totalTokens: 22,
}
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
  [402, 'AI_QUOTA_EXHAUSTED', false],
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

test('HTTP 429/403 响应体含余额不足关键词时识别为不可重试的 AI_QUOTA_EXHAUSTED', async () => {
  await checkError(
    generate(
      async () =>
        new Response(JSON.stringify({ error: { code: 'insufficient_balance', message: 'Insufficient Balance' } }), {
          status: 429,
          headers,
        }),
    ),
    'AI_QUOTA_EXHAUSTED',
    { retryable: false },
  )
  await checkError(
    generate(
      async () =>
        new Response(
          JSON.stringify({
            code: 'Arrearage',
            message: 'Access denied, please make sure your account is in good standing.',
          }),
          {
            status: 403,
            headers,
          },
        ),
    ),
    'AI_QUOTA_EXHAUSTED',
    { retryable: false },
  )
})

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

test('关闭思考时等待正文，空白增量不阻止完整正文回退', async () => {
  const stages: string[] = []
  const data =
    event('response.output_text.delta', { delta: ' ' }) +
    event('response.output_text.done', { text: '{"title":"面"}' }) +
    finalEvent()
  await invokeDeepSeekResponses({
    route: { ...route, reasoningEffort: 'none' },
    promptVersion: RECIPE_PROMPT_VERSION,
    instructions,
    input: input.sourceText,
    idleTimeoutMs: 1000,
    totalTimeoutMs: 2000,
    fetchImpl: async () => new Response(data, { headers }),
    onProgressStage: (stage) => stages.push(stage),
  })
  assert.deepEqual(stages, ['awaiting_output', 'generating'])
})

test('流式阶段按字段出现顺序递增，跳过迟到字段', async () => {
  const stages: string[] = []
  const chunks = ['{"prepa', 'ration":[],"ingredients":[],', '"steps":[],"equipment":[]}']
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
  assert.deepEqual(stages, ['thinking', 'generating', 'structuring_prep', 'extracting_ingredients', 'polishing'])
})

test('v1.3.0 精简食谱输出经后处理补齐兼容字段并通过校验', () => {
  const v130Raw = {
    name: '清炒时蔬',
    servings: { stated: null, estimated_people: 2 },
    preparation: [
      { step: '洗切青菜', details: '青菜洗净切段。', highlights: [], timers: [], tips: ['控干水分防溅油。'] },
    ],
    steps: [
      {
        order: 1,
        step: '大火快炒',
        details: '热锅倒油，下青菜大火翻炒至断生，加盐出锅。',
        highlights: ['大火'],
        timers: [],
        tips: ['控干水分防溅油。', '出锅前再放盐避免出水。'],
      },
    ],
    ingredients: [
      {
        name: '青菜',
        category: 'vegetables',
        role: 'main',
        emoji: '🥬',
        is_estimated: false,
        substitutes: [],
        uses: [{ at: '洗切青菜', quantity_value: 300, unit: 'g', quantity_modifier: null, anchor: '青菜' }],
      },
    ],
    time: {
      stated: null,
      prep_active_minutes: 3,
      prep_wait_minutes: 0,
      steps_active_minutes: 3,
      steps_wait_minutes: 0,
    },
    equipment: [{ name: '炒锅', substitute: null, uses: ['大火快炒'] }],
    tools: [{ name: '刀', uses: ['洗切青菜'] }],
    cuisine_tags: ['家常菜'],
    category: 'vegetables',
    emoji: '🥬',
    season: ['四季'],
    cooking_methods: ['saute'],
    difficulty: '简单',
    flavor: { taste: '清淡', mouthfeel: '爽脆' },
  }
  const parsed = recipeContentSchema.parse(normalizeRecipeContent(v130Raw))
  assert.equal(parsed.id, '')
  assert.equal(parsed.time.basis, '')
  assert.deepEqual(parsed.tips, ['控干水分防溅油。', '出锅前再放盐避免出水。'])
  assert.deepEqual(parsed.equipment, [
    { name: '炒锅', required: false, substitute: null, uses: [{ at: '大火快炒', anchor: null }] },
  ])
  assert.deepEqual(parsed.tools, [{ name: '刀', uses: [{ at: '洗切青菜', anchor: null }] }])
})

test('每次模型请求只记录一次缓存用量，区分未提供与零命中', async (t) => {
  const logs = t.mock.method(console, 'log', () => {})
  for (const [details, hit, miss] of [
    [{ input_tokens_details: { cached_tokens: 7 } }, 7, 3],
    [{ prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10 }, 0, 10],
    [{ prompt_cache_hit_tokens: 11 }, 11, null],
    [{ prompt_cache_hit_tokens: 6, prompt_cache_miss_tokens: 2, input_tokens_details: { cached_tokens: 4 } }, 6, 2],
    [{}, null, null],
  ] as const) {
    const data =
      event('response.output_text.delta', { delta: '{"ok":true}' }) +
      event('response.completed', {
        response: {
          usage: {
            prompt_tokens: 10,
            completion_tokens: 12,
            completion_tokens_details: { reasoning_tokens: 3 },
            ...details,
          },
        },
      })
    const { invocation } = await invokeDeepSeekResponses({
      route,
      promptVersion: RECIPE_PROMPT_VERSION,
      instructions,
      input: input.sourceText,
      idleTimeoutMs: 1000,
      totalTimeoutMs: 2000,
      fetchImpl: async () => new Response(data, { headers }),
    })
    assert.deepEqual(
      [invocation.outputTokens, invocation.reasoningTokens, invocation.cacheHitTokens, invocation.cacheMissTokens],
      [12, 3, hit, miss],
    )
    const log = JSON.parse(String(logs.mock.calls.at(-1)?.arguments[0]))
    assert.deepEqual([log.event, log.cacheHitTokens, log.cacheMissTokens], ['model_usage', hit, miss])
  }
  assert.equal(logs.mock.calls.length, 5)
})

test('简单食谱全程关闭思考，复杂与缺省食谱保留思考并仅在末次重试降级，日志记录复杂度与实际思考模式', async (t) => {
  const { createAiModelRouter } = await import('./ai-model-router.js')
  const { content } = await createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })(input)
  const logs = t.mock.method(console, 'log', () => {})
  const efforts: string[] = []
  const router = createAiModelRouter({ ...route, reasoningEffort: 'low', idleTimeoutMs: 1000, totalTimeoutMs: 2000 })
  const run = createDeepSeekRecipeGenerator({
    routeModel: (context) => router({ ...context, jobType: 'recipe_generate' }),
    instructions,
    idleTimeoutMs: 1000,
    totalTimeoutMs: 2000,
    fetchImpl: async (_, init) => {
      efforts.push(JSON.parse(String(init?.body)).reasoning.effort)
      return new Response(event('response.output_text.done', { text: JSON.stringify(content) }) + finalEvent(), {
        headers,
      })
    },
  })
  await run({ ...input, simpleRecipe: true, attemptNumber: 1, maxAttempts: 3 })
  await run({ ...input, simpleRecipe: true, attemptNumber: 2, maxAttempts: 3 })
  await run({ ...input, simpleRecipe: true, attemptNumber: 3, maxAttempts: 3 })
  await run({ ...input, attemptNumber: 1, maxAttempts: 3 })
  await run({ ...input, attemptNumber: 2, maxAttempts: 3 })
  await run({ ...input, attemptNumber: 3, maxAttempts: 3 })
  assert.deepEqual(efforts, ['none', 'none', 'none', 'low', 'low', 'none'])
  const usageLogs = logs.mock.calls
    .map((call) => JSON.parse(String(call.arguments[0])))
    .filter((entry) => entry.event === 'model_usage')
    .map((entry) => [entry.recipeComplexity, entry.reasoningEffort])
  assert.deepEqual(usageLogs, [
    ['simple', 'none'],
    ['simple', 'none'],
    ['simple', 'none'],
    ['complex', 'low'],
    ['complex', 'low'],
    ['complex', 'none'],
  ])
})
