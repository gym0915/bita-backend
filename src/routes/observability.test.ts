/**
 * [INPUT]: 使用 Hono 应用、bita_test 数据库、Worker 仓储、推送发件箱与同步接口。
 * [OUTPUT]: 验证 X-Request-Id 全链路透传、/health/live & /health/ready、/metrics 鉴权与指标输出及日志脱敏。
 * [POS]: Story 7.5 可观测性与全链路追踪端到端集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { getDatabaseUrl } from '../config.js'
import { createDatabase } from '../db/client.js'
import {
  aiJobs,
  promptInvocations,
  pushOutbox,
  recipes,
  refreshSessions,
  sessionTakeovers,
  syncMutations,
  userDevices,
  userIdentities,
  users,
} from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { createDeviceRepository } from '../repositories/device-repository.js'
import { createPushOutboxRepository } from '../repositories/push-outbox-repository.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
import { createPushDispatcherService } from '../services/push-dispatcher-service.js'
import { createRecipeJobWorker } from '../services/recipe-job-worker.js'

const settings = {
  devAuthEnabled: true,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 3,
  appVersion: 'sha-test750',
  metricsAuthToken: 'internal-metrics-secret',
}

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']
let app: ReturnType<typeof createApp>

async function createAccount() {
  const userId = randomUUID()
  const sessionId = randomUUID()
  const installationId = `install-${randomUUID()}`
  await db.insert(users).values({ id: userId, displayName: '观测测试用户' })
  await db.insert(userIdentities).values({
    userId,
    provider: 'dev_password',
    providerSubject: `obs_${randomUUID().slice(0, 8)}`,
    passwordHash: 'unused-hash',
  })
  await db.insert(refreshSessions).values({
    id: sessionId,
    userId,
    installationId,
    refreshTokenHash: `hash-${randomUUID()}`,
    expiresAt: new Date(Date.now() + 3600_000),
  })
  const tokens = createAccessTokens(settings.jwtSecret, settings.accessTokenTtl)
  const accessToken = await tokens.sign(userId, sessionId)
  return { userId, sessionId, installationId, accessToken }
}

before(async () => {
  const baseUrl = new URL(getDatabaseUrl())
  baseUrl.pathname = '/bita_test'
  database = createDatabase(baseUrl.toString())
  db = database.db
  await migrate(db, { migrationsFolder: 'drizzle' })
  app = createApp({
    db,
    settings,
    enqueueRecipeJob: async () => {},
  })
})

beforeEach(async () => {
  await db.delete(pushOutbox)
  await db.delete(userDevices)
  await db.delete(promptInvocations)
  await db.delete(syncMutations)
  await db.delete(recipes)
  await db.delete(aiJobs)
  await db.delete(sessionTakeovers)
  await db.delete(refreshSessions)
  await db.delete(userIdentities)
  await db.delete(users)
})

after(async () => {
  await database.pool.end()
})

test('X-Request-Id 全链路贯穿 HTTP → ai_jobs.trace_id → Worker → push_outbox → APNs 投递日志', async (t) => {
  const user = await createAccount()
  const deviceRepo = createDeviceRepository(db)
  await deviceRepo.upsertDevice({
    userId: user.userId,
    sessionId: user.sessionId,
    installationId: user.installationId,
    pushToken: 'a'.repeat(64),
    apnsEnvironment: 'sandbox',
    bundleId: 'com.guqinghua.bita',
  })

  const logs: string[] = []
  t.mock.method(console, 'log', (line: string) => logs.push(line))

  const traceId = 'test-trace-001'
  const submitRes = await app.request('/api/v1/jobs/recipe-generate', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${user.accessToken}`,
      'Content-Type': 'application/json',
      'X-Request-Id': traceId,
    },
    body: JSON.stringify({
      sourceText: '西红柿炒鸡蛋，先炒蛋再下番茄',
      clientRequestId: randomUUID(),
    }),
  })
  assert.equal(submitRes.status, 202)
  assert.equal(submitRes.headers.get('X-Request-Id'), traceId)
  const { job } = (await submitRes.json()) as { job: { id: string } }

  const [storedJob] = await db.select().from(aiJobs).where(eq(aiJobs.id, job.id))
  assert.equal(storedJob.traceId, traceId)

  const worker = createRecipeJobWorker(
    createWorkerJobRepository(db),
    createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false }),
  )
  await worker.processJob(job.id)

  const dispatcher = createPushDispatcherService(createPushOutboxRepository(db), deviceRepo, {
    async send() {
      return { ok: true, status: 200 }
    },
  })
  await dispatcher.processBatch()

  const tracedEvents = logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.requestId === traceId)
    .map((entry) => entry.event)

  assert.deepEqual(tracedEvents, [
    'http_request',
    'job_processing',
    'push_outbox_enqueued',
    'job_succeeded',
    'push_delivery_attempt',
  ])

  const allLogText = logs.join('\n')
  assert.equal(allLogText.includes(user.accessToken), false)
  assert.equal(allLogText.includes('a'.repeat(64)), false)
  assert.equal(allLogText.includes('西红柿炒鸡蛋'), false)

  // 非法 X-Request-Id 防止日志注入，回退生成随机 UUID
  const injectedRes = await app.request('/api/v1/jobs', {
    headers: {
      Authorization: `Bearer ${user.accessToken}`,
      'X-Request-Id': 'bad id!@#',
    },
  })
  assert.equal(injectedRes.status, 200)
  const generatedId = injectedRes.headers.get('X-Request-Id') ?? ''
  assert.match(generatedId, /^[0-9a-f-]{36}$/)
})

test('健康检查与 /metrics 端点校验版本、DB 就绪超时、内网鉴权及 Prometheus 指标输出', async () => {
  const user = await createAccount()
  const now = new Date()
  const createdAt = new Date(now.getTime() - 2500)
  const startedAt = new Date(now.getTime() - 2000)
  const completedAt = new Date(now.getTime() - 500)
  const [sampleJob] = await db
    .insert(aiJobs)
    .values({
      userId: user.userId,
      jobType: 'recipe_generate',
      status: 'succeeded',
      clientRequestId: randomUUID(),
      traceId: 'metrics-trace-001',
      inputPayload: { sourceText: '测试菜谱' },
      startedAt,
      completedAt,
      createdAt,
    })
    .returning()
  await db.insert(pushOutbox).values({
    userId: user.userId,
    jobId: sampleJob.id,
    eventType: 'recipe_generate_succeeded',
    targetEntityType: 'recipe',
    targetEntityId: randomUUID(),
    payloadJson: {
      title: '食不食',
      body: '测试已整理好',
      route: { entityType: 'recipe', entityId: randomUUID(), jobId: sampleJob.id },
    },
    status: 'sent',
    attemptCount: 1,
    sentAt: completedAt,
  })

  const liveRes = await app.request('/health/live')
  assert.equal(liveRes.status, 200)
  assert.deepEqual(await liveRes.json(), { status: 'ok', service: 'api', version: 'sha-test750' })

  const readyRes = await app.request('/health/ready')
  assert.equal(readyRes.status, 200)
  assert.deepEqual(await readyRes.json(), { status: 'ok', checks: { database: 'ok' } })

  // 模拟数据库不可用时 /health/ready 返回 503
  const brokenApp = createApp({
    db: {
      execute: async () => {
        throw new Error('db unavailable')
      },
    } as unknown as ReturnType<typeof createDatabase>['db'],
    settings,
    enqueueRecipeJob: async () => {},
  })
  const unreadyRes = await brokenApp.request('/health/ready')
  assert.equal(unreadyRes.status, 503)
  assert.deepEqual(await unreadyRes.json(), { status: 'unavailable', checks: { database: 'error' } })

  // /metrics 未带令牌或错误令牌时拒绝访问
  const unauthMetrics = await app.request('/metrics')
  assert.equal(unauthMetrics.status, 401)
  const badTokenMetrics = await app.request('/metrics', {
    headers: { Authorization: 'Bearer wrong-token' },
  })
  assert.equal(badTokenMetrics.status, 401)

  const metricsRes = await app.request('/metrics', {
    headers: { Authorization: `Bearer ${settings.metricsAuthToken}` },
  })
  assert.equal(metricsRes.status, 200)
  const metricsText = await metricsRes.text()
  for (const metricName of [
    'bita_http_requests_total',
    'bita_http_requests_5m_total',
    'bita_http_request_duration_ms_bucket',
    'bita_job_queue_wait_ms_bucket',
    'bita_worker_jobs_total',
    'bita_worker_jobs_15m_total',
    'bita_worker_job_duration_ms_bucket',
    'bita_jobs_queued_max_wait_ms',
    'bita_sync_push_mutations_total',
    'bita_sync_push_mutations_1h_total',
    'bita_push_deliveries_total',
  ]) {
    assert.ok(metricsText.includes(metricName), `缺少指标 ${metricName}`)
  }
})

test('createApp 默认启用请求体上限（413）与未认证接口限流（429）', async () => {
  const guardedApp = createApp({
    db,
    settings: {
      ...settings,
      rateLimits: { auth: { windowMs: 60_000, max: 2 } },
    },
    enqueueRecipeJob: async () => {},
  })

  // 未认证大请求体在反序列化前被 413 拦截
  const oversize = await guardedApp.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Real-IP': '198.51.100.77' },
    body: JSON.stringify({ identityToken: 'a'.repeat(70 * 1024), rawNonce: 'n', installationId: 'i' }),
  })
  assert.equal(oversize.status, 413)
  assert.equal(((await oversize.json()) as { code: string }).code, 'PAYLOAD_TOO_LARGE')

  // 超过单 IP 限额后返回 429 与 Retry-After
  const req = () =>
    guardedApp.request('/api/v1/auth/apple', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '198.51.100.88' },
      body: JSON.stringify({ identityToken: 't', rawNonce: 'n', installationId: 'i' }),
    })
  assert.notEqual((await req()).status, 429)
  assert.notEqual((await req()).status, 429)
  const limited = await req()
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1)
  assert.equal(((await limited.json()) as { code: string }).code, 'RATE_LIMITED')
})
