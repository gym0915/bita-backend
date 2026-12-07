/**
 * [INPUT]: 使用 bita_test、真实队列、Hono API 和 Worker 服务。
 * [OUTPUT]: 验证食谱 v1 结果、幂等落库、失败重试、脱敏日志和恢复消费。
 * [POS]: 从任务提交到结果读取覆盖 Worker 集成流程。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueRecipeGenerateJob, QUEUE_NAMES, startQueue } from '../db/queue.js'
import { aiJobs, recipes, refreshSessions, users } from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { jobDetailResponseSchema } from '../schemas/jobs.js'
import { RECIPE_SCHEMA_VERSION, recipeContentSchema } from '../schemas/recipe.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { createMockRecipeGenerator } from './mock-recipe-generator.js'
import { createRecipeJobWorker } from './recipe-job-worker.js'

const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
}
const basePath = '/api/v1/jobs'
const queueName = QUEUE_NAMES.RECIPE_GENERATE
const sourceText = '番茄鸡蛋羹'
const failureCode = 'RECIPE_GENERATION_FAILED'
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
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
    .catch(() => { throw new Error('无法连接 bita_test，请检查测试数据库配置') })
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })

  const queue = createQueue(databaseUrl)
  boss = queue
  await startQueue(queue)
  worker = createRecipeJobWorker(createWorkerJobRepository(db), generate)
  app = createApp({ db, settings, enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload) })

  const [account] = await db.insert(users).values({ displayName: 'Worker 测试账号' }).returning({ id: users.id })
  userId = account.id
  const [{ id }] = await db.insert(refreshSessions).values({
    userId,
    installationId: randomUUID(),
    refreshTokenHash: randomUUID(),
    expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
  }).returning({ id: refreshSessions.id })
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

async function submit(text = sourceText, retryOfJobId?: string) {
  const response = await app.request(`${basePath}/recipe-generate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceText: text, retryOfJobId, clientRequestId: randomUUID() }),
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
      WORKER_CONCURRENCY: '3',
      MOCK_JOB_DELAY_MS: '0',
      MOCK_FAIL_ENABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const closed = once(child, 'close')
  try {
    const deadline = performance.now() + 45_000
    while (performance.now() < deadline && child.exitCode === null) {
      if (await queueState(failure.id) === 'failed') break
      await setTimeout(100)
    }
    assert.equal(await queueState(id), 'completed')
    assert.equal((await readJob(id)).status, 'succeeded')
    assert.equal((await findRecipes(id)).length, 1)
    assert.equal(await queueState(failure.id), 'failed')
    const failedJob = await readJob(failure.id)
    assert.equal(failedJob.status, 'failed')
    assert.equal(failedJob.attemptCount, 3)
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
  const entries = stdout.trim().split('\n').map((line) => JSON.parse(line))
  const events = entries.map(({ event }) => event)
  assert.equal(events[0], 'worker_started')
  assert.equal(events.at(-1), 'worker_stopped')
  assert.deepEqual(entries.filter(({ jobId }) => jobId === failure.id).map(({ event }) => event), [
    'job_processing', 'job_retry', 'job_processing', 'job_retry', 'job_processing', 'job_failed',
  ])
})

test('消费后 API 返回完整食谱 v1，重放终态和缺失任务直接跳过', async () => {
  const { id } = await submit()
  await worker.processJob(id)
  await worker.processJob(id)
  await worker.processJob(randomUUID())

  const { job, recipe } = await detail(id)
  assert.equal(job.status, 'succeeded')
  assert.equal(job.attemptCount, 1)
  assert.ok(job.startedAt && job.completedAt)
  assert.ok(recipe)
  assert.equal(job.resultRecipeId, recipe.id)
  assert.equal(recipe.schemaVersion, RECIPE_SCHEMA_VERSION)
  assert.deepEqual(recipeContentSchema.parse(recipe.content), recipe.content)
  assert.equal(recipe.title, `${sourceText}（#${id.slice(0, 4)}）`)
  const stored = await findRecipes(id)
  assert.equal(stored.length, 1)
  assert.equal(stored[0].sourceText, sourceText)
})

test('重投 processing 任务时复用来源任务的已有食谱', async () => {
  const { id } = await submit()
  const repository = createWorkerJobRepository(db)
  const claim = await repository.claimJob(id)
  assert.equal(claim.kind, 'claimed')
  const content = await generate({ jobId: id, userId: userId!, sourceText })
  const [existing] = await db.insert(recipes).values({
    userId: userId!, sourceJobId: id, title: content.name, sourceText, contentJson: content,
  }).returning({ id: recipes.id })

  await worker.processJob(id)
  const job = await readJob(id)
  assert.equal(job.attemptCount, 2)
  assert.equal(job.status, 'succeeded')
  assert.equal(job.resultRecipeId, existing.id)
  assert.deepEqual((await findRecipes(id)).map(({ id }) => id), [existing.id])
})

test('前两次失败保持 processing，第三次失败收口并允许提交新任务', async (t) => {
  const secretText = '原文机密 [MOCK_FAIL]'
  const { id } = await submit(secretText)
  const log = t.mock.method(console, 'log', () => {})
  for (const attempt of [1, 2, 3]) {
    await assert.rejects(worker.processJob(id), { message: failureCode })
    const job = await readJob(id)
    assert.equal(job.attemptCount, attempt)
    assert.equal(job.status, attempt < 3 ? 'processing' : 'failed')
    assert.equal(job.errorCode, attempt < 3 ? null : failureCode)
    assert.equal(job.errorMessage, attempt < 3 ? null : '食谱整理失败，请稍后重试')
    assert.equal(Boolean(job.completedAt), attempt === 3)
  }
  await worker.processJob(id)
  assert.equal((await readJob(id)).attemptCount, 3)
  assert.equal((await findRecipes(id)).length, 0)

  const allowedKeys = new Set(['event', 'jobId', 'status', 'attemptCount', 'maxAttempts', 'durationMs', 'errorCode'])
  assert.deepEqual(log.mock.calls.map(({ arguments: [line] }) => {
    assert.ok(!String(line).includes(secretText))
    const entry = JSON.parse(String(line))
    assert.ok(Object.keys(entry).every((key) => allowedKeys.has(key)))
    return entry.event
  }), ['job_processing', 'job_retry', 'job_processing', 'job_retry', 'job_processing', 'job_failed', 'job_already_terminal'])
  log.mock.restore()

  const retry = await submit(sourceText, id)
  assert.equal(retry.retryOfJobId, id)
  await worker.processJob(retry.id)
  assert.equal((await readJob(retry.id)).status, 'succeeded')
})

test('非法生成结果和缺少原文均进入失败分支', async () => {
  const invalidContentJob = await submit()
  const workerWithInvalidContent = createRecipeJobWorker(createWorkerJobRepository(db), async (input) => ({
    ...await generate(input),
    ingredients: [],
  }))
  await assert.rejects(workerWithInvalidContent.processJob(invalidContentJob.id), { message: failureCode })
  assert.equal((await readJob(invalidContentJob.id)).status, 'processing')
  assert.equal((await findRecipes(invalidContentJob.id)).length, 0)

  const invalidInputJob = await submit()
  await db.update(aiJobs).set({ inputPayload: { sourceText: 123 }, maxAttempts: 1 })
    .where(eq(aiJobs.id, invalidInputJob.id))
  await assert.rejects(worker.processJob(invalidInputJob.id), { message: failureCode })
  assert.equal((await readJob(invalidInputJob.id)).status, 'failed')
  assert.equal((await findRecipes(invalidInputJob.id)).length, 0)
})
