/**
 * [INPUT]: 使用 bita_test、真实队列、Hono API、Worker 服务和同步发号器。
 * [OUTPUT]: 验证食谱与占位盘图 ID 落库、独立记账、失败分流和恢复消费。
 * [POS]: 从任务提交到结果读取覆盖 Worker 集成流程。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { asc, eq, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueRecipeGenerateJob, QUEUE_NAMES, startQueue } from '../db/queue.js'
import { aiJobs, promptInvocations, recipes, refreshSessions, users } from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { allocateNextSyncSeq } from '../repositories/sync-repository.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { jobDetailResponseSchema } from '../schemas/jobs.js'
import { RECIPE_SCHEMA_VERSION, recipeContentSchema } from '../schemas/recipe.js'
import { createMockRecipeGenerator } from './mock-recipe-generator.js'
import { RecipeGenerationError, type RecipeInvocationMetrics } from './recipe-generator.js'
import { createRecipeJobWorker } from './recipe-job-worker.js'

const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
}
const basePath = '/api/v1/jobs'
const queueName = QUEUE_NAMES.RECIPE_GENERATE
const sourceText = '番茄鸡蛋羹'
const failureCode = 'AI_UPSTREAM_ERROR'
const fakeKey = 'test-only-provider-key'
const invocation: RecipeInvocationMetrics = {
  provider: 'deepseek',
  model: 'deepseek-flash',
  promptVersion: 'recipe-structuring-prompt-v1.2.0',
  providerRequestId: 'provider-id-1',
  inputTokens: 20,
  outputTokens: 14,
  reasoningTokens: 4,
  cacheHitTokens: 12,
  cacheMissTokens: 8,
  totalTokens: 34,
  latencyMs: 35,
}
const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: true })

let databaseUrl: string
let database: ReturnType<typeof createDatabase> | undefined
let db: ReturnType<typeof createDatabase>['db']
let boss: ReturnType<typeof createQueue> | undefined
let app: ReturnType<typeof createApp>
let worker: ReturnType<typeof createRecipeJobWorker>
let userId: string | undefined
let token: string

before(async () => {
  process.env.FREE_MAX_ACTIVE_RECIPE_JOBS = String(settings.userMaxActiveJobs)
  process.env.FREE_MAX_RECIPE_SELECTION = String(settings.userMaxActiveJobs)
  let url: URL
  try {
    url = new URL(process.env.TEST_DATABASE_URL ?? '')
  } catch {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('集成测试只连接 bita_test')
  }
  databaseUrl = url.href
  database = createDatabase(databaseUrl)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name').catch(() => {
    throw new Error('无法连接 bita_test，请检查测试数据库配置')
  })
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })

  const queue = createQueue(databaseUrl)
  boss = queue
  await startQueue(queue)
  worker = createRecipeJobWorker(createWorkerJobRepository(db), generate)
  app = createApp({ db, settings, enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload) })

  const [account] = await db.insert(users).values({ displayName: 'Worker 测试账号' }).returning({ id: users.id })
  userId = account.id
  const [{ id }] = await db
    .insert(refreshSessions)
    .values({
      userId,
      installationId: randomUUID(),
      refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
    })
    .returning({ id: refreshSessions.id })
  token = await createAccessTokens(settings.jwtSecret, settings.accessTokenTtl).sign(userId, id)
})

after(async () => {
  try {
    const fixtureUserId = userId
    if (fixtureUserId) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          DELETE FROM pgboss.job
          WHERE name = ${queueName} AND data->>'jobId' IN (
            SELECT id::text FROM ai_jobs WHERE user_id = ${fixtureUserId}
          )
        `)
        await tx.delete(recipes).where(eq(recipes.userId, fixtureUserId))
        await tx.delete(aiJobs).where(eq(aiJobs.userId, fixtureUserId))
        await tx.delete(refreshSessions).where(eq(refreshSessions.userId, fixtureUserId))
        await tx.delete(users).where(eq(users.id, fixtureUserId))
      })
    }
  } finally {
    try {
      await boss?.stop()
    } finally {
      await database?.pool.end()
    }
  }
})

async function submit(text = sourceText, retryOfJobId?: string, plateSeedId?: string | null) {
  const response = await app.request(`${basePath}/recipe-generate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceText: text, retryOfJobId, plateSeedId, clientRequestId: randomUUID() }),
  })
  assert.equal(response.status, 202)
  return jobDetailResponseSchema.parse(await response.json()).job
}

async function detail(jobId: string) {
  const response = await app.request(`${basePath}/${jobId}`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(response.status, 200)
  return jobDetailResponseSchema.parse(await response.json())
}

async function readJob(jobId: string) {
  const [row] = await db.select().from(aiJobs).where(eq(aiJobs.id, jobId))
  assert.ok(row)
  return row
}

function findRecipes(jobId: string) {
  return db.select().from(recipes).where(eq(recipes.sourceJobId, jobId))
}

function findInvocations(jobId: string) {
  return db
    .select()
    .from(promptInvocations)
    .where(eq(promptInvocations.jobId, jobId))
    .orderBy(asc(promptInvocations.attemptNumber))
}

async function queueState(jobId: string) {
  const { rows } = await database!.pool.query<{ state: string }>(
    "SELECT state FROM pgboss.job WHERE name = $1 AND data->>'jobId' = $2",
    [queueName, jobId],
  )
  assert.equal(rows.length, 1)
  return rows[0].state
}

test('独立 Worker 恢复消费，pg-boss 重试耗尽后同步失败，并可优雅退出', { timeout: 55_000 }, async () => {
  const { id } = await submit()
  const failure = await submit('原文机密 [MOCK_FAIL]')
  assert.equal((await readJob(id)).status, 'queued')
  assert.equal(await queueState(id), 'created')

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/worker.ts'], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      NODE_ENV: 'test',
      AI_GENERATOR_MODE: 'mock',
      RECIPE_GENERATOR_MODE: 'mock',
      DEEPSEEK_API_KEY: fakeKey,
      WORKER_CONCURRENCY: '3',
      MOCK_JOB_DELAY_MS: '0',
      MOCK_FAIL_ENABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })
  const closed = once(child, 'close')
  try {
    const deadline = performance.now() + 45_000
    while (performance.now() < deadline && child.exitCode === null) {
      if ((await queueState(failure.id)) === 'failed') break
      await setTimeout(100)
    }
    assert.equal(await queueState(id), 'completed')
    assert.equal((await readJob(id)).status, 'succeeded')
    assert.equal((await findRecipes(id)).length, 1)
    assert.equal(await queueState(failure.id), 'failed')
    const failedJob = await readJob(failure.id)
    assert.equal(failedJob.status, 'failed')
    assert.equal(failedJob.attemptCount, 2)
    assert.equal(failedJob.errorCode, failureCode)
  } finally {
    child.kill('SIGTERM')
    const deadline = globalThis.setTimeout(() => child.kill('SIGKILL'), 8_000)
    try {
      assert.deepEqual(await closed, [0, null])
    } finally {
      clearTimeout(deadline)
    }
  }
  assert.equal(stderr, '')
  assert.ok(!stdout.includes(fakeKey))
  assert.ok(!stdout.includes('原文机密'))
  const entries = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const events = entries.map(({ event }) => event)
  assert.equal(events[0], 'worker_started')
  assert.equal(events.at(-1), 'worker_stopped')
  assert.deepEqual(
    entries.filter(({ jobId }) => jobId === failure.id).map(({ event }) => event),
    ['job_processing', 'job_retry', 'job_processing', 'job_failed'],
  )
})

test('消费后 API 返回完整食谱 v1，重放终态和缺失任务直接跳过', async () => {
  const plateSeedId = randomUUID()
  const { id } = await submit(sourceText, undefined, plateSeedId)
  let calls = 0
  const repository = createWorkerJobRepository(db)
  const measuredWorker = createRecipeJobWorker(repository, async (input) => {
    calls += 1
    return { ...(await generate(input)), invocation }
  })
  await measuredWorker.processJob(id)
  await measuredWorker.processJob(id)
  await measuredWorker.processJob(randomUUID())
  assert.equal(calls, 1)
  const record = {
    ...invocation,
    jobId: id,
    userId: userId!,
    attemptNumber: 1,
    status: 'succeeded' as const,
    errorCode: null,
  }
  await repository.recordInvocation({ ...record, totalTokens: 99 })
  const [{ id: invocationId, createdAt, ...storedInvocation }, ...duplicates] = await findInvocations(id)
  assert.ok(invocationId && createdAt)
  assert.deepEqual(duplicates, [])
  assert.deepEqual(storedInvocation, { ...record, jobType: 'recipe_generate' })

  const { job, recipe } = await detail(id)
  assert.equal(job.status, 'succeeded')
  assert.equal(job.attemptCount, 1)
  assert.ok(job.startedAt && job.completedAt)
  assert.ok(recipe)
  assert.equal(job.resultRecipeId, recipe.id)
  assert.equal(recipe.plateSeedId, plateSeedId)
  assert.equal(recipe.schemaVersion, RECIPE_SCHEMA_VERSION)
  assert.deepEqual(recipeContentSchema.parse(recipe.content), recipe.content)
  assert.equal(recipe.title, `${sourceText}（#${id.slice(0, 4)}）`)
  const stored = await findRecipes(id)
  assert.equal(stored.length, 1)
  assert.equal(stored[0].sourceText, sourceText)
  assert.equal(stored[0].plateSeedId, plateSeedId)
})

test('领取任务时读取占位盘图 ID，并将非法或缺失值转为 null', async () => {
  const repository = createWorkerJobRepository(db)
  const plateSeedId = randomUUID()
  for (const [value, expected] of [
    [plateSeedId.toUpperCase(), plateSeedId],
    ['invalid', null],
    [undefined, null],
  ] as const) {
    const { id } = await submit()
    await db
      .update(aiJobs)
      .set({ inputPayload: { sourceText, ...(value === undefined ? {} : { plateSeedId: value }) } })
      .where(eq(aiJobs.id, id))
    const claim = await repository.claimJob(id)
    assert.equal(claim.kind, 'claimed')
    if (claim.kind === 'claimed') assert.equal(claim.plateSeedId, expected)
  }
})

test('重投 processing 任务时复用来源任务的已有食谱', async () => {
  const { id } = await submit()
  const repository = createWorkerJobRepository(db)
  const claim = await repository.claimJob(id)
  assert.equal(claim.kind, 'claimed')
  const { content } = await generate({ jobId: id, userId: userId!, sourceText })
  const [existing] = await db.transaction(async (tx) => {
    const syncSeq = await allocateNextSyncSeq(tx, userId!)
    return tx
      .insert(recipes)
      .values({
        userId: userId!,
        sourceJobId: id,
        title: content.name,
        sourceText,
        contentJson: content,
        syncSeq,
      })
      .returning({ id: recipes.id })
  })

  await worker.processJob(id)
  const job = await readJob(id)
  assert.equal(job.attemptCount, 2)
  assert.equal(job.status, 'succeeded')
  assert.equal(job.resultRecipeId, existing.id)
  assert.deepEqual(
    (await findRecipes(id)).map(({ id }) => id),
    [existing.id],
  )
})

test('首次失败保持 processing，第二次失败收口并允许提交新任务', async (t) => {
  const secretText = '原文机密 [MOCK_FAIL]'
  const { id } = await submit(secretText)
  const log = t.mock.method(console, 'log', () => {})
  for (const attempt of [1, 2]) {
    await assert.rejects(worker.processJob(id), { message: failureCode })
    const job = await readJob(id)
    assert.equal(job.attemptCount, attempt)
    assert.equal(job.status, attempt < 2 ? 'processing' : 'failed')
    assert.equal(job.errorCode, attempt < 2 ? null : failureCode)
    assert.equal(job.errorMessage, attempt < 2 ? null : '食谱整理服务繁忙，请稍后重试')
    assert.equal(Boolean(job.completedAt), attempt === 2)
  }
  await worker.processJob(id)
  assert.equal((await readJob(id)).attemptCount, 2)
  assert.equal((await findRecipes(id)).length, 0)
  assert.deepEqual(
    (await findInvocations(id)).map(({ attemptNumber, status, errorCode }) => ({
      attemptNumber,
      status,
      errorCode,
    })),
    [
      { attemptNumber: 1, status: 'failed', errorCode: failureCode },
      { attemptNumber: 2, status: 'failed', errorCode: failureCode },
    ],
  )

  const allowedKeys = new Set([
    'ts',
    'level',
    'service',
    'requestId',
    'event',
    'jobId',
    'jobType',
    'status',
    'attemptCount',
    'maxAttempts',
    'durationMs',
    'provider',
    'model',
    'promptVersion',
    'recipeComplexity',
    'providerRequestId',
    'totalTokens',
    'errorCode',
  ])
  assert.deepEqual(
    log.mock.calls.map(({ arguments: [line] }) => {
      assert.ok(!String(line).includes(secretText))
      const entry = JSON.parse(String(line))
      assert.ok(Object.keys(entry).every((key) => allowedKeys.has(key)))
      return entry.event
    }),
    ['job_processing', 'job_retry', 'job_processing', 'job_failed', 'job_already_terminal'],
  )
  log.mock.restore()

  const retry = await submit(sourceText, id)
  assert.equal(retry.retryOfJobId, id)
  await worker.processJob(retry.id)
  assert.equal((await readJob(retry.id)).status, 'succeeded')
})

test('非法生成结果和缺少原文均进入失败分支', async () => {
  const invalidContentJob = await submit()
  const workerWithInvalidContent = createRecipeJobWorker(createWorkerJobRepository(db), async (input) => {
    const result = await generate(input)
    return { ...result, content: { ...result.content, ingredients: [] } }
  })
  await assert.rejects(workerWithInvalidContent.processJob(invalidContentJob.id), { message: 'AI_OUTPUT_INVALID' })
  assert.equal((await readJob(invalidContentJob.id)).status, 'processing')
  assert.equal((await findRecipes(invalidContentJob.id)).length, 0)
  assert.equal((await findInvocations(invalidContentJob.id))[0]?.errorCode, 'AI_OUTPUT_INVALID')

  const invalidInputJob = await submit()
  await db
    .update(aiJobs)
    .set({ inputPayload: { sourceText: 123 }, maxAttempts: 1 })
    .where(eq(aiJobs.id, invalidInputJob.id))
  await worker.processJob(invalidInputJob.id)
  const invalid = await readJob(invalidInputJob.id)
  assert.equal(invalid.status, 'failed')
  assert.equal(invalid.errorCode, 'JOB_INPUT_INVALID')
  assert.equal(invalid.errorMessage, '食谱原文无效，请重新提交')
  assert.deepEqual(await findInvocations(invalidInputJob.id), [])
  assert.equal((await findRecipes(invalidInputJob.id)).length, 0)
})

test('可重试错误独立记账，第二次成功后仅保存一份食谱', async () => {
  const { id } = await submit()
  let calls = 0
  const retryingWorker = createRecipeJobWorker(createWorkerJobRepository(db), async (input) => {
    calls += 1
    if (calls === 1) throw RecipeGenerationError.fromCode('AI_TIMEOUT', invocation)
    return { ...(await generate(input)), invocation: { ...invocation, providerRequestId: 'provider-id-2' } }
  })

  await assert.rejects(retryingWorker.processJob(id), { message: 'AI_TIMEOUT' })
  assert.equal((await readJob(id)).status, 'processing')
  const [first] = await findInvocations(id)
  assert.equal(first.attemptNumber, 1)
  assert.equal(first.status, 'failed')
  assert.equal(first.errorCode, 'AI_TIMEOUT')
  assert.equal(first.reasoningTokens, invocation.reasoningTokens)
  assert.equal(first.cacheHitTokens, invocation.cacheHitTokens)
  assert.equal(first.cacheMissTokens, invocation.cacheMissTokens)
  assert.equal(first.totalTokens, invocation.totalTokens)
  assert.equal(first.providerRequestId, invocation.providerRequestId)

  await retryingWorker.processJob(id)
  assert.equal((await readJob(id)).status, 'succeeded')
  assert.equal((await findRecipes(id)).length, 1)
  const [retained, second] = await findInvocations(id)
  assert.deepEqual(retained, first)
  assert.equal(second.attemptNumber, 2)
  assert.equal(second.status, 'succeeded')
  assert.equal(second.providerRequestId, 'provider-id-2')
})

test('不可重试错误记账后直接结束消费，终态重投跳过生成', async () => {
  const { id } = await submit()
  let calls = 0
  const authFailingWorker = createRecipeJobWorker(createWorkerJobRepository(db), async () => {
    calls += 1
    throw RecipeGenerationError.fromCode('AI_AUTH_FAILED', invocation)
  })

  await authFailingWorker.processJob(id)
  await authFailingWorker.processJob(id)
  assert.equal(calls, 1)
  const job = await readJob(id)
  assert.equal(job.status, 'failed')
  assert.equal(job.attemptCount, 1)
  assert.equal(job.errorCode, 'AI_AUTH_FAILED')
  assert.equal(job.errorMessage, '食谱整理服务暂不可用，请稍后再试')
  const rows = await findInvocations(id)
  assert.deepEqual(
    rows.map(({ attemptNumber, status, errorCode }) => ({ attemptNumber, status, errorCode })),
    [{ attemptNumber: 1, status: 'failed', errorCode: 'AI_AUTH_FAILED' }],
  )
})

test('记账失败仅记录脱敏告警，食谱仍然落库', async (t) => {
  const secretText = '需脱敏的用户原文'
  const { id } = await submit(secretText)
  const log = t.mock.method(console, 'log', () => {})
  const warn = t.mock.method(console, 'warn', () => {})
  const billingFailingWorker = createRecipeJobWorker(
    {
      ...createWorkerJobRepository(db),
      async recordInvocation() {
        throw new Error(fakeKey + ' ' + secretText)
      },
    },
    async (input) => ({ ...(await generate(input)), invocation }),
  )

  await billingFailingWorker.processJob(id)
  assert.equal((await readJob(id)).status, 'succeeded')
  assert.equal((await findRecipes(id)).length, 1)
  assert.deepEqual(await findInvocations(id), [])

  assert.equal(warn.mock.callCount(), 1)
  const calls = [...log.mock.calls, ...warn.mock.calls]
  for (const {
    arguments: [line],
  } of calls) {
    assert.ok(!String(line).includes(fakeKey))
    assert.ok(!String(line).includes(secretText))
  }
  const warning = JSON.parse(String(warn.mock.calls[0].arguments[0]))
  assert.equal(warning.event, 'job_invocation_write_failed')
  assert.equal(warning.model, invocation.model)
  assert.equal(warning.totalTokens, invocation.totalTokens)
  assert.ok(warning.durationMs >= 0)
})

test('食谱写库失败后保留独立写入的调用记录', async () => {
  const { id } = await submit()
  const storageFailingWorker = createRecipeJobWorker(
    {
      ...createWorkerJobRepository(db),
      async completeJob() {
        throw new Error('模拟食谱事务失败')
      },
    },
    generate,
  )

  await assert.rejects(storageFailingWorker.processJob(id), { message: 'WORKER_DB_ERROR' })
  assert.equal((await readJob(id)).status, 'processing')
  assert.equal((await findRecipes(id)).length, 0)
  const [row] = await findInvocations(id)
  assert.equal(row.status, 'succeeded')
})
