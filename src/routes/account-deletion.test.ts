/**
 * [INPUT]: 使用 Hono 应用、bita_test 数据库、模拟对象存储与账号注销 Worker 批处理入口。
 * [OUTPUT]: 验证 DELETE /api/v1/me、GET /api/v1/account-deletions/:id、Re-auth 与撤销阻断、并发防重、隔离清理及同 Apple ID 重注册。
 * [POS]: Story 8.2 账号注销路由与端到端编排集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { getDevUserConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  aiJobs,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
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
import { createOpaqueToken, hashPassword } from '../lib/crypto.js'
import { buildMediaObjectKey, type ObjectStorage } from '../lib/object-storage.js'
import { runAccountDeletionBatch } from '../services/account-deletion-worker.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'

const BUNDLE_ID = 'com.guqinghua.bita'

type AppleAuthMode = 'disabled' | 'mock' | 'apple'

const baseSettings = {
  devAuthEnabled: true,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 3,
  apnsAllowedBundleIds: [BUNDLE_ID],
  appleAuthMode: 'mock' as AppleAuthMode,
  appleAllowedAudiences: [BUNDLE_ID],
  appleJwksUrl: 'https://appleid.apple.com/auth/keys',
}

type LoginSuccessPayload = {
  user: {
    userId: string
    account: string | null
    provider: 'apple' | 'dev_password'
    displayName: string
    email: string | null
  }
  sessionId: string
  accessToken: string
  refreshToken: string
  expiresIn: number
}

type DeletionRequestPayload = {
  deletion: {
    id: string
    status: 'cleaning_data' | 'completed' | 'failed'
    appleRevokeStatus: 'not_applicable' | 'succeeded' | 'skipped_mock'
    requestedAt: string
  }
  statusToken: string
  statusTokenExpiresIn: number
}

type DeletionStatusPayload = {
  deletion: {
    id: string
    status: 'cleaning_data' | 'completed' | 'failed'
    appleRevokeStatus: 'not_applicable' | 'succeeded' | 'skipped_mock'
    requestedAt: string
    completedAt: string | null
  }
}

type ErrorPayload = {
  code: string
  message: string
}

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']

const trackedSubjects = new Set<string>()
const trackedUserIds = new Set<string>()

function trackSubject(subject: string) {
  trackedSubjects.add(subject)
  return subject
}

function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function createRawNonce() {
  return randomBytes(24).toString('hex')
}

function createMockAppleToken(sub: string, rawNonce: string, email?: string) {
  const nonceHash = sha256Hex(rawNonce)
  return email ? `mock-apple:${sub}:${nonceHash}:${email}` : `mock-apple:${sub}:${nonceHash}`
}

function buildApp(overrides: Partial<typeof baseSettings> = {}) {
  return createApp({
    db,
    settings: {
      ...baseSettings,
      ...overrides,
    },
    enqueueRecipeJob: async () => {},
  })
}

function postJson(
  app: ReturnType<typeof createApp>,
  path: string,
  body: Record<string, unknown>,
  accessToken?: string,
) {
  return app.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

function deleteMe(app: ReturnType<typeof createApp>, accessToken: string, body?: Record<string, unknown>) {
  return app.request('/api/v1/me', {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

async function loginAppleAccount(
  app: ReturnType<typeof createApp>,
  options: { sub?: string; email?: string; displayName?: string; installationId?: string } = {},
) {
  const sub = trackSubject(options.sub ?? `apple-del-${randomUUID()}`)
  const installationId = options.installationId ?? randomUUID()
  const rawNonce = createRawNonce()
  const res = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(sub, rawNonce, options.email),
    rawNonce,
    installationId,
    ...(options.displayName ? { displayName: options.displayName } : {}),
  })
  assert.equal(res.status, 200)
  const payload = (await res.json()) as LoginSuccessPayload
  trackedUserIds.add(payload.user.userId)
  return { ...payload, sub, installationId }
}

async function createAndLoginDevAccount(app: ReturnType<typeof createApp>, displayName = '开发注销测试账号') {
  const userId = randomUUID()
  const account = trackSubject(`dev_del_${randomUUID().slice(0, 8)}`)
  const password = 'DevPassword123!'
  trackedUserIds.add(userId)
  await db.insert(users).values({ id: userId, displayName })
  await db.insert(userIdentities).values({
    userId,
    provider: 'dev_password',
    providerSubject: account,
    passwordHash: await hashPassword(password),
  })
  const installationId = randomUUID()
  const res = await postJson(app, '/api/v1/auth/dev-login', { account, password, installationId })
  assert.equal(res.status, 200)
  const payload = (await res.json()) as LoginSuccessPayload
  return { ...payload, account, password, installationId }
}

function createFakeStorage() {
  const deletedKeys: string[] = []
  const storage: Pick<ObjectStorage, 'deleteObject'> = {
    async deleteObject(objectKey) {
      deletedKeys.push(objectKey)
    },
  }
  return { storage, deletedKeys }
}

async function seedFullUserData(userId: string, sessionId: string, installationId: string, prefix: string) {
  const mockGenerator = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  const generated = await mockGenerator({ jobId: randomUUID(), userId, sourceText: `${prefix}番茄炒蛋` })

  const parentJobId = randomUUID()
  const childJobId = randomUUID()
  const recipeId = randomUUID()
  const mealId = randomUUID()
  const assetId = randomUUID()
  const objectKey = buildMediaObjectKey(userId, assetId, 'image/jpeg')

  await db.insert(aiJobs).values([
    {
      id: parentJobId,
      userId,
      jobType: 'recipe_generate',
      status: 'queued',
      clientRequestId: randomUUID(),
      inputPayload: { sourceText: `${prefix}父任务` },
    },
    {
      id: childJobId,
      userId,
      jobType: 'recipe_generate',
      status: 'processing',
      clientRequestId: randomUUID(),
      parentJobId,
      parentCandidateId: 'candidate-1',
      retryOfJobId: parentJobId,
      inputPayload: { sourceText: `${prefix}子任务` },
    },
  ])

  await db.insert(promptInvocations).values({
    jobId: parentJobId,
    userId,
    jobType: 'recipe_generate',
    attemptNumber: 1,
    provider: 'mock',
    model: 'mock-model',
    promptVersion: 'v1',
    status: 'succeeded',
    latencyMs: 120,
  })

  await db.insert(recipes).values({
    id: recipeId,
    userId,
    sourceJobId: parentJobId,
    title: `${prefix}番茄炒蛋`,
    contentJson: generated.content,
    syncSeq: 1,
  })

  await db.insert(meals).values({
    id: mealId,
    userId,
    mealDate: new Date(),
    mealLocalDate: '2026-12-21',
    mealTimezone: 'Asia/Shanghai',
    sourceKind: 'image',
    title: `${prefix}午餐`,
    syncSeq: 2,
  })

  await db.insert(mediaAssets).values({
    id: assetId,
    userId,
    objectKey,
    sha256: sha256Hex(`${prefix}-${assetId}`),
    mimeType: 'image/jpeg',
    byteSize: 2048,
    width: 640,
    height: 480,
    purpose: 'display',
    status: 'ready',
  })

  await db.insert(mediaReferences).values({
    userId,
    mediaAssetId: assetId,
    entityType: 'meal',
    entityId: mealId,
    role: 'display',
  })

  await db.insert(userDevices).values({
    userId,
    sessionId,
    installationId,
    platform: 'ios',
    apnsEnvironment: 'sandbox',
    bundleId: BUNDLE_ID,
    pushToken: randomBytes(32).toString('hex'),
    enabled: true,
  })

  await db.insert(pushOutbox).values({
    userId,
    jobId: parentJobId,
    eventType: 'recipe_generate_succeeded',
    targetEntityType: 'recipe',
    targetEntityId: recipeId,
    payloadJson: {
      title: '食谱整理完成',
      body: '点击查看',
      route: { entityType: 'recipe', entityId: recipeId, jobId: parentJobId },
    },
    status: 'pending',
  })

  await db.insert(sessionTakeovers).values({
    userId,
    installationId: randomUUID(),
    targetSessionId: sessionId,
    expectedSessionVersion: 2,
    tokenHash: sha256Hex(createOpaqueToken()),
    expiresAt: new Date(Date.now() + 300_000),
  })

  return { parentJobId, childJobId, recipeId, mealId, assetId, objectKey }
}

before(async () => {
  const baseUrl = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (baseUrl?.pathname !== '/bita_test') throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  database = createDatabase(baseUrl.toString())
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: 'drizzle' })
})

afterEach(async () => {
  if (trackedSubjects.size > 0) {
    const matched = await db
      .select({ userId: userIdentities.userId })
      .from(userIdentities)
      .where(inArray(userIdentities.providerSubject, [...trackedSubjects]))
    for (const row of matched) {
      trackedUserIds.add(row.userId)
    }
  }

  if (trackedUserIds.size > 0) {
    const ids = [...trackedUserIds]
    await db.update(meals).set({ currentSnapshotId: null }).where(inArray(meals.userId, ids))
    await db
      .update(mealNutritionAnalyses)
      .set({ previousSnapshotId: null })
      .where(inArray(mealNutritionAnalyses.userId, ids))
    await db.update(aiJobs).set({ parentJobId: null, retryOfJobId: null }).where(inArray(aiJobs.userId, ids))
    await db.delete(pushOutbox).where(inArray(pushOutbox.userId, ids))
    await db.delete(promptInvocations).where(inArray(promptInvocations.userId, ids))
    await db.delete(mealEdits).where(inArray(mealEdits.userId, ids))
    await db.delete(mealNutritionAnalyses).where(inArray(mealNutritionAnalyses.userId, ids))
    await db.delete(meals).where(inArray(meals.userId, ids))
    await db.delete(recipes).where(inArray(recipes.userId, ids))
    await db.delete(aiJobs).where(inArray(aiJobs.userId, ids))
    await db.delete(syncMutations).where(inArray(syncMutations.userId, ids))
    await db.delete(mediaReferences).where(inArray(mediaReferences.userId, ids))
    await db.delete(mediaAssets).where(inArray(mediaAssets.userId, ids))
    await db.delete(userDevices).where(inArray(userDevices.userId, ids))
    await db.delete(sessionTakeovers).where(inArray(sessionTakeovers.userId, ids))
    await db.delete(refreshSessions).where(inArray(refreshSessions.userId, ids))
    await db.delete(userIdentities).where(inArray(userIdentities.userId, ids))
    await db.delete(accountDeletionJobs).where(inArray(accountDeletionJobs.userId, ids))
    await db.delete(users).where(inArray(users.id, ids))
  }

  trackedSubjects.clear()
  trackedUserIds.clear()
})

after(async () => {
  await database?.pool.end()
})

// ============================================================================
// 1. Apple Re-auth 校验与撤销失败细粒度阻断
// ============================================================================

test('Apple 账号注销校验 Re-auth 完整性、nonce、sub 与撤销失败阻断，失败时会话与数据完好', async () => {
  const app = buildApp({ appleAuthMode: 'mock' })
  const account = await loginAppleAccount(app, { email: 'guard@privaterelay.appleid.com', displayName: '守卫账号' })

  const seeded = await seedFullUserData(account.user.userId, account.sessionId, account.installationId, 'guard-')

  // 缺失 body / 缺失 appleReauth / 字段不完整 -> 400 ACCOUNT_REAUTH_REQUIRED
  for (const body of [undefined, {}, { confirm: true }, { appleReauth: { identityToken: 'x' } }]) {
    const res = await deleteMe(app, account.accessToken, body)
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as ErrorPayload).code, 'ACCOUNT_REAUTH_REQUIRED')
  }

  // identityToken 非法 -> 401 APPLE_TOKEN_INVALID
  const invalidTokenRes = await deleteMe(app, account.accessToken, {
    appleReauth: {
      identityToken: 'not-a-mock-token',
      rawNonce: createRawNonce(),
      authorizationCode: 'auth-code-ok',
    },
  })
  assert.equal(invalidTokenRes.status, 401)
  assert.equal(((await invalidTokenRes.json()) as ErrorPayload).code, 'APPLE_TOKEN_INVALID')

  // rawNonce 不匹配 -> 401 APPLE_NONCE_MISMATCH
  const nonce = createRawNonce()
  const mismatchNonceRes = await deleteMe(app, account.accessToken, {
    appleReauth: {
      identityToken: createMockAppleToken(account.sub, nonce),
      rawNonce: createRawNonce(),
      authorizationCode: 'auth-code-ok',
    },
  })
  assert.equal(mismatchNonceRes.status, 401)
  assert.equal(((await mismatchNonceRes.json()) as ErrorPayload).code, 'APPLE_NONCE_MISMATCH')

  // sub 与当前登录账号不一致 -> 403 ACCOUNT_REAUTH_MISMATCH
  const otherNonce = createRawNonce()
  const mismatchSubRes = await deleteMe(app, account.accessToken, {
    appleReauth: {
      identityToken: createMockAppleToken(`other-sub-${randomUUID()}`, otherNonce),
      rawNonce: otherNonce,
      authorizationCode: 'auth-code-ok',
    },
  })
  assert.equal(mismatchSubRes.status, 403)
  assert.equal(((await mismatchSubRes.json()) as ErrorPayload).code, 'ACCOUNT_REAUTH_MISMATCH')

  // mock-revoke-expired -> 401 APPLE_REAUTH_EXPIRED 且不进入删除事务
  const expiredNonce = createRawNonce()
  const expiredRes = await deleteMe(app, account.accessToken, {
    appleReauth: {
      identityToken: createMockAppleToken(account.sub, expiredNonce),
      rawNonce: expiredNonce,
      authorizationCode: 'mock-revoke-expired',
    },
  })
  assert.equal(expiredRes.status, 401)
  assert.equal(((await expiredRes.json()) as ErrorPayload).code, 'APPLE_REAUTH_EXPIRED')

  // mock-revoke-fail -> 502 APPLE_REVOKE_FAILED 且不进入删除事务
  const failNonce = createRawNonce()
  const failRes = await deleteMe(app, account.accessToken, {
    appleReauth: {
      identityToken: createMockAppleToken(account.sub, failNonce),
      rawNonce: failNonce,
      authorizationCode: 'mock-revoke-fail',
    },
  })
  assert.equal(failRes.status, 502)
  assert.equal(((await failRes.json()) as ErrorPayload).code, 'APPLE_REVOKE_FAILED')

  // disabled 模式 -> 503 APPLE_AUTH_UNAVAILABLE
  const disabledApp = buildApp({ appleAuthMode: 'disabled' })
  const disabledNonce = createRawNonce()
  const disabledRes = await deleteMe(disabledApp, account.accessToken, {
    appleReauth: {
      identityToken: createMockAppleToken(account.sub, disabledNonce),
      rawNonce: disabledNonce,
      authorizationCode: 'auth-code-ok',
    },
  })
  assert.equal(disabledRes.status, 503)
  assert.equal(((await disabledRes.json()) as ErrorPayload).code, 'APPLE_AUTH_UNAVAILABLE')

  // 所有失败拦截后会话、身份与账号均保持完好
  const meRes = await app.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${account.accessToken}` },
  })
  assert.equal(meRes.status, 200)
  const jobs = await db.select().from(accountDeletionJobs).where(eq(accountDeletionJobs.userId, account.user.userId))
  assert.equal(jobs.length, 0)
  const [activeJob] = await db.select().from(aiJobs).where(eq(aiJobs.id, seeded.parentJobId))
  assert.equal(activeJob.status, 'queued')
  const [asset] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, seeded.assetId))
  assert.equal(asset.status, 'ready')
})

// ============================================================================
// 2. 开发账号注销开关红线
// ============================================================================

test('开发账号注销受 devAuthEnabled 开关控制：关闭返回 404，开启需 confirm=true 并返回 202', async () => {
  const authEnv = {
    DATABASE_URL: 'postgresql://localhost/bita_test',
    JWT_SECRET: baseSettings.jwtSecret,
    DEV_AUTH_ENABLED: 'true',
  }
  const devApp = buildApp({ devAuthEnabled: getDevUserConfig({ ...authEnv, NODE_ENV: 'development' }).devAuthEnabled })
  const prodLikeApp = buildApp({
    devAuthEnabled: getDevUserConfig({ ...authEnv, NODE_ENV: 'production' }).devAuthEnabled,
  })
  const devAccount = await createAndLoginDevAccount(devApp)

  // devAuthEnabled=false 时拒绝开发账号注销返回 404 NOT_FOUND
  const forbiddenRes = await deleteMe(prodLikeApp, devAccount.accessToken, { confirm: true })
  assert.equal(forbiddenRes.status, 404)
  assert.equal(((await forbiddenRes.json()) as ErrorPayload).code, 'NOT_FOUND')

  // devAuthEnabled=true 但未传 confirm=true 返回 400 VALIDATION_ERROR
  for (const body of [{}, { confirm: false }]) {
    const invalidRes = await deleteMe(devApp, devAccount.accessToken, body)
    assert.equal(invalidRes.status, 400)
    assert.equal(((await invalidRes.json()) as ErrorPayload).code, 'VALIDATION_ERROR')
  }

  // confirm=true 成功受理返回 202 Accepted
  const okRes = await deleteMe(devApp, devAccount.accessToken, { confirm: true })
  assert.equal(okRes.status, 202)
  const payload = (await okRes.json()) as DeletionRequestPayload
  assert.equal(payload.deletion.status, 'cleaning_data')
  assert.equal(payload.deletion.appleRevokeStatus, 'not_applicable')
  assert.match(payload.statusToken, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(payload.statusTokenExpiresIn, 900)
})

// ============================================================================
// 3. 同步即时隔离、脱敏日志与并发防重
// ============================================================================

test('同步即时隔离所有会话、设备、推送、任务与身份，脱敏审计日志不泄露凭证，并发提交不重复建单', async () => {
  const app = buildApp({ appleAuthMode: 'mock' })
  const email = 'audit-secret@privaterelay.appleid.com'
  const account = await loginAppleAccount(app, { email, displayName: '并发测试账号' })
  const seeded = await seedFullUserData(account.user.userId, account.sessionId, account.installationId, 'sync-')

  const nonceA = createRawNonce()
  const nonceB = createRawNonce()
  const tokenA = createMockAppleToken(account.sub, nonceA, email)
  const tokenB = createMockAppleToken(account.sub, nonceB, email)
  const codeA = 'auth-code-race-a'
  const codeB = 'auth-code-race-b'

  const capturedLogs: string[] = []
  const originalConsoleLog = console.log
  console.log = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(' '))
  }

  let responses: [Response, Response]
  try {
    responses = await Promise.all([
      deleteMe(app, account.accessToken, {
        appleReauth: { identityToken: tokenA, rawNonce: nonceA, authorizationCode: codeA },
      }),
      deleteMe(app, account.accessToken, {
        appleReauth: { identityToken: tokenB, rawNonce: nonceB, authorizationCode: codeB },
      }),
    ])
  } finally {
    console.log = originalConsoleLog
  }

  const statuses = responses.map((res) => res.status).sort((a, b) => a - b)
  assert.deepEqual(statuses, [202, 401])

  const winnerIndex = responses[0].status === 202 ? 0 : 1
  const loserIndex = winnerIndex === 0 ? 1 : 0
  const accepted = (await responses[winnerIndex].json()) as DeletionRequestPayload
  const rejected = (await responses[loserIndex].json()) as ErrorPayload

  assert.equal(accepted.deletion.status, 'cleaning_data')
  assert.equal(accepted.deletion.appleRevokeStatus, 'skipped_mock')
  assert.match(accepted.statusToken, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(accepted.statusTokenExpiresIn, 900)
  assert.equal(rejected.code, 'SESSION_REVOKED')

  // 原 Access Token 与 Refresh Token 立即失效
  const oldMeRes = await app.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${account.accessToken}` },
  })
  assert.equal(oldMeRes.status, 401)
  assert.equal(((await oldMeRes.json()) as ErrorPayload).code, 'SESSION_REVOKED')

  const oldRefreshRes = await postJson(app, '/api/v1/auth/refresh', { refreshToken: account.refreshToken })
  assert.equal(oldRefreshRes.status, 401)
  assert.equal(((await oldRefreshRes.json()) as ErrorPayload).code, 'SESSION_REVOKED')

  // 核验单事务同步隔离状态
  const [userRow] = await db.select().from(users).where(eq(users.id, account.user.userId))
  assert.equal(userRow.status, 'deleting')
  assert.equal(userRow.displayName, '已注销用户')
  assert.ok(userRow.deletedAt)

  const sessionRows = await db.select().from(refreshSessions).where(eq(refreshSessions.userId, account.user.userId))
  assert.equal(sessionRows.length, 1)
  assert.ok(sessionRows[0].revokedAt)
  assert.equal(sessionRows[0].revokedReason, 'account_deleted')

  const takeoverRows = await db.select().from(sessionTakeovers).where(eq(sessionTakeovers.userId, account.user.userId))
  assert.equal(takeoverRows.length, 0)

  const deviceRows = await db.select().from(userDevices).where(eq(userDevices.userId, account.user.userId))
  assert.equal(deviceRows.length, 1)
  assert.equal(deviceRows[0].enabled, false)
  assert.equal(deviceRows[0].disabledReason, 'account_deleted')

  const outboxRows = await db.select().from(pushOutbox).where(eq(pushOutbox.userId, account.user.userId))
  assert.equal(outboxRows.length, 1)
  assert.equal(outboxRows[0].status, 'skipped')
  assert.equal(outboxRows[0].lastErrorCode, 'account_deleted')

  const jobRows = await db
    .select()
    .from(aiJobs)
    .where(inArray(aiJobs.id, [seeded.parentJobId, seeded.childJobId]))
  assert.equal(jobRows.length, 2)
  for (const row of jobRows) {
    assert.equal(row.status, 'failed')
    assert.equal(row.errorCode, 'ACCOUNT_DELETED')
    assert.ok(row.completedAt)
  }

  const identityRows = await db.select().from(userIdentities).where(eq(userIdentities.userId, account.user.userId))
  assert.equal(identityRows.length, 0)

  const deletionRows = await db
    .select()
    .from(accountDeletionJobs)
    .where(eq(accountDeletionJobs.userId, account.user.userId))
  assert.equal(deletionRows.length, 1)

  // 审计日志仅含脱敏元数据，严禁泄露任何令牌或邮箱
  const auditLine = capturedLogs.find((line) => line.includes('"event":"account_deletion_requested"'))
  assert.ok(auditLine)
  const auditRecord = JSON.parse(auditLine) as Record<string, unknown>
  assert.equal(auditRecord.deletionId, accepted.deletion.id)
  assert.equal(auditRecord.provider, 'apple')
  assert.equal(auditRecord.appleRevokeStatus, 'skipped_mock')
  for (const secret of [accepted.statusToken, tokenA, tokenB, nonceA, nonceB, codeA, codeB, email]) {
    assert.equal(auditLine.includes(secret), false)
  }
})

// ============================================================================
// 4. 进度查询鉴权、Worker 彻底清理与账号隔离、同 Apple ID 重注册
// ============================================================================

test('进度查询鉴权、runAccountDeletionBatch 清理媒体、账号 B 零影响及同 Apple ID 重注册', async () => {
  const app = buildApp({ appleAuthMode: 'mock', devAuthEnabled: true })
  const accountA = await loginAppleAccount(app, { email: 'user-a@example.com', displayName: '待注销用户A' })
  const accountB = await loginAppleAccount(app, { email: 'user-b@example.com', displayName: '独立正常用户B' })
  const otherDev = await createAndLoginDevAccount(app, '跨任务对比账号')

  const seededA = await seedFullUserData(accountA.user.userId, accountA.sessionId, accountA.installationId, 'A-')
  const seededB = await seedFullUserData(accountB.user.userId, accountB.sessionId, accountB.installationId, 'B-')

  // 发起账号 A 注销
  const reauthNonce = createRawNonce()
  const deleteARes = await deleteMe(app, accountA.accessToken, {
    appleReauth: {
      identityToken: createMockAppleToken(accountA.sub, reauthNonce, 'user-a@example.com'),
      rawNonce: reauthNonce,
      authorizationCode: 'valid-auth-code-a',
    },
  })
  assert.equal(deleteARes.status, 202)
  const deletionA = (await deleteARes.json()) as DeletionRequestPayload

  // 另发起一个注销任务，用于验证跨任务 Token 隔离
  const deleteOtherRes = await deleteMe(app, otherDev.accessToken, { confirm: true })
  assert.equal(deleteOtherRes.status, 202)
  const deletionOther = (await deleteOtherRes.json()) as DeletionRequestPayload

  // 非法 UUID 路径参数 -> 400 VALIDATION_ERROR
  const badIdRes = await app.request('/api/v1/account-deletions/not-a-uuid', {
    headers: { 'X-Deletion-Status-Token': deletionA.statusToken },
  })
  assert.equal(badIdRes.status, 400)
  assert.equal(((await badIdRes.json()) as ErrorPayload).code, 'VALIDATION_ERROR')

  // 缺失、格式错误、不匹配、跨任务或任务不存在 -> 统一 401 DELETION_STATUS_TOKEN_INVALID
  for (const [id, token] of [
    [deletionA.deletion.id, undefined],
    [deletionA.deletion.id, 'short-token'],
    [deletionA.deletion.id, createOpaqueToken()],
    [deletionA.deletion.id, deletionOther.statusToken],
    [randomUUID(), deletionA.statusToken],
  ] as const) {
    const res = await app.request(`/api/v1/account-deletions/${id}`, {
      headers: token ? { 'X-Deletion-Status-Token': token } : {},
    })
    assert.equal(res.status, 401)
    assert.equal(((await res.json()) as ErrorPayload).code, 'DELETION_STATUS_TOKEN_INVALID')
  }

  // 清理前查询进度：cleaning_data 且 completedAt 为 null
  const pendingStatusRes = await app.request(`/api/v1/account-deletions/${deletionA.deletion.id}`, {
    headers: { 'X-Deletion-Status-Token': deletionA.statusToken },
  })
  assert.equal(pendingStatusRes.status, 200)
  const pendingStatus = (await pendingStatusRes.json()) as DeletionStatusPayload
  assert.equal(pendingStatus.deletion.id, deletionA.deletion.id)
  assert.equal(pendingStatus.deletion.status, 'cleaning_data')
  assert.equal(pendingStatus.deletion.appleRevokeStatus, 'skipped_mock')
  assert.equal(pendingStatus.deletion.completedAt, null)

  // 运行 Worker 批量清理
  const fakeStorage = createFakeStorage()
  await runAccountDeletionBatch(db, fakeStorage.storage)

  // 清理后查询进度：completed 且 completedAt 非空
  const doneStatusRes = await app.request(`/api/v1/account-deletions/${deletionA.deletion.id}`, {
    headers: { 'X-Deletion-Status-Token': deletionA.statusToken },
  })
  assert.equal(doneStatusRes.status, 200)
  const doneStatus = (await doneStatusRes.json()) as DeletionStatusPayload
  assert.equal(doneStatus.deletion.status, 'completed')
  assert.ok(doneStatus.deletion.completedAt)

  // 账号 A 全部业务表与对象存储已清空，users 保留 deleted 占位行
  const [userA] = await db.select().from(users).where(eq(users.id, accountA.user.userId))
  assert.equal(userA.status, 'deleted')
  assert.equal(userA.displayName, '已注销用户')
  assert.deepEqual(fakeStorage.deletedKeys, [seededA.objectKey])
  assert.equal((await db.select().from(recipes).where(eq(recipes.userId, accountA.user.userId))).length, 0)
  assert.equal((await db.select().from(meals).where(eq(meals.userId, accountA.user.userId))).length, 0)
  assert.equal(
    (await db.select().from(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.userId, accountA.user.userId)))
      .length,
    0,
  )
  assert.equal((await db.select().from(mealEdits).where(eq(mealEdits.userId, accountA.user.userId))).length, 0)
  assert.equal((await db.select().from(aiJobs).where(eq(aiJobs.userId, accountA.user.userId))).length, 0)
  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId, accountA.user.userId))).length, 0)
  assert.equal(
    (await db.select().from(mediaReferences).where(eq(mediaReferences.userId, accountA.user.userId))).length,
    0,
  )
  assert.equal(
    (await db.select().from(refreshSessions).where(eq(refreshSessions.userId, accountA.user.userId))).length,
    0,
  )

  // 账号 B 的食谱、食记、媒体与会话 100% 不受影响
  const meBRes = await app.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${accountB.accessToken}` },
  })
  assert.equal(meBRes.status, 200)
  assert.equal((await db.select().from(recipes).where(eq(recipes.id, seededB.recipeId))).length, 1)
  assert.equal((await db.select().from(meals).where(eq(meals.id, seededB.mealId))).length, 1)
  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.id, seededB.assetId))).length, 1)
  assert.equal(fakeStorage.deletedKeys.includes(seededB.objectKey), false)

  // 过期 Token 返回 401 DELETION_STATUS_TOKEN_INVALID
  await db
    .update(accountDeletionJobs)
    .set({ statusTokenExpiresAt: new Date(Date.now() - 1000) })
    .where(eq(accountDeletionJobs.id, deletionA.deletion.id))
  const expiredStatusRes = await app.request(`/api/v1/account-deletions/${deletionA.deletion.id}`, {
    headers: { 'X-Deletion-Status-Token': deletionA.statusToken },
  })
  assert.equal(expiredStatusRes.status, 401)
  assert.equal(((await expiredStatusRes.json()) as ErrorPayload).code, 'DELETION_STATUS_TOKEN_INVALID')

  // 使用同一 Apple sub 重新注册，创建全新空白账号（新 userId !== 旧 userId）
  const reRegister = await loginAppleAccount(app, {
    sub: accountA.sub,
    email: 'user-a@example.com',
    displayName: '重注册新账号',
  })
  assert.notEqual(reRegister.user.userId, accountA.user.userId)
  assert.equal(reRegister.user.provider, 'apple')
  assert.deepEqual(await db.select().from(recipes).where(eq(recipes.userId, reRegister.user.userId)), [])
  assert.equal(reRegister.user.displayName, '重注册新账号')
  const newMeRes = await app.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${reRegister.accessToken}` },
  })
  assert.equal(newMeRes.status, 200)
})
