/**
 * [INPUT]: 使用 Hono 应用、bita_test 业务表、同步发号器和 pg-boss 队列。
 * [OUTPUT]: 验证任务提交、子任务精确重试、结果持久化和视觉输入格式保护。
 * [POS]: 通过 bita_test、pg-boss、SeaweedFS 和模型替身验证任务全链路。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, type TestContext, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { getStorageConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueAiJob, enqueueRecipeGenerateJob, QUEUE_NAMES, startQueue } from '../db/queue.js'
import {
  aiJobs,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
  promptInvocations,
  recipes,
  refreshSessions,
  users,
} from '../db/schema.js'
import { errors } from '../lib/errors.js'
import { createAccessTokens } from '../lib/jwt.js'
import { buildMediaObjectKey, createS3ObjectStorage } from '../lib/object-storage.js'
import { loadAiPrompts } from '../prompts/ai-prompts.js'
import { allocateNextSyncSeq } from '../repositories/sync-repository.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { jobDetailResponseSchema, listJobsResponseSchema } from '../schemas/jobs.js'
import type { MealPlatingState } from '../schemas/meal.js'
import { recipeContentSchema } from '../schemas/recipe.js'
import { createAiJobWorker, createResponsesAiGenerator, type MealAiGenerator } from '../services/ai-job-worker.js'
import { createAiModelRouter } from '../services/ai-model-router.js'
import { createMockAiGenerator } from '../services/mock-ai-generators.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'

const basePath = '/api/v1/jobs'
const submitPath = `${basePath}/recipe-generate`
const sourceText = '清蒸鲈鱼'
const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 3,
  rateLimitEnabled: false,
}

type Account = { id: string; token: string }
let database: ReturnType<typeof createDatabase> | undefined
let db: ReturnType<typeof createDatabase>['db']
let boss: ReturnType<typeof createQueue> | undefined
let app: ReturnType<typeof createApp>
let accountA: Account
let accountB: Account
let accountIds: string[] = []

function getTestDatabaseUrl() {
  let url: URL
  try {
    url = new URL(process.env.TEST_DATABASE_URL ?? '')
  } catch {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('集成测试只连接 bita_test')
  }
  return url.href
}

before(async () => {
  process.env.FREE_MAX_ACTIVE_RECIPE_JOBS = String(settings.userMaxActiveJobs)
  process.env.FREE_MAX_RECIPE_SELECTION = String(settings.userMaxActiveJobs)
  const url = getTestDatabaseUrl()
  database = createDatabase(url)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name').catch(() => {
    throw new Error('无法连接 bita_test，请检查测试数据库配置')
  })
  if (rows[0]?.name !== 'bita_test') throw new Error('集成测试只连接 bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
  const queue = createQueue(url)
  boss = queue
  await startQueue(queue).catch(() => {
    throw new Error('无法启动 bita_test 队列')
  })
  app = createApp({
    db,
    settings,
    enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload),
    enqueueAiJob: (tx, payload) => enqueueAiJob(queue, tx, payload),
  })
})

beforeEach(async () => {
  accountIds = []
  accountA = await createAccount()
  accountB = await createAccount()
})

afterEach(async () => {
  if (!accountIds.length) return
  await db.transaction(async (tx) => {
    const jobs = await tx.select({ id: aiJobs.id }).from(aiJobs).where(inArray(aiJobs.userId, accountIds))
    if (jobs.length) {
      const jobIds = sql.join(
        jobs.map(({ id }) => sql`${id}`),
        sql`, `,
      )
      await tx.execute(sql`
        DELETE FROM pgboss.job
        WHERE data->>'jobId' IN (${jobIds})
      `)
    }
    await tx.delete(mediaReferences).where(inArray(mediaReferences.userId, accountIds))
    await tx.delete(mediaAssets).where(inArray(mediaAssets.userId, accountIds))
    await tx.delete(mealNutritionAnalyses).where(inArray(mealNutritionAnalyses.userId, accountIds))
    await tx.delete(meals).where(inArray(meals.userId, accountIds))
    await tx.delete(recipes).where(inArray(recipes.userId, accountIds))
    await tx.delete(aiJobs).where(inArray(aiJobs.userId, accountIds))
    await tx.delete(refreshSessions).where(inArray(refreshSessions.userId, accountIds))
    await tx.delete(users).where(inArray(users.id, accountIds))
  })
})

after(async () => {
  try {
    await boss?.stop()
  } finally {
    await database?.pool.end()
  }
})

async function createAccount(): Promise<Account> {
  const [{ id }] = await db.insert(users).values({ displayName: '测试账号' }).returning({ id: users.id })
  accountIds.push(id)
  const [{ sessionId }] = await db
    .insert(refreshSessions)
    .values({
      userId: id,
      installationId: randomUUID(),
      refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
    })
    .returning({ sessionId: refreshSessions.id })
  return { id, token: await createAccessTokens(settings.jwtSecret, settings.accessTokenTtl).sign(id, sessionId) }
}

function request(path: string, account: Account, target = app) {
  return target.request(path, { headers: { Authorization: `Bearer ${account.token}` } })
}

function submit(account: Account, body: unknown, target = app) {
  return target.request(submitPath, {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function jobInput() {
  return { sourceText, clientRequestId: randomUUID() }
}

async function expectError(response: Response, code: keyof typeof errors, message: string = errors[code].message) {
  assert.equal(response.status, errors[code].status)
  assert.deepEqual(await response.json(), {
    code,
    message,
    ...(code === 'FREE_CONCURRENCY_LIMIT' ? { upgradeRequired: true } : {}),
  })
}

async function readJobResponse(response: Response, status: number) {
  assert.equal(response.status, status)
  const body = await response.json()
  assert.deepEqual(Object.keys(body), ['job'])
  return jobDetailResponseSchema.parse(body).job
}

async function queueJobs(jobId: string) {
  const { rows } = await database!.pool.query<{ data: { jobId: string } }>(
    "SELECT data FROM pgboss.job WHERE name = $1 AND data->>'jobId' = $2",
    [QUEUE_NAMES.RECIPE_GENERATE, jobId],
  )
  return rows
}

function findJobs(userId: string, clientRequestId: string) {
  return db
    .select()
    .from(aiJobs)
    .where(and(eq(aiJobs.userId, userId), eq(aiJobs.clientRequestId, clientRequestId)))
}

type JobFixture = Partial<
  Pick<typeof aiJobs.$inferInsert, 'status' | 'jobType' | 'errorCode' | 'errorMessage' | 'createdAt'>
>

async function seedJob(account: Account, fields: JobFixture = {}) {
  const [{ id }] = await db
    .insert(aiJobs)
    .values({
      userId: account.id,
      jobType: 'recipe_generate',
      clientRequestId: randomUUID(),
      inputPayload: { sourceText },
      ...fields,
    })
    .returning({ id: aiJobs.id })
  return id
}

test('首次提交返回 202，任务和队列载荷引用同一任务 ID', async () => {
  const input = { ...jobInput(), sourceText: `  ${sourceText}  ` }
  const job = await readJobResponse(await submit(accountA, input), 202)
  assert.equal(job.status, 'queued')
  assert.equal(job.attemptCount, 0)
  assert.equal(job.maxAttempts, 2)
  const rows = await findJobs(accountA.id, input.clientRequestId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, job.id)
  assert.equal(rows[0].maxAttempts, 2)
  assert.deepEqual(rows[0].inputPayload, { sourceText })
  assert.deepEqual(await queueJobs(job.id), [{ data: { jobId: job.id } }])
  assert.equal(await queueRetryLimit(job.id), 1)
})

async function queueRetryLimit(jobId: string) {
  const { rows } = await database!.pool.query<{ retry_limit: number }>(
    "SELECT retry_limit FROM pgboss.job WHERE name = $1 AND data->>'jobId' = $2",
    [QUEUE_NAMES.RECIPE_GENERATE, jobId],
  )
  assert.equal(rows.length, 1)
  return rows[0].retry_limit
}

test('达到活跃上限时拒绝新任务，已有任务仍可幂等重发', async () => {
  const input = jobInput()
  const first = await readJobResponse(await submit(accountA, input), 202)
  await seedJob(accountA, { status: 'processing' })
  await seedJob(accountA)
  await seedJob(accountA)
  await seedJob(accountA, { status: 'succeeded' })
  await seedJob(accountA, { jobType: 'meal_edit' })
  await readJobResponse(await submit(accountA, jobInput()), 202)

  const blocked = jobInput()
  await expectError(await submit(accountA, blocked), 'FREE_CONCURRENCY_LIMIT')
  assert.deepEqual(await findJobs(accountA.id, blocked.clientRequestId), [])
  assert.deepEqual(await readJobResponse(await submit(accountA, input), 200), first)
  await expectError(await submit(accountA, { ...input, sourceText: '新原文' }), 'IDEMPOTENCY_CONFLICT')
  await readJobResponse(await submit(accountB, blocked), 202)
})

test('账号行锁限制并发提交，队列使用任务配置的重试次数', async (t) => {
  process.env.FREE_MAX_ACTIVE_RECIPE_JOBS = '2'
  t.after(() => {
    process.env.FREE_MAX_ACTIVE_RECIPE_JOBS = String(settings.userMaxActiveJobs)
  })
  const limitedApp = createApp({
    db,
    settings: { ...settings, userMaxActiveJobs: 2, recipeJobMaxAttempts: 1 },
    enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(boss!, tx, payload),
  })
  const inputs = Array.from({ length: 8 }, jobInput)
  const results = await Promise.all(inputs.map((input) => submit(accountA, input, limitedApp)))
  assert.equal(results.filter(({ status }) => status === 202).length, 2)
  for (const response of results) {
    if (response.status === 202) {
      const job = await readJobResponse(response, 202)
      assert.equal(job.maxAttempts, 1)
      assert.equal(await queueRetryLimit(job.id), 0)
    } else {
      await expectError(response, 'FREE_CONCURRENCY_LIMIT')
    }
  }
  const jobs = await db.select().from(aiJobs).where(eq(aiJobs.userId, accountA.id))
  assert.equal(jobs.length, 2)
  assert.ok(jobs.every(({ status, maxAttempts }) => status === 'queued' && maxAttempts === 1))
})

test('入队后抛错返回 500，业务行和队列行都回滚', async () => {
  const input = jobInput()
  let jobId: string | undefined
  const failingApp = createApp({
    db,
    settings,
    async enqueueRecipeJob(tx, payload) {
      await enqueueRecipeGenerateJob(boss!, tx, payload)
      jobId = payload.jobId
      throw new Error('测试同事务回滚')
    },
  })
  await expectError(await submit(accountA, input, failingApp), 'INTERNAL_ERROR')
  assert.ok(jobId)
  assert.deepEqual(await findJobs(accountA.id, input.clientRequestId), [])
  assert.deepEqual(await queueJobs(jobId), [])
})

test('串行和并发重复请求每组只创建一条任务和队列记录', async () => {
  const serialInput = jobInput()
  const first = await readJobResponse(await submit(accountA, serialInput), 202)
  const duplicate = await readJobResponse(
    await submit(accountA, { ...serialInput, sourceText: ` ${sourceText} ` }),
    200,
  )
  assert.deepEqual(duplicate, first)

  const concurrentInput = jobInput()
  const concurrent = await Promise.all([submit(accountA, concurrentInput), submit(accountA, concurrentInput)])
  concurrent.sort((a, b) => b.status - a.status)
  const concurrentFirst = await readJobResponse(concurrent[0], 202)
  assert.deepEqual(await readJobResponse(concurrent[1], 200), concurrentFirst)

  for (const job of [first, concurrentFirst]) {
    const rows = await findJobs(accountA.id, job.clientRequestId)
    assert.deepEqual(
      rows.map(({ id }) => id),
      [job.id],
    )
    assert.deepEqual(await queueJobs(job.id), [{ data: { jobId: job.id } }])
  }
})

test('相同幂等键提交不同原文返回 409', async () => {
  const input = jobInput()
  const job = await readJobResponse(await submit(accountA, input), 202)
  await expectError(await submit(accountA, { ...input, sourceText: '蒸鸡蛋' }), 'IDEMPOTENCY_CONFLICT')
  assert.deepEqual(await queueJobs(job.id), [{ data: { jobId: job.id } }])
})

test('占位盘图 ID 写入任务并参与幂等校验', async () => {
  const plateSeedId = randomUUID()
  const input = { ...jobInput(), plateSeedId: plateSeedId.toUpperCase() }
  const job = await readJobResponse(await submit(accountA, input), 202)
  const [stored] = await findJobs(accountA.id, input.clientRequestId)
  assert.deepEqual(stored.inputPayload, { sourceText, plateSeedId })
  assert.deepEqual(await readJobResponse(await submit(accountA, { ...input, plateSeedId }), 200), job)
  await expectError(await submit(accountA, { ...input, plateSeedId: randomUUID() }), 'IDEMPOTENCY_CONFLICT')
  await expectError(await submit(accountA, { ...input, plateSeedId: null }), 'IDEMPOTENCY_CONFLICT')
  const legacy = jobInput()
  const legacyJob = await readJobResponse(await submit(accountA, legacy), 202)
  assert.deepEqual(await readJobResponse(await submit(accountA, { ...legacy, plateSeedId: null }), 200), legacyJob)
})

test('两个账号可分别用相同幂等键创建任务', async () => {
  const input = jobInput()
  const a = await readJobResponse(await submit(accountA, input), 202)
  const b = await readJobResponse(await submit(accountB, input), 202)
  assert.notEqual(a.id, b.id)
  assert.equal(a.clientRequestId, b.clientRequestId)
  assert.equal((await findJobs(accountA.id, input.clientRequestId))[0]?.id, a.id)
  assert.equal((await findJobs(accountB.id, input.clientRequestId))[0]?.id, b.id)
})

test('只允许关联本账号的失败食谱生成任务', async () => {
  const failedId = await seedJob(accountA, { status: 'failed' })
  const input = { ...jobInput(), retryOfJobId: failedId }
  const job = await readJobResponse(await submit(accountA, input), 202)
  assert.equal(job.retryOfJobId, failedId)
  assert.equal((await findJobs(accountA.id, input.clientRequestId))[0]?.retryOfJobId, failedId)

  for (const fields of [
    { status: 'queued' },
    { status: 'succeeded' },
    { status: 'failed', jobType: 'meal_edit' },
  ] satisfies JobFixture[]) {
    const retryOfJobId = await seedJob(accountA, fields)
    await expectError(await submit(accountA, { ...jobInput(), retryOfJobId }), 'JOB_RETRY_NOT_ALLOWED')
  }
  const otherOwnerId = await seedJob(accountB, { status: 'failed' })
  for (const retryOfJobId of [otherOwnerId, randomUUID()]) {
    await expectError(await submit(accountA, { ...jobInput(), retryOfJobId }), 'JOB_NOT_FOUND')
  }
})

test('详情返回状态和可见食谱，列表支持状态、分页和稳定排序', async () => {
  const now = Date.now()
  const queued = await seedJob(accountA, { createdAt: new Date(now - 40_000) })
  const failed = await seedJob(accountA, {
    status: 'failed',
    createdAt: new Date(now - 30_000),
    errorCode: 'RECIPE_GENERATE_FAILED',
    errorMessage: '食谱生成失败',
  })
  const succeeded = await seedJob(accountA, { status: 'succeeded', createdAt: new Date(now - 20_000) })
  const content = recipeContentSchema.parse({
    name: sourceText,
    servings: { stated: null, estimated_people: 1 },
    ingredients: [
      {
        name: '鲈鱼',
        category: 'seafood',
        role: 'main',
        emoji: null,
        is_estimated: false,
        substitutes: [],
        uses: [{ at: '蒸鱼', anchor: null, quantity_value: 1, quantity_modifier: null, unit: '条' }],
      },
    ],
    preparation: [],
    steps: [{ step: '蒸鱼', order: 1, details: '蒸 8 分钟', highlights: [], timers: [], tips: [] }],
    tips: [],
    time: {
      stated: null,
      prep_active_minutes: null,
      prep_wait_minutes: null,
      steps_active_minutes: null,
      steps_wait_minutes: 8,
      basis: '食谱原文',
    },
    equipment: [],
    tools: [],
    cuisine_tags: [],
    category: 'seafood',
    emoji: null,
    season: [],
    cooking_methods: ['steam'],
    difficulty: '简单',
    flavor: { taste: null, mouthfeel: null },
  })
  const [recipe] = await db.transaction(async (tx) => {
    const syncSeq = await allocateNextSyncSeq(tx, accountA.id)
    return tx
      .insert(recipes)
      .values({
        userId: accountA.id,
        sourceJobId: succeeded,
        plateSeedId: randomUUID(),
        title: sourceText,
        contentJson: content,
        syncSeq,
      })
      .returning()
  })
  await db.update(aiJobs).set({ resultRecipeId: recipe.id }).where(eq(aiJobs.id, succeeded))

  const queuedJob = await readJobResponse(await request(`${basePath}/${queued}`, accountA), 200)
  assert.equal(queuedJob.status, 'queued')
  const failedJob = await readJobResponse(await request(`${basePath}/${failed}`, accountA), 200)
  assert.equal(failedJob.status, 'failed')
  assert.equal(failedJob.errorCode, 'RECIPE_GENERATE_FAILED')
  assert.equal(failedJob.errorMessage, '食谱生成失败')

  const response = await request(`${basePath}/${succeeded}`, accountA)
  assert.equal(response.status, 200)
  const detail = jobDetailResponseSchema.parse(await response.json())
  assert.equal(detail.job.status, 'succeeded')
  assert.equal(detail.job.resultRecipeId, recipe.id)
  assert.deepEqual(detail.recipe, {
    id: recipe.id,
    title: sourceText,
    plateSeedId: recipe.plateSeedId,
    schemaVersion: 'v1',
    content,
    revision: 1,
    createdAt: recipe.createdAt.toISOString(),
    updatedAt: recipe.updatedAt.toISOString(),
  })
  const repeat = await readJobResponse(
    await submit(accountA, {
      sourceText,
      clientRequestId: detail.job.clientRequestId,
    }),
    200,
  )
  assert.equal(repeat.resultRecipeId, recipe.id)

  await db.update(recipes).set({ deletedAt: new Date() }).where(eq(recipes.id, recipe.id))
  const deleted = await readJobResponse(await request(`${basePath}/${succeeded}`, accountA), 200)
  assert.equal(deleted.resultRecipeId, recipe.id)

  const sameTime = new Date(now - 10_000)
  const fixtures = Array.from({ length: 21 }, (_, i) => ({
    userId: accountA.id,
    jobType: 'recipe_generate' as const,
    clientRequestId: randomUUID(),
    inputPayload: { sourceText },
    status: i % 2 ? ('processing' as const) : ('queued' as const),
    startedAt: i % 2 ? sameTime : null,
    createdAt: sameTime,
  }))
  const inserted = await db.insert(aiJobs).values(fixtures).returning({ id: aiJobs.id, status: aiJobs.status })
  const expected = inserted
    .map(({ id }) => id)
    .sort()
    .reverse()
  const processing = inserted
    .filter(({ status }) => status === 'processing')
    .map(({ id }) => id)
    .sort()
    .reverse()
  for (const [query, ids] of [
    ['', expected.slice(0, 20)],
    ['?status=queued,processing,queued&limit=3', expected.slice(0, 3)],
    ['?status=queued,processing&limit=50', [...expected, queued]],
    ['?status=processing', processing],
  ] as const) {
    const listResponse = await request(`${basePath}${query}`, accountA)
    assert.equal(listResponse.status, 200)
    const raw = await listResponse.text()
    assert.ok(!raw.includes(sourceText))
    const { jobs } = listJobsResponseSchema.parse(JSON.parse(raw))
    assert.deepEqual(
      jobs.map(({ id }) => id),
      ids,
    )
  }
})

test('查询返回本账号的全部任务类型并支持类型筛选', async () => {
  const mealJob = await seedJob(accountA, { jobType: 'meal_image_analysis' })
  const recipeJob = await seedJob(accountA)
  const list = await request(basePath, accountA)
  assert.equal(list.status, 200)
  assert.deepEqual(
    new Set(listJobsResponseSchema.parse(await list.json()).jobs.map(({ id }) => id)),
    new Set([recipeJob, mealJob]),
  )
  const filtered = await request(basePath + '?type=meal_image_analysis', accountA)
  assert.deepEqual(
    listJobsResponseSchema.parse(await filtered.json()).jobs.map(({ id }) => id),
    [mealJob],
  )
  await readJobResponse(await request(`${basePath}/${mealJob}`, accountA), 200)
})

test('跨账号只返回各自任务，退出后的令牌无法调用三个接口', async () => {
  const a = await seedJob(accountA)
  const b = await seedJob(accountB)
  await expectError(await request(`${basePath}/${a}`, accountB), 'JOB_NOT_FOUND')
  await expectError(await request(`${basePath}/${randomUUID()}`, accountA), 'JOB_NOT_FOUND')
  const list = await request(basePath, accountB)
  assert.equal(list.status, 200)
  assert.deepEqual(
    listJobsResponseSchema.parse(await list.json()).jobs.map(({ id }) => id),
    [b],
  )

  const logout = await app.request('/api/v1/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accountA.token}` },
  })
  assert.equal(logout.status, 200)
  await expectError(await submit(accountA, jobInput()), 'SESSION_REVOKED')
  await expectError(await request(`${basePath}/${a}`, accountA), 'SESSION_REVOKED')
  await expectError(await request(basePath, accountA), 'SESSION_REVOKED')
})

test('非法请求返回预设中文提示，日志只记录路由模板', async (t) => {
  const input = jobInput()
  for (const [body, message] of [
    [{ clientRequestId: input.clientRequestId }, '食谱原文不能为空'],
    [{ ...input, sourceText: 42 }, '食谱原文不能为空'],
    [{ ...input, sourceText: ' ' }, '食谱原文不能为空'],
    [{ ...input, sourceText: '鱼'.repeat(20_001) }, '食谱原文不能超过 20000 字符'],
    [{ ...input, clientRequestId: 'invalid' }, 'clientRequestId 必须是有效的 UUID'],
    [{ ...input, retryOfJobId: 'invalid' }, 'retryOfJobId 必须是有效的 UUID'],
  ] as const) {
    await expectError(await submit(accountA, body), 'VALIDATION_ERROR', message)
  }

  const log = t.mock.method(console, 'log', () => {})
  await expectError(
    await request(`${basePath}/raw-path?status=raw-query`, accountA),
    'VALIDATION_ERROR',
    '任务 ID 必须是有效的 UUID',
  )
  assert.equal(log.mock.callCount(), 1)
  const rawLogLine = String(log.mock.calls[0].arguments[0])
  assert.equal(rawLogLine.includes('raw-path'), false)
  assert.equal(rawLogLine.includes('raw-query'), false)
  const logEntry = JSON.parse(rawLogLine) as Record<string, unknown>
  assert.equal(logEntry.event, 'http_request')
  assert.equal(logEntry.method, 'GET')
  assert.equal(logEntry.route, '/api/v1/jobs/:id')
  assert.equal(logEntry.status, 400)
  assert.equal(typeof logEntry.durationMs, 'number')

  for (const status of ['', 'queued,invalid']) {
    await expectError(
      await request(`${basePath}?status=${status}`, accountA),
      'VALIDATION_ERROR',
      'status 仅支持 queued、processing、succeeded、failed',
    )
  }
  for (const limit of ['0', '51', '1.5', 'invalid']) {
    await expectError(
      await request(`${basePath}?limit=${limit}`, accountA),
      'VALIDATION_ERROR',
      'limit 必须是 1 到 50 之间的整数',
    )
  }
})

async function makeMeal(account = accountA, sourceKind: 'image' | 'recipe' = 'image', platingJson?: MealPlatingState) {
  const [meal] = await db.transaction(async (tx) =>
    tx
      .insert(meals)
      .values({
        userId: account.id,
        sourceKind,
        platingJson,
        mealDate: new Date(),
        mealLocalDate: '2026-12-11',
        mealTimezone: 'Asia/Shanghai',
        syncSeq: await allocateNextSyncSeq(tx, account.id),
        title: '原始标题',
      })
      .returning(),
  )
  return meal
}

async function makeAsset(
  account = accountA,
  status: 'ready' | 'pending' = 'ready',
  bytes = Buffer.from(randomUUID()),
  mimeType: 'image/png' | 'image/heic' = 'image/png',
) {
  const assetId = randomUUID()
  const [asset] = await db
    .insert(mediaAssets)
    .values({
      id: assetId,
      userId: account.id,
      status,
      mimeType,
      objectKey: buildMediaObjectKey(account.id, assetId, mimeType),
      byteSize: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      purpose: 'foreground',
      width: 320,
      height: 240,
    })
    .returning()
  return asset
}

function postMealJob(path: string, body: unknown, account = accountA, target = app) {
  return target.request(basePath + '/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + account.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const attemptMetrics = {
  input_tokens: 31,
  output_tokens: 21,
  output_tokens_details: { reasoning_tokens: 5 },
  total_tokens: 52,
}
function modelStream(content: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: '模型返回 ' + JSON.stringify(content) },
      { type: 'response.completed', response: { usage: attemptMetrics } },
    ]
      .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
      .join(''),
    {
      headers: { 'x-request-id': 'mock-provider-request' },
    },
  )
}

function mockedResponses(fetchImpl: typeof fetch) {
  return createResponsesAiGenerator(
    createAiModelRouter({
      model: 'fixture',
      provider: 'deepseek',
      baseUrl: 'https://provider.example/v1',
      apiKey: 'test-only-key',
      reasoningEffort: 'high',
      temperature: 0.2,
      topP: 1,
      maxOutputTokens: 32768,
      idleTimeoutMs: 20,
      totalTimeoutMs: 2000,
    }),
    fetchImpl,
  )
}

const newWorker = async (
  generate: MealAiGenerator = createMockAiGenerator(),
  storage?: ReturnType<typeof createS3ObjectStorage>,
) => createAiJobWorker(createWorkerJobRepository(db), generate, await loadAiPrompts(), storage)

async function getMeal(mealId: string) {
  const [meal] = await db.select().from(meals).where(eq(meals.id, mealId))
  return meal
}

function getAttempts(jobId: string) {
  return db
    .select()
    .from(promptInvocations)
    .where(eq(promptInvocations.jobId, jobId))
    .orderBy(asc(promptInvocations.attemptNumber))
}

async function detailFor(jobId: string) {
  const response = await request(basePath + '/' + jobId, accountA)
  assert.equal(response.status, 200)
  return jobDetailResponseSchema.parse(await response.json())
}

test('识图提交与读图消费复用真实队列和 S3，结果可同步且幂等', async (t) => {
  const config = getStorageConfig()
  const storage = createS3ObjectStorage(config)
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFioAAAAASUVORK5CYII=',
    'base64',
  )
  const asset = await makeAsset(accountA, 'ready', bytes)
  t.after(() => storage.deleteObject(asset.objectKey))
  const upload = await storage.createPresignedUpload({
    objectKey: asset.objectKey,
    contentType: asset.mimeType,
    contentLength: bytes.length,
  })
  assert.equal((await fetch(upload.url, { method: upload.method, headers: upload.headers, body: bytes })).ok, true)
  const meal = await makeMeal()
  const input = { mealId: meal.id, imageAssetId: asset.id, clientRequestId: randomUUID() }

  await expectError(await postMealJob('meal-image-analysis', input, accountB), 'MEAL_NOT_FOUND')
  await expectError(
    await postMealJob('meal-image-analysis', { ...input, imageAssetId: (await makeAsset(accountB)).id }),
    'MEDIA_NOT_FOUND',
  )
  await expectError(
    await postMealJob('meal-image-analysis', { ...input, imageAssetId: (await makeAsset(accountA, 'pending')).id }),
    'MEDIA_NOT_READY',
  )
  const failingApp = createApp({
    db,
    settings,
    async enqueueRecipeJob() {},
    async enqueueAiJob() {
      throw new Error('模拟入队失败')
    },
  })
  await expectError(await postMealJob('meal-image-analysis', input, accountA, failingApp), 'INTERNAL_ERROR')
  assert.deepEqual(await getMeal(meal.id), meal)
  const responses = await Promise.all([
    postMealJob('meal-image-analysis', input),
    postMealJob('meal-image-analysis', input),
  ])
  responses.sort((left, right) => right.status - left.status)
  const job = await readJobResponse(responses[0], 202)
  assert.deepEqual(await readJobResponse(responses[1], 200), job)
  const analyzing = await getMeal(meal.id)
  assert.deepEqual(
    [analyzing.imageRecognitionStatus, analyzing.revision, analyzing.syncSeq],
    ['analyzing', meal.revision, meal.syncSeq],
  )

  let modelCalls = 0
  const generate = mockedResponses(async (url, options) => {
    modelCalls += 1
    assert.equal(url, 'https://provider.example/v1/responses')
    const body = JSON.parse(String(options?.body))
    const message = body.input?.[0]
    const image = message?.content?.[0]
    assert.equal(message?.role, 'user')
    assert.equal(image?.type, 'input_image')
    assert.ok(image?.image_url === 'data:image/png;base64,' + bytes.toString('base64'), '请求必须包含已核验的图片字节')
    assert.deepEqual(body.text, { format: { type: 'json_object' } })
    assert.equal(body.max_output_tokens, 16384)
    const mock = await createMockAiGenerator()({
      jobType: 'meal_image_analysis',
      jobId: job.id,
      userId: accountA.id,
      payload: input,
      instructions: '',
      input: '',
      promptVersion: 'fixture',
    })
    return modelStream(mock.content)
  })
  const worker = await newWorker(generate, storage)
  const handlerId = await boss!.work<{ jobId: string }>(
    QUEUE_NAMES.MEAL_IMAGE_ANALYSIS,
    { includeMetadata: true, pollingIntervalSeconds: 0.5 },
    async (items) => {
      for (const item of items)
        if (item.data.jobId === job.id) {
          await worker.processJob(item.data.jobId, 'meal_image_analysis', item.retryCount + 1)
        }
    },
  )
  t.after(() => boss!.offWork(QUEUE_NAMES.MEAL_IMAGE_ANALYSIS, { id: handlerId, wait: true }))
  await wait(20)
  let detail = await detailFor(job.id)
  for (let i = 0; i < 100 && detail.job.status !== 'succeeded'; i += 1) {
    await wait(25)
    detail = await detailFor(job.id)
  }
  assert.equal(detail.job.status, 'succeeded')
  const synced = await getMeal(meal.id)
  assert.deepEqual(
    [synced.imageRecognitionStatus, synced.revision, synced.syncSeq, synced.edible],
    ['succeeded', 2, 2, true],
  )
  assert.equal(detail.result && 'snapshotId' in detail.result && detail.result.snapshotId, synced.currentSnapshotId)
  const [analysis] = await db.select().from(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.mealId, meal.id))
  assert.deepEqual([analysis.version, analysis.energyKcal, analysis.sourceJobId], [1, 128, job.id])
  const pull = await request('/api/v1/sync/pull?cursor=' + meal.syncSeq, accountA)
  const { changes } = (await pull.json()) as { changes: { entityId: string; data: { currentSnapshotId: string } }[] }
  assert.equal(changes.find(({ entityId }) => entityId === meal.id)?.data.currentSnapshotId, analysis.id)

  const rows = await getAttempts(job.id)
  assert.deepEqual(
    rows.map((row) => [
      row.jobType,
      row.attemptNumber,
      row.inputTokens,
      row.outputTokens,
      row.reasoningTokens,
      row.totalTokens,
    ]),
    [['meal_image_analysis', 1, 31, 21, 5, 52]],
  )
  assert.equal(modelCalls, 1)
  assert.equal((await readJobResponse(await postMealJob('meal-image-analysis', input), 200)).id, job.id)
  await worker.processJob(job.id, 'meal_image_analysis', 1)
  assert.equal(modelCalls, 1)
  await expectError(
    await postMealJob('meal-image-analysis', { ...input, clientRequestId: randomUUID() }),
    'MEAL_ALREADY_ANALYZED',
  )
  await expectError(await request(basePath + '/' + job.id, accountB), 'JOB_NOT_FOUND')
})

test('不可食识图保留图片，重试失败保护原食记', async () => {
  const meal = await makeMeal()
  const asset = await makeAsset()
  const input = { mealId: meal.id, imageAssetId: asset.id, clientRequestId: randomUUID() }
  const first = await readJobResponse(await postMealJob('meal-image-analysis', input), 202)

  const timeout = await newWorker(createMockAiGenerator({ faultFor: () => 'timeout' }))
  await assert.rejects(timeout.processJob(first.id, 'meal_image_analysis', 1), /AI_TIMEOUT/)
  await timeout.processJob(first.id, 'meal_image_analysis', 2)
  assert.equal((await detailFor(first.id)).job.errorCode, 'AI_TIMEOUT')
  assert.deepEqual(
    (await getAttempts(first.id)).map(({ attemptNumber, errorCode }) => [attemptNumber, errorCode]),
    [
      [1, 'AI_TIMEOUT'],
      [2, 'AI_TIMEOUT'],
    ],
  )
  const failed = await getMeal(meal.id)
  assert.deepEqual(
    [failed.title, failed.imageRecognitionStatus, failed.revision, failed.syncSeq],
    [meal.title, 'failed', 2, 2],
  )

  const retried = await readJobResponse(
    await postMealJob('meal-image-analysis', {
      ...input,
      clientRequestId: randomUUID(),
      retryOfJobId: first.id,
    }),
    202,
  )
  const inedible = await newWorker(createMockAiGenerator({ faultFor: () => 'inedible' }))
  await inedible.processJob(retried.id, 'meal_image_analysis', 1)
  const { result } = await detailFor(retried.id)
  assert.ok(result && 'edible' in result)
  assert.equal(result.edible, false)
  assert.ok(result.snapshotId)
  assert.equal((await getMeal(meal.id)).currentSnapshotId, result.snapshotId)
  const [empty] = await db.select().from(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.mealId, meal.id))
  assert.deepEqual(empty.snapshotJson.foods, [])
  assert.equal(empty.snapshotJson.exclusionReason, 'uncertain')
  const replacement = await makeAsset()
  const retake = {
    mealId: meal.id,
    imageAssetId: replacement.id,
    replaceSnapshotId: result.snapshotId,
    clientRequestId: randomUUID(),
  }
  const next = await readJobResponse(await postMealJob('meal-image-analysis', retake), 202)
  await (await newWorker()).processJob(next.id, 'meal_image_analysis', 1)
  const corrected = await getMeal(meal.id)
  assert.equal(corrected.edible, true)
  assert.notEqual(corrected.currentSnapshotId, result.snapshotId)
  await expectError(
    await postMealJob('meal-image-analysis', { ...retake, clientRequestId: randomUUID() }),
    'MEAL_SNAPSHOT_CONFLICT',
  )
  assert.deepEqual((await db.select().from(mediaAssets).where(eq(mediaAssets.id, asset.id)))[0], asset)
})

test('摆盘同步保留容器和位置，换图或关闭后只保存任务结果', async () => {
  const asset = await makeAsset()
  const replacement = await makeAsset()
  const placement = { foodScale: 1.1, offsetX: 10, offsetY: 20, plateAngle: 15 }
  const original = {
    disabled: false,
    vesselId: 'bowl',
    placement,
    foregroundAssetId: asset.id,
    foregroundRole: 'foreground',
    recognition: null,
  } satisfies MealPlatingState
  const worker = await newWorker()
  for (const variant of ['matching', 'changed', 'disabled'] as const) {
    const meal = await makeMeal(accountA, 'image', original)
    const input = {
      targetType: 'meal',
      targetId: meal.id,
      imageAssetId: asset.id,
      language: 'en-US',
      clientRequestId: randomUUID(),
    }
    const job = await readJobResponse(await postMealJob('plating-recognition', input), 202)
    const plating = {
      ...original,
      disabled: variant === 'disabled',
      foregroundAssetId: variant === 'changed' ? replacement.id : asset.id,
    }
    await db.update(meals).set({ platingJson: plating }).where(eq(meals.id, meal.id))
    await worker.processJob(job.id, 'plating_recognition', 1)
    const detail = await detailFor(job.id)
    const result = detail.result
    assert.ok(result && 'recognition' in result)
    assert.equal(result.recognition.language, 'en-US')
    assert.deepEqual(result.recognition.foregroundCoordinates?.subjectPoints, [
      { x: 51, y: 43 },
      { x: 259, y: 196 },
    ])
    assert.deepEqual(result.recognition.negativePoints, [{ x: 610 / 999, y: 800 / 999 }])
    const updated = await getMeal(meal.id)
    assert.deepEqual(
      updated.platingJson,
      variant === 'matching' ? { ...original, recognition: result.recognition } : plating,
    )
    assert.equal(updated.revision, variant === 'matching' ? meal.revision + 1 : meal.revision)
  }

  const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  const content = (await generate({ jobId: randomUUID(), userId: accountA.id, sourceText })).content
  const [recipe] = await db.transaction(async (tx) =>
    tx
      .insert(recipes)
      .values({
        userId: accountA.id,
        title: content.name,
        contentJson: content,
        syncSeq: await allocateNextSyncSeq(tx, accountA.id),
      })
      .returning(),
  )
  const input = { targetType: 'recipe', targetId: recipe.id, imageAssetId: asset.id, clientRequestId: randomUUID() }
  await expectError(await postMealJob('plating-recognition', input, accountB), 'RECIPE_NOT_FOUND')
  const job = await readJobResponse(await postMealJob('plating-recognition', input), 202)
  await worker.processJob(job.id, 'plating_recognition', 1)
  const result = (await detailFor(job.id)).result
  assert.ok(result && 'targetType' in result && result.targetType === 'recipe')
  const list = await request(
    basePath + '?type=plating_recognition&targetEntityType=recipe&targetEntityId=' + recipe.id,
    accountA,
  )
  const jobs = listJobsResponseSchema.parse(await list.json()).jobs
  assert.deepEqual(
    jobs.map(({ id, result }) => ({ id, result })),
    [{ id: job.id, result }],
  )
  assert.deepEqual((await db.select().from(recipes).where(eq(recipes.id, recipe.id)))[0], recipe)
})

function recipeSnapshot() {
  return {
    foods: [
      {
        name: '番茄鸡蛋汤',
        sourceKind: 'recipe' as const,
        ingredients: [
          { id: randomUUID(), name: '鸡蛋', category: 'eggs', amounts: [{ id: randomUUID() }] },
          { id: randomUUID(), name: '番茄', category: 'vegetables', amounts: [] },
        ],
        steps: [],
      },
    ] as const,
  }
}

test('食谱营养冻结输入，食材 ID 错误有限重试，成功结果不重复落库', async () => {
  const meal = await makeMeal(accountA, 'recipe')
  const mealSnapshot = recipeSnapshot()
  const input = { mealId: meal.id, mealSnapshot, clientRequestId: randomUUID() }
  const imageMeal = await makeMeal()
  await expectError(await postMealJob('recipe-nutrition', { ...input, mealId: imageMeal.id }), 'MEAL_SOURCE_MISMATCH')
  await expectError(await postMealJob('recipe-nutrition', input, accountB), 'MEAL_NOT_FOUND')
  const job = await readJobResponse(await postMealJob('recipe-nutrition', input), 202)
  assert.deepEqual((await getMeal(meal.id)).initialInputJson, mealSnapshot)
  const fixture = createMockAiGenerator()
  const wrongId = await newWorker(async (request) => {
    const response = await fixture(request)
    const content = response.content as { foods: [{ ingredients: { ingredient_id: string }[] }] }
    content.foods[0].ingredients[0].ingredient_id = randomUUID()
    return response
  })
  await assert.rejects(wrongId.processJob(job.id, 'recipe_nutrition', 1), /AI_OUTPUT_INVALID/)
  await wrongId.processJob(job.id, 'recipe_nutrition', 2)
  assert.equal((await detailFor(job.id)).job.errorCode, 'AI_OUTPUT_INVALID')
  assert.deepEqual(
    (await getAttempts(job.id)).map(({ jobType, errorCode }) => [jobType, errorCode]),
    [
      ['recipe_nutrition', 'AI_OUTPUT_INVALID'],
      ['recipe_nutrition', 'AI_OUTPUT_INVALID'],
    ],
  )

  const retry = { ...input, clientRequestId: randomUUID(), retryOfJobId: job.id }
  const retryJob = await readJobResponse(await postMealJob('recipe-nutrition', retry), 202)
  const worker = await newWorker()
  await Promise.all([
    worker.processJob(retryJob.id, 'recipe_nutrition', 1),
    worker.processJob(retryJob.id, 'recipe_nutrition', 1),
  ])
  const rows = await db.select().from(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.mealId, meal.id))
  assert.equal(rows.length, 1)
  const [food] = rows[0].snapshotJson.foods
  assert.deepEqual(
    food.ingredients.map(({ id }) => id),
    mealSnapshot.foods[0].ingredients.map(({ id }) => id),
  )
  assert.equal(food.estimatedGrams, 60)
  assert.equal(food.estimatedEatenGrams, 60)
  assert.deepEqual(food.nutrition, { energyKcal: 76.8, proteinG: 4.8, fatG: 4.8, carbsG: 3.6, fiberG: 0.6 })
  assert.equal((await getAttempts(retryJob.id)).length, 1)
  assert.equal((await getMeal(meal.id)).syncSeq, 4)
  await readJobResponse(await postMealJob('recipe-nutrition', retry), 200)
})

test('食谱生成与食记共用各自的独立并发桶', async () => {
  for (let i = 0; i < settings.userMaxActiveJobs; i += 1) await seedJob(accountA)
  await expectError(await submit(accountA, jobInput()), 'FREE_CONCURRENCY_LIMIT')
  await seedJob(accountA, { jobType: 'meal_edit' })
  const meal = await makeMeal()
  const asset = await makeAsset()
  const items = await Promise.all(
    Array.from({ length: 4 }, () =>
      postMealJob('plating-recognition', {
        targetType: 'meal',
        targetId: meal.id,
        imageAssetId: asset.id,
        clientRequestId: randomUUID(),
      }),
    ),
  )
  assert.deepEqual(items.map(({ status }) => status).sort(), [202, 202, 429, 429])
  await db
    .update(aiJobs)
    .set({ status: 'failed' })
    .where(and(eq(aiJobs.userId, accountA.id), eq(aiJobs.jobType, 'recipe_generate')))
  await readJobResponse(await submit(accountA, jobInput()), 202)
})

test('摆盘坐标越界与非法 JSON 有限重试，模型 401 和 400 直接失败', async () => {
  const meal = await makeMeal()
  const asset = await makeAsset()
  const requestBody = { targetType: 'meal', targetId: meal.id, imageAssetId: asset.id }
  for (const [status, errorCode] of [
    [401, 'AI_AUTH_FAILED'],
    [400, 'AI_BAD_REQUEST'],
    [200, 'AI_OUTPUT_INVALID'],
  ] as const) {
    const job = await readJobResponse(
      await postMealJob('plating-recognition', {
        ...requestBody,
        clientRequestId: randomUUID(),
      }),
      202,
    )
    let calls = 0
    const worker = await newWorker(
      mockedResponses(async (_url, options) => {
        const { text, reasoning, max_output_tokens: maxOutputTokens } = JSON.parse(String(options?.body))
        assert.deepEqual(
          [text.format.type, text.format.strict, reasoning.effort, maxOutputTokens],
          ['json_schema', true, 'none', 2048],
        )
        calls += 1
        if (status !== 200) return new Response('上游原始错误', { status })
        if (calls === 1)
          return modelStream({
            name: '鸡蛋',
            edible: true,
            is_platable: true,
            subject_points: [0, 0, 1000, 999],
            negative_points: [],
          })
        return new Response('data: {非法 JSON}\n\n')
      }),
    )
    if (status === 200) {
      await assert.rejects(worker.processJob(job.id, 'plating_recognition', 1), /AI_OUTPUT_INVALID/)
      await worker.processJob(job.id, 'plating_recognition', 2)
    } else {
      await worker.processJob(job.id, 'plating_recognition', 1)
    }
    const detail = await detailFor(job.id)
    assert.deepEqual([detail.job.status, detail.job.errorCode, detail.result], ['failed', errorCode, undefined])
    assert.ok(!detail.job.errorMessage?.includes('上游原始错误'))
    const records = await getAttempts(job.id)
    assert.deepEqual(
      records.map((record) => [record.jobType, record.errorCode, record.totalTokens]),
      status === 200
        ? [
            ['plating_recognition', errorCode, 52],
            ['plating_recognition', errorCode, null],
          ]
        : [['plating_recognition', errorCode, null]],
    )
  }
  assert.deepEqual(await getMeal(meal.id), meal)
})

test('视觉任务拒绝 HEIC，且不会读对象、调用模型或重试', async (t) => {
  const heic = await makeAsset(accountA, 'ready', Buffer.from('HEIC 格式保护'), 'image/heic')
  const model = t.mock.fn<MealAiGenerator>(async () => {
    throw new Error('不应调用模型')
  })
  const storage = createS3ObjectStorage(getStorageConfig())
  const read = t.mock.method(storage, 'getObject', async () => {
    throw new Error('不应读取对象')
  })
  const worker = await newWorker(model, storage)

  for (const [path, type, payload] of [
    ['meal-image-analysis', 'meal_image_analysis', { mealId: (await makeMeal()).id }],
    ['plating-recognition', 'plating_recognition', { targetType: 'meal', targetId: (await makeMeal()).id }],
  ] as const) {
    const job = await readJobResponse(
      await postMealJob(path, { ...payload, imageAssetId: heic.id, clientRequestId: randomUUID() }),
      202,
    )
    await worker.processJob(job.id, type, 1)
    await worker.processJob(job.id, type, 2)
    const { job: detail } = await detailFor(job.id)
    assert.equal(detail.status, 'failed')
    assert.equal(detail.attemptCount, 1)
    assert.equal(detail.errorCode, 'MEDIA_FORMAT_UNSUPPORTED')
    assert.match(detail.errorMessage ?? '', /JPEG、PNG 或 WebP/)
    assert.deepEqual(await getAttempts(job.id), [])
  }
  assert.equal(read.mock.callCount(), 0)
  assert.equal(model.mock.callCount(), 0)
})

test('分诊拒绝、自动派发及多菜确认', async () => {
  const { createMockTriageGenerator, createRecipeTriageWorker } = await import('../services/recipe-triage-worker.js')
  assert.ok(boss)
  const queue = boss
  const worker = createRecipeTriageWorker(
    db,
    createWorkerJobRepository(db),
    (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload),
    createMockTriageGenerator(),
  )
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accountA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const triage = async (text: string, plateSeedId?: string) => {
    const response = await post(`${basePath}/recipe-triage`, {
      sourceText: text,
      plateSeedId,
      clientRequestId: randomUUID(),
    })
    assert.equal(response.status, 202)
    const body = (await response.json()) as { job: { id: string } }
    await worker.processJob(body.job.id, 1)
    const detail = await request(`${basePath}/${body.job.id}`, accountA)
    assert.equal(detail.status, 200)
    return {
      id: body.job.id,
      body: (await detail.json()) as {
        result: {
          outcome: string
          autoDispatchedJobId: string | null
          remainingSlots: number
          candidates: { candidateId: string; title: string; cleanedText?: string }[]
        }
      },
    }
  }
  const rejected = await triage('非食谱探店')
  assert.equal(rejected.body.result.outcome, 'rejected')
  const plateSeedId = randomUUID()
  const single = await triage('番茄炒蛋', plateSeedId)
  assert.equal(single.body.result.outcome, 'auto_dispatched')
  assert.ok(single.body.result.autoDispatchedJobId)
  const [child] = await db.select().from(aiJobs).where(eq(aiJobs.id, single.body.result.autoDispatchedJobId))
  assert.equal(child.parentJobId, single.id)
  assert.equal((child.inputPayload as { title: string }).title, single.body.result.candidates[0].title)
  const childDetail = (await (await request(`${basePath}/${child.id}`, accountA)).json()) as {
    job: { displayTitle: string; progressStage: string }
  }
  assert.equal(childDetail.job.displayTitle, single.body.result.candidates[0].title)
  assert.equal(childDetail.job.progressStage, 'queued')
  assert.equal((child.inputPayload as { plateSeedId: string }).plateSeedId, plateSeedId)
  const multi = await triage('多菜合集')
  assert.equal(multi.body.result.outcome, 'needs_selection')
  assert.equal(multi.body.result.candidates[0].cleanedText, undefined)
  assert.equal(multi.body.result.remainingSlots, 4)
  const selections = multi.body.result.candidates.map((candidate) => ({
    candidateId: candidate.candidateId,
    plateSeedId: randomUUID(),
  }))
  const clientRequestId = randomUUID()
  const path = `${basePath}/recipe-triage/${multi.id}/confirm`
  const response = await post(path, { selections, clientRequestId })
  assert.equal(response.status, 202)
  const dispatched = (await response.json()) as {
    dispatchedJobs: { candidateId: string; jobId: string; title: string; plateSeedId: string }[]
  }
  for (const selection of selections)
    assert.equal(
      dispatched.dispatchedJobs.find((job) => job.candidateId === selection.candidateId)?.plateSeedId,
      selection.plateSeedId,
    )
  for (const item of dispatched.dispatchedJobs) {
    const [row] = await db.select().from(aiJobs).where(eq(aiJobs.id, item.jobId))
    assert.equal((row.inputPayload as { title: string }).title, item.title)
  }
  assert.equal((await post(path, { selections, clientRequestId })).status, 200)
  assert.equal((await post(path, { selections, clientRequestId: randomUUID() })).status, 409)
  await seedJob(accountA)
  const next = await triage('多菜合集')
  const limited = await post(`${basePath}/recipe-triage/${next.id}/confirm`, {
    selections,
    clientRequestId: randomUUID(),
  })
  assert.equal(limited.status, 429)
  assert.equal(((await limited.json()) as { details: { remainingSlots: number } }).details.remainingSlots, 1)
  const selected = dispatched.dispatchedJobs[0]
  const [parent] = await db.select().from(aiJobs).where(eq(aiJobs.id, multi.id))
  const result = parent.resultPayload as { candidates: { candidateId: string; cleanedText: string }[] }
  const candidate = result.candidates.find((item) => item.candidateId === selected.candidateId)
  assert.ok(candidate)
  await db.update(aiJobs).set({ status: 'failed' }).where(eq(aiJobs.id, selected.jobId))
  const retryInput = { clientRequestId: randomUUID(), retryOfJobId: selected.jobId }
  const retry = await readJobResponse(await submit(accountA, retryInput), 202)
  const [retried] = await findJobs(accountA.id, retryInput.clientRequestId)
  assert.deepEqual(retried.inputPayload, {
    sourceText: candidate.cleanedText,
    plateSeedId: selected.plateSeedId,
    title: selected.title,
  })
  assert.deepEqual(await readJobResponse(await submit(accountA, retryInput), 200), retry)
  await expectError(
    await submit(accountB, { clientRequestId: randomUUID(), retryOfJobId: selected.jobId }),
    'JOB_NOT_FOUND',
  )
  await expectError(
    await submit(accountA, { clientRequestId: randomUUID(), retryOfJobId: retry.id }),
    'JOB_RETRY_NOT_ALLOWED',
  )
  const list = (await (await request(basePath, accountA)).json()) as {
    jobs: { id: string; displayTitle: string; progressStage: string }[]
  }
  const listedChild = list.jobs.find((job) => job.id === child.id)
  assert.equal(listedChild?.displayTitle, single.body.result.candidates[0].title)
  assert.equal(listedChild?.progressStage, 'queued')
  const { createRecipeJobWorker } = await import('../services/recipe-job-worker.js')
  const recipeWorker = createRecipeJobWorker(
    createWorkerJobRepository(db),
    createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false }),
  )
  await recipeWorker.processJob(child.id)
  const [saved] = await db.select().from(recipes).where(eq(recipes.sourceJobId, child.id))
  assert.equal(saved.title, single.body.result.candidates[0].title)
  assert.equal((saved.contentJson as { name: string }).name, saved.title)
  const completed = (await (await request(`${basePath}/${child.id}`, accountA)).json()) as {
    job: { progressStage: string }
  }
  assert.equal(completed.job.progressStage, 'saving')
  const logs = await db.select().from(promptInvocations).where(eq(promptInvocations.jobId, single.id))
  assert.equal(logs.length, 1)
})

test('单菜入队失败时回滚子任务与父任务终态', async () => {
  const { createMockTriageGenerator, createRecipeTriageWorker } = await import('../services/recipe-triage-worker.js')
  const response = await app.request(`${basePath}/recipe-triage`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accountA.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceText: '番茄炒蛋', clientRequestId: randomUUID() }),
  })
  assert.equal(response.status, 202)
  const { job } = (await response.json()) as { job: { id: string } }
  const worker = createRecipeTriageWorker(
    db,
    createWorkerJobRepository(db),
    async () => {
      throw new Error('queue failure')
    },
    createMockTriageGenerator(),
  )
  await assert.rejects(worker.processJob(job.id, 1))
  const children = await db.select().from(aiJobs).where(eq(aiJobs.parentJobId, job.id))
  assert.equal(children.length, 0)
  const [parent] = await db.select().from(aiJobs).where(eq(aiJobs.id, job.id))
  assert.equal(parent.status, 'processing')
  assert.equal(parent.resultPayload, null)
})

test('分诊复杂度仅对 simple 标记 simpleRecipe，缺失或非法值默认按 complex 兜底且不暴露给客户端', async () => {
  const { createRecipeTriageWorker } = await import('../services/recipe-triage-worker.js')
  assert.ok(boss)
  const queue = boss
  const postB = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accountB.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const runTriage = async (candidates: unknown[]) => {
    const worker = createRecipeTriageWorker(
      db,
      createWorkerJobRepository(db),
      (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload),
      async () => ({
        content: { is_recipe: true, reject_reason: null, truncated: false, candidates },
        invocation: {
          provider: 'mock',
          model: 'mock-triage',
          promptVersion: 'recipe-triage-prompt-v1.1.0',
          providerRequestId: null,
          inputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          cacheHitTokens: null,
          cacheMissTokens: null,
          totalTokens: null,
          latencyMs: 1,
        },
      }),
    )
    const response = await postB(`${basePath}/recipe-triage`, {
      sourceText: '测试分诊复杂度',
      clientRequestId: randomUUID(),
    })
    assert.equal(response.status, 202)
    const { job } = (await response.json()) as { job: { id: string } }
    await worker.processJob(job.id, 1)
    const detail = await request(`${basePath}/${job.id}`, accountB)
    assert.equal(detail.status, 200)
    return {
      id: job.id,
      body: (await detail.json()) as {
        result: {
          autoDispatchedJobId: string | null
          candidates: Record<string, unknown>[]
        }
      },
    }
  }

  // 1. 单菜 simple -> 自动派发携带 simpleRecipe: true
  const simpleSingle = await runTriage([
    {
      candidate_id: 'cand_1',
      title: '热拿铁',
      summary: '浓缩加牛奶',
      relation_type: 'single',
      complexity: 'simple',
      cleaned_text: '浓缩咖啡加牛奶',
    },
  ])
  assert.equal('complexity' in simpleSingle.body.result.candidates[0], false)
  assert.ok(simpleSingle.body.result.autoDispatchedJobId)
  const [simpleChild] = await db
    .select()
    .from(aiJobs)
    .where(eq(aiJobs.id, simpleSingle.body.result.autoDispatchedJobId))
  assert.equal((simpleChild.inputPayload as { simpleRecipe?: boolean }).simpleRecipe, true)

  // 2. 单菜非法 complexity -> 容错通过且兜底为 complex（不写 simpleRecipe）
  const invalidSingle = await runTriage([
    {
      candidate_id: 'cand_1',
      title: '红烧肉',
      summary: '炒糖色炖煮',
      relation_type: 'single',
      complexity: 'medium',
      cleaned_text: '五花肉焯水炒糖色炖煮',
    },
  ])
  assert.ok(invalidSingle.body.result.autoDispatchedJobId)
  const [fallbackChild] = await db
    .select()
    .from(aiJobs)
    .where(eq(aiJobs.id, invalidSingle.body.result.autoDispatchedJobId))
  assert.equal('simpleRecipe' in (fallbackChild.inputPayload as Record<string, unknown>), false)

  // 3. 多菜确认：仅 simple 写入 simpleRecipe，complex 与缺失均不写
  const multi = await runTriage([
    {
      candidate_id: 'cand_1',
      title: '拍黄瓜',
      summary: '切块拌匀',
      relation_type: 'collection_item',
      complexity: 'simple',
      cleaned_text: '黄瓜拍碎加蒜醋拌匀',
    },
    {
      candidate_id: 'cand_2',
      title: '辣白菜',
      summary: '盐渍发酵',
      relation_type: 'collection_item',
      complexity: 'complex',
      cleaned_text: '白菜盐渍抹酱发酵',
    },
    {
      candidate_id: 'cand_3',
      title: '家常豆腐',
      summary: '煎焖入味',
      relation_type: 'collection_item',
      cleaned_text: '豆腐切片煎后焖煮',
    },
  ])
  const confirm = await postB(`${basePath}/recipe-triage/${multi.id}/confirm`, {
    clientRequestId: randomUUID(),
    selections: [{ candidateId: 'cand_1' }, { candidateId: 'cand_2' }, { candidateId: 'cand_3' }],
  })
  assert.equal(confirm.status, 202)
  const { dispatchedJobs } = (await confirm.json()) as {
    dispatchedJobs: { candidateId: string; jobId: string }[]
  }
  const byCandidate = new Map(dispatchedJobs.map((item) => [item.candidateId, item.jobId]))
  const [c1] = await db
    .select()
    .from(aiJobs)
    .where(eq(aiJobs.id, byCandidate.get('cand_1')!))
  const [c2] = await db
    .select()
    .from(aiJobs)
    .where(eq(aiJobs.id, byCandidate.get('cand_2')!))
  const [c3] = await db
    .select()
    .from(aiJobs)
    .where(eq(aiJobs.id, byCandidate.get('cand_3')!))
  assert.equal((c1.inputPayload as { simpleRecipe?: boolean }).simpleRecipe, true)
  assert.equal('simpleRecipe' in (c2.inputPayload as Record<string, unknown>), false)
  assert.equal('simpleRecipe' in (c3.inputPayload as Record<string, unknown>), false)
})
