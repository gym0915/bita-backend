/**
 * [INPUT]: 使用 Hono 应用、bita_test 业务表、同步发号器和 pg-boss 队列。
 * [OUTPUT]: 验证食谱任务提交、活跃上限、重试、幂等和查询范围。
 * [POS]: 从 HTTP 接口覆盖任务业务与数据库事务。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueRecipeGenerateJob, QUEUE_NAMES, startQueue } from '../db/queue.js'
import { aiJobs, recipes, refreshSessions, users } from '../db/schema.js'
import { errors } from '../lib/errors.js'
import { createAccessTokens } from '../lib/jwt.js'
import { allocateNextSyncSeq } from '../repositories/sync-repository.js'
import { jobDetailResponseSchema, listJobsResponseSchema } from '../schemas/jobs.js'
import { recipeContentSchema } from '../schemas/recipe.js'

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
  const url = getTestDatabaseUrl()
  database = createDatabase(url)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
    .catch(() => { throw new Error('无法连接 bita_test，请检查测试数据库配置') })
  if (rows[0]?.name !== 'bita_test') throw new Error('集成测试只连接 bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
  const queue = createQueue(url)
  boss = queue
  await startQueue(queue).catch(() => { throw new Error('无法启动 bita_test 队列') })
  app = createApp({ db, settings, enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload) })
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
      const jobIds = sql.join(jobs.map(({ id }) => sql`${id}`), sql`, `)
      await tx.execute(sql`
        DELETE FROM pgboss.job
        WHERE name = ${QUEUE_NAMES.RECIPE_GENERATE} AND data->>'jobId' IN (${jobIds})
      `)
    }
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
  const [{ sessionId }] = await db.insert(refreshSessions).values({
    userId: id,
    installationId: randomUUID(),
    refreshTokenHash: randomUUID(),
    expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
  }).returning({ sessionId: refreshSessions.id })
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
  assert.deepEqual(await response.json(), { code, message })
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
  return db.select().from(aiJobs).where(and(eq(aiJobs.userId, userId), eq(aiJobs.clientRequestId, clientRequestId)))
}

type JobFixture = Partial<Pick<typeof aiJobs.$inferInsert, 'status' | 'jobType' | 'errorCode' | 'errorMessage' | 'createdAt'>>

async function seedJob(account: Account, fields: JobFixture = {}) {
  const [{ id }] = await db.insert(aiJobs).values({
    userId: account.id,
    jobType: 'recipe_generate',
    clientRequestId: randomUUID(),
    inputPayload: { sourceText },
    ...fields,
  }).returning({ id: aiJobs.id })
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
  await expectError(await submit(accountA, blocked), 'TOO_MANY_ACTIVE_JOBS')
  assert.deepEqual(await findJobs(accountA.id, blocked.clientRequestId), [])
  assert.deepEqual(await readJobResponse(await submit(accountA, input), 200), first)
  await expectError(await submit(accountA, { ...input, sourceText: '新原文' }), 'IDEMPOTENCY_CONFLICT')
  await readJobResponse(await submit(accountB, blocked), 202)
})

test('账号行锁限制并发提交，队列使用任务配置的重试次数', async () => {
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
      await expectError(response, 'TOO_MANY_ACTIVE_JOBS')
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
  const duplicate = await readJobResponse(await submit(accountA, { ...serialInput, sourceText: ` ${sourceText} ` }), 200)
  assert.deepEqual(duplicate, first)

  const concurrentInput = jobInput()
  const concurrent = await Promise.all([submit(accountA, concurrentInput), submit(accountA, concurrentInput)])
  concurrent.sort((a, b) => b.status - a.status)
  const concurrentFirst = await readJobResponse(concurrent[0], 202)
  assert.deepEqual(await readJobResponse(concurrent[1], 200), concurrentFirst)

  for (const job of [first, concurrentFirst]) {
    const rows = await findJobs(accountA.id, job.clientRequestId)
    assert.deepEqual(rows.map(({ id }) => id), [job.id])
    assert.deepEqual(await queueJobs(job.id), [{ data: { jobId: job.id } }])
  }
})

test('相同幂等键提交不同原文返回 409', async () => {
  const input = jobInput()
  const job = await readJobResponse(await submit(accountA, input), 202)
  await expectError(await submit(accountA, { ...input, sourceText: '蒸鸡蛋' }), 'IDEMPOTENCY_CONFLICT')
  assert.deepEqual(await queueJobs(job.id), [{ data: { jobId: job.id } }])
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
  const queued = await seedJob(accountA, { createdAt: new Date('2026-01-01T00:00:00Z') })
  const failed = await seedJob(accountA, {
    status: 'failed',
    createdAt: new Date('2026-01-02T00:00:00Z'),
    errorCode: 'RECIPE_GENERATE_FAILED',
    errorMessage: '食谱生成失败',
  })
  const succeeded = await seedJob(accountA, { status: 'succeeded', createdAt: new Date('2026-01-03T00:00:00Z') })
  const content = recipeContentSchema.parse({
    name: sourceText,
    servings: { stated: null, estimated_people: 1 },
    ingredients: [{
      name: '鲈鱼', category: 'seafood', role: 'main', emoji: null, is_estimated: false, substitutes: [],
      uses: [{ at: '蒸鱼', anchor: null, quantity_value: 1, quantity_modifier: null, unit: '条' }],
    }],
    preparation: [],
    steps: [{ step: '蒸鱼', order: 1, details: '蒸 8 分钟', highlights: [], timers: [], tips: [] }],
    tips: [],
    time: {
      stated: null, prep_active_minutes: null, prep_wait_minutes: null,
      steps_active_minutes: null, steps_wait_minutes: 8, basis: '食谱原文',
    },
    equipment: [], tools: [], cuisine_tags: [], category: 'seafood', emoji: null,
    season: [], cooking_methods: ['steam'], difficulty: '简单', flavor: { taste: null, mouthfeel: null },
  })
  const [recipe] = await db.transaction(async (tx) => {
    const syncSeq = await allocateNextSyncSeq(tx, accountA.id)
    return tx.insert(recipes).values({
      userId: accountA.id, sourceJobId: succeeded, title: sourceText, contentJson: content, syncSeq,
    }).returning()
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
    id: recipe.id, title: sourceText, schemaVersion: 'v1', content, revision: 1,
    createdAt: recipe.createdAt.toISOString(), updatedAt: recipe.updatedAt.toISOString(),
  })
  const repeat = await readJobResponse(await submit(accountA, {
    sourceText, clientRequestId: detail.job.clientRequestId,
  }), 200)
  assert.equal(repeat.resultRecipeId, recipe.id)

  await db.update(recipes).set({ deletedAt: new Date() }).where(eq(recipes.id, recipe.id))
  const deleted = await readJobResponse(await request(`${basePath}/${succeeded}`, accountA), 200)
  assert.equal(deleted.resultRecipeId, recipe.id)

  const sameTime = new Date('2026-01-04T00:00:00Z')
  const fixtures = Array.from({ length: 21 }, (_, i) => ({
    userId: accountA.id,
    jobType: 'recipe_generate' as const,
    clientRequestId: randomUUID(),
    inputPayload: { sourceText },
    status: i % 2 ? 'processing' as const : 'queued' as const,
    createdAt: sameTime,
  }))
  const inserted = await db.insert(aiJobs).values(fixtures).returning({ id: aiJobs.id, status: aiJobs.status })
  const expected = inserted.map(({ id }) => id).sort().reverse()
  const processing = inserted.filter(({ status }) => status === 'processing').map(({ id }) => id).sort().reverse()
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
    assert.deepEqual(jobs.map(({ id }) => id), ids)
  }
})

test('查询只返回本账号的食谱任务', async () => {
  const mealJob = await seedJob(accountA, { jobType: 'meal_image_analysis' })
  const recipeJob = await seedJob(accountA)
  const list = await request(basePath, accountA)
  assert.equal(list.status, 200)
  assert.deepEqual(listJobsResponseSchema.parse(await list.json()).jobs.map(({ id }) => id), [recipeJob])
  await expectError(await request(`${basePath}/${mealJob}`, accountA), 'JOB_NOT_FOUND')
})

test('跨账号只返回各自任务，退出后的令牌无法调用三个接口', async () => {
  const a = await seedJob(accountA)
  const b = await seedJob(accountB)
  await expectError(await request(`${basePath}/${a}`, accountB), 'JOB_NOT_FOUND')
  await expectError(await request(`${basePath}/${randomUUID()}`, accountA), 'JOB_NOT_FOUND')
  const list = await request(basePath, accountB)
  assert.equal(list.status, 200)
  assert.deepEqual(listJobsResponseSchema.parse(await list.json()).jobs.map(({ id }) => id), [b])

  const logout = await app.request('/api/v1/auth/logout', {
    method: 'POST', headers: { Authorization: `Bearer ${accountA.token}` },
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
  await expectError(await request(`${basePath}/raw-path?status=raw-query`, accountA),
    'VALIDATION_ERROR', '任务 ID 必须是有效的 UUID')
  assert.equal(log.mock.callCount(), 1)
  assert.match(String(log.mock.calls[0].arguments[0]), /^GET \/api\/v1\/jobs\/:id 400 \d+ms$/)

  for (const status of ['', 'queued,invalid']) {
    await expectError(await request(`${basePath}?status=${status}`, accountA),
      'VALIDATION_ERROR', 'status 仅支持 queued、processing、succeeded、failed')
  }
  for (const limit of ['0', '51', '1.5', 'invalid']) {
    await expectError(await request(`${basePath}?limit=${limit}`, accountA),
      'VALIDATION_ERROR', 'limit 必须是 1 到 50 之间的整数')
  }
})
