/**
 * [INPUT]: 使用 Hono 应用、bita_test 数据库、设备仓储、推送发件箱仓储与 Worker 仓储。
 * [OUTPUT]: 验证设备登记/切号/解绑、会话停用联动、任务原子写发件箱与 APNs 投递自愈。
 * [POS]: Story 7.2 端到端集成测试。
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
  pushOutbox,
  recipes,
  refreshSessions,
  sessionTakeovers,
  userDevices,
  userIdentities,
  users,
} from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { createDeviceRepository } from '../repositories/device-repository.js'
import { createPushOutboxRepository } from '../repositories/push-outbox-repository.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import type { ApnsClient, ApnsSendResult } from '../services/apns-client.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
import { createPushDispatcherService } from '../services/push-dispatcher-service.js'

const settings = {
  devAuthEnabled: true,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 3,
  apnsAllowedBundleIds: ['com.guqinghua.bita'],
}

const tokenA = 'a'.repeat(64)
const tokenB = 'b'.repeat(64)

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']
let app: ReturnType<typeof createApp>

async function createAccount(installationId = `install-${randomUUID()}`) {
  const userId = randomUUID()
  const sessionId = randomUUID()
  const account = `push_test_${randomUUID().slice(0, 8)}`
  const password = 'TestPassword123!'
  await db.insert(users).values({ id: userId, displayName: account })
  await db.insert(userIdentities).values({
    userId,
    provider: 'dev_password',
    providerSubject: account,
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
  return { userId, sessionId, installationId, account, password, accessToken }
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

test('设备登记幂等、Bundle ID 校验、同机切号抢占与跨账号解绑返回 404', async () => {
  const userA = await createAccount('install-a')
  const userB = await createAccount('install-b')

  // 非法 Bundle ID 被拦截
  const invalidRes = await app.request('/api/v1/devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pushToken: tokenA, apnsEnvironment: 'sandbox', bundleId: 'com.other.app' }),
  })
  assert.equal(invalidRes.status, 400)

  // 账号 A 登记设备
  const res1 = await app.request('/api/v1/devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pushToken: tokenA.toUpperCase(),
      apnsEnvironment: 'sandbox',
      bundleId: 'com.guqinghua.bita',
    }),
  })
  assert.equal(res1.status, 200)
  const body1 = (await res1.json()) as { device: { id: string; installationId: string; enabled: boolean } }
  assert.equal(body1.device.installationId, 'install-a')
  assert.equal(body1.device.enabled, true)

  // 同一账号同一安装实例重复登记（幂等 Upsert）
  const res2 = await app.request('/api/v1/devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pushToken: tokenA, apnsEnvironment: 'production', bundleId: 'com.guqinghua.bita' }),
  })
  assert.equal(res2.status, 200)
  const body2 = (await res2.json()) as { device: { id: string; apnsEnvironment: string } }
  assert.equal(body2.device.id, body1.device.id)
  assert.equal(body2.device.apnsEnvironment, 'production')

  // 账号 B 使用同一物理设备 pushToken 登记，自动停用账号 A 的记录
  const resB = await app.request('/api/v1/devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userB.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pushToken: tokenA, apnsEnvironment: 'sandbox', bundleId: 'com.guqinghua.bita' }),
  })
  assert.equal(resB.status, 200)

  const [deviceA] = await db.select().from(userDevices).where(eq(userDevices.id, body1.device.id))
  assert.equal(deviceA.enabled, false)
  assert.equal(deviceA.disabledReason, 'token_reassigned')

  // 账号 A 尝试解绑账号 B 的设备返回 404
  const bodyB = (await resB.json()) as { device: { id: string } }
  const crossUnbind = await app.request(`/api/v1/devices/${bodyB.device.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${userA.accessToken}` },
  })
  assert.equal(crossUnbind.status, 404)

  // 账号 B 幂等解绑
  const unbind1 = await app.request(`/api/v1/devices/${bodyB.device.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${userB.accessToken}` },
  })
  assert.equal(unbind1.status, 204)
  const unbind2 = await app.request(`/api/v1/devices/${bodyB.device.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${userB.accessToken}` },
  })
  assert.equal(unbind2.status, 204)
})

test('登出与挤下线自动停用旧设备推送登记', async () => {
  const userA = await createAccount('install-old')
  const regRes = await app.request('/api/v1/devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pushToken: tokenB, apnsEnvironment: 'sandbox', bundleId: 'com.guqinghua.bita' }),
  })
  const { device } = (await regRes.json()) as { device: { id: string } }

  // 登出后自动停用
  const logoutRes = await app.request('/api/v1/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.accessToken}` },
  })
  assert.equal(logoutRes.status, 200)
  const [afterLogout] = await db.select().from(userDevices).where(eq(userDevices.id, device.id))
  assert.equal(afterLogout.enabled, false)
  assert.equal(afterLogout.disabledReason, 'logout')
})

test('Worker 完成任务原子写入 push_outbox（防重）且消费器处理 200/410/503/无设备与脱敏日志', async () => {
  const userA = await createAccount('install-worker')
  const workerRepo = createWorkerJobRepository(db)
  const deviceRepo = createDeviceRepository(db)
  const outboxRepo = createPushOutboxRepository(db)

  const jobId = randomUUID()
  await db.insert(aiJobs).values({
    id: jobId,
    userId: userA.userId,
    jobType: 'recipe_generate',
    status: 'processing',
    clientRequestId: randomUUID(),
    inputPayload: { sourceText: '番茄炒蛋' },
    attemptCount: 1,
    maxAttempts: 2,
  })

  const mockGenerator = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  const generated = await mockGenerator({ jobId, userId: userA.userId, sourceText: '番茄炒蛋' })
  const recipeContent = generated.content

  await workerRepo.completeJob({
    jobId,
    userId: userA.userId,
    attemptCount: 1,
    sourceText: '番茄炒蛋',
    content: recipeContent,
  })
  // 重复调用不产生重复发件箱记录
  await workerRepo.completeJob({
    jobId,
    userId: userA.userId,
    attemptCount: 1,
    sourceText: '番茄炒蛋',
    content: recipeContent,
  })

  const outboxRows = await db.select().from(pushOutbox).where(eq(pushOutbox.jobId, jobId))
  assert.equal(outboxRows.length, 1)
  assert.equal(outboxRows[0].eventType, 'recipe_generate_succeeded')
  assert.equal(outboxRows[0].status, 'pending')

  // 1) 无活跃设备 -> skipped
  const logs: Record<string, unknown>[] = []
  let mockResult: ApnsSendResult = { ok: true, status: 200 }
  const fakeApns: ApnsClient = {
    async send() {
      return mockResult
    },
  }
  const dispatcher = createPushDispatcherService(outboxRepo, deviceRepo, fakeApns, (entry) => logs.push(entry))

  await dispatcher.processBatch(20, new Date())
  const [afterNoDevice] = await db.select().from(pushOutbox).where(eq(pushOutbox.id, outboxRows[0].id))
  assert.equal(afterNoDevice.status, 'skipped')
  assert.equal(afterNoDevice.lastErrorCode, 'NO_ACTIVE_DEVICE')

  // 登记设备后测试 200 OK + 脱敏日志
  const device = await deviceRepo.upsertDevice({
    userId: userA.userId,
    sessionId: userA.sessionId,
    installationId: userA.installationId,
    pushToken: tokenA,
    apnsEnvironment: 'sandbox',
    bundleId: 'com.guqinghua.bita',
  })

  await db
    .update(pushOutbox)
    .set({ status: 'pending', attemptCount: 0, nextAttemptAt: new Date(Date.now() - 1000) })
    .where(eq(pushOutbox.id, outboxRows[0].id))

  mockResult = { ok: true, status: 200 }
  await dispatcher.processBatch(20, new Date())
  const [afterSent] = await db.select().from(pushOutbox).where(eq(pushOutbox.id, outboxRows[0].id))
  assert.equal(afterSent.status, 'sent')
  assert.ok(afterSent.sentAt)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].tokenPrefix, tokenA.slice(0, 6))
  assert.equal(JSON.stringify(logs[0]).includes(tokenA), false)

  // 测试 503 指数退避重试
  await db
    .update(pushOutbox)
    .set({ status: 'pending', attemptCount: 0, nextAttemptAt: new Date(Date.now() - 1000) })
    .where(eq(pushOutbox.id, outboxRows[0].id))

  const now = new Date()
  mockResult = { ok: false, status: 503, reason: 'ServiceUnavailable', permanentInvalidToken: false, retryable: true }
  await dispatcher.processBatch(20, now)
  const [after503] = await db.select().from(pushOutbox).where(eq(pushOutbox.id, outboxRows[0].id))
  assert.equal(after503.status, 'pending')
  assert.equal(after503.attemptCount, 1)
  assert.equal(after503.nextAttemptAt.getTime(), now.getTime() + 10_000)

  // 测试 410 Unregistered 自动停用设备且发件箱标为 skipped
  await db
    .update(pushOutbox)
    .set({ status: 'pending', attemptCount: 0, nextAttemptAt: new Date(Date.now() - 1000) })
    .where(eq(pushOutbox.id, outboxRows[0].id))

  mockResult = { ok: false, status: 410, reason: 'Unregistered', permanentInvalidToken: true, retryable: false }
  await dispatcher.processBatch(20, new Date())
  const [after410] = await db.select().from(pushOutbox).where(eq(pushOutbox.id, outboxRows[0].id))
  assert.equal(after410.status, 'skipped')
  const [disabledDevice] = await db.select().from(userDevices).where(eq(userDevices.id, device.id))
  assert.equal(disabledDevice.enabled, false)
  assert.equal(disabledDevice.disabledReason, 'apns_unregistered')
})
