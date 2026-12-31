/**
 * [INPUT]: 使用订阅环境配置、Hono 应用、bita_test 数据库、认证/注销/额度仓储与运营后台服务。
 * [OUTPUT]: 验证 8 位随机纯数字短 ID 下发、碰撞重试、后台按短 ID 检索、注销占位及注销重登免费额度防滥用全链路。
 * [POS]: Sprint 10（Story 10.1 & 10.2）端到端集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { getBillingConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  aiJobs,
  aiUsageLedger,
  quotaIdentityFingerprints,
  refreshSessions,
  sessionTakeovers,
  subscriptions,
  userDevices,
  userIdentities,
  userQuotaAdjustments,
  users,
  userVouchers,
} from '../db/schema.js'
import { computeQuotaIdentityHash } from '../lib/quota-fingerprint.js'
import { isValidShortId } from '../lib/short-id.js'
import { formatShanghaiDateKey, formatShanghaiPeriodKey } from '../lib/usage-config.js'
import { createAccountDeletionRepository } from '../repositories/account-deletion-repository.js'
import { createAuthRepository } from '../repositories/auth-repository.js'
import { createUserActivityRepository } from '../repositories/user-activity-repository.js'
import { getUsageSnapshot } from '../services/usage-service.js'
import { createUserActivityService } from '../services/user-activity-service.js'

const BUNDLE_ID = 'com.guqinghua.bita'
const FINGERPRINT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef'

const baseSettings = {
  devAuthEnabled: true,
  jwtSecret: randomUUID() + randomUUID(),
  quotaFingerprintSecret: FINGERPRINT_SECRET,
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 3,
  apnsAllowedBundleIds: [BUNDLE_ID],
  appleAuthMode: 'mock' as const,
  appleAllowedAudiences: [BUNDLE_ID],
  appleJwksUrl: 'https://appleid.apple.com/auth/keys',
}

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']

const trackedUserIds = new Set<string>()
const trackedIdentityHashes = new Set<string>()

function trackAppleSub(sub: string) {
  trackedIdentityHashes.add(computeQuotaIdentityHash('apple', sub, FINGERPRINT_SECRET))
  return sub
}

function makeMockAppleToken(sub: string, rawNonce: string, email?: string) {
  const nonceHash = createHash('sha256').update(rawNonce).digest('hex')
  return email ? `mock-apple:${sub}:${nonceHash}:${email}` : `mock-apple:${sub}:${nonceHash}`
}

async function seedSettledFreeUsage(userId: string, count: number, at = new Date()) {
  const periodKey = formatShanghaiPeriodKey(at)
  const dayKey = formatShanghaiDateKey(at)
  await getUsageSnapshot(db, userId, at)
  const [freePack] = await db
    .select({ id: userVouchers.id })
    .from(userVouchers)
    .where(
      and(
        eq(userVouchers.userId, userId),
        eq(userVouchers.sourceKind, 'monthly_reset'),
        eq(userVouchers.tierScope, 'free'),
        eq(userVouchers.periodKey, periodKey),
      ),
    )
    .limit(1)
  assert.ok(freePack, '应已物化当月免费月度包')
  for (let i = 0; i < count; i += 1) {
    const [job] = await db
      .insert(aiJobs)
      .values({
        userId,
        jobType: 'recipe_generate',
        status: 'succeeded',
        clientRequestId: randomUUID(),
        inputPayload: { source: 'test' },
      })
      .returning({ id: aiJobs.id })
    await db.insert(aiUsageLedger).values({
      userId,
      jobId: job.id,
      voucherId: freePack.id,
      jobType: 'recipe_generate',
      periodKey,
      dayKey,
      units: 1,
      status: 'settled',
      tier: 'free',
    })
  }
  await db
    .update(userVouchers)
    .set({
      usedUnits: sql`${userVouchers.usedUnits} + ${count}`,
      updatedAt: at,
    })
    .where(eq(userVouchers.id, freePack.id))
}

before(async () => {
  const baseUrl = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (baseUrl?.pathname !== '/bita_test') throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  database = createDatabase(baseUrl.href)
  db = database.db
  await migrate(db, { migrationsFolder: 'drizzle' })
})

afterEach(async () => {
  if (trackedUserIds.size > 0) {
    const ids = [...trackedUserIds]
    await db.delete(userQuotaAdjustments).where(inArray(userQuotaAdjustments.userId, ids))
    await db.delete(aiUsageLedger).where(inArray(aiUsageLedger.userId, ids))
    await db.delete(userVouchers).where(inArray(userVouchers.userId, ids))
    await db.delete(subscriptions).where(inArray(subscriptions.userId, ids))
    await db.delete(aiJobs).where(inArray(aiJobs.userId, ids))
    await db.delete(accountDeletionJobs).where(inArray(accountDeletionJobs.userId, ids))
    await db.delete(userDevices).where(inArray(userDevices.userId, ids))
    await db.delete(sessionTakeovers).where(inArray(sessionTakeovers.userId, ids))
    await db.delete(refreshSessions).where(inArray(refreshSessions.userId, ids))
    await db.delete(userIdentities).where(inArray(userIdentities.userId, ids))
    await db.delete(users).where(inArray(users.id, ids))
    trackedUserIds.clear()
  }
  if (trackedIdentityHashes.size > 0) {
    await db
      .delete(quotaIdentityFingerprints)
      .where(inArray(quotaIdentityFingerprints.identityHash, [...trackedIdentityHashes]))
    trackedIdentityHashes.clear()
  }
})

after(async () => {
  await database.pool.end()
})

test('Story 10.1: 登录、/me、后台短 ID 精确检索与碰撞重试', async () => {
  const app = createApp({
    db,
    settings: baseSettings,
    enqueueRecipeJob: async () => undefined,
  })
  const sub = trackAppleSub(`apple-shortid-${randomUUID()}`)
  const installationId = randomUUID()
  const rawNonce = randomBytes(24).toString('hex')

  const loginRes = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(sub, rawNonce, 'shortid@privaterelay.appleid.com'),
      rawNonce,
      installationId,
      displayName: '短ID测试用户',
    }),
  })
  assert.equal(loginRes.status, 200)
  const loginBody = (await loginRes.json()) as {
    user: { userId: string; shortId: string }
    accessToken: string
  }
  trackedUserIds.add(loginBody.user.userId)
  assert.equal(isValidShortId(loginBody.user.shortId), true)

  const meRes = await app.request('/api/v1/me', {
    headers: { authorization: `Bearer ${loginBody.accessToken}` },
  })
  assert.equal(meRes.status, 200)
  const meBody = (await meRes.json()) as { userId: string; shortId: string }
  assert.equal(meBody.shortId, loginBody.user.shortId)

  // 运营后台按 shortId 精确搜索
  const userActivity = createUserActivityService(createUserActivityRepository(db))
  const listRes = await userActivity.listUsers({
    page: 1,
    pageSize: 20,
    q: loginBody.user.shortId,
    provider: 'all',
  })
  assert.equal(listRes.total, 1)
  assert.equal(listRes.items[0]?.id, loginBody.user.userId)
  assert.equal(listRes.items[0]?.shortId, loginBody.user.shortId)

  // 碰撞重试：前 2 次返回已占用的 shortId，第 3 次返回新值应成功
  const uniqueFallback = String(90_000_000 + Math.floor(Math.random() * 9_000_000))
  const candidates = [loginBody.user.shortId, loginBody.user.shortId, uniqueFallback]
  let idx = 0
  const retryRepo = createAuthRepository(db, {
    generateShortId: () => candidates[Math.min(idx++, candidates.length - 1)],
  })
  const retrySub = trackAppleSub(`apple-retry-${randomUUID()}`)
  const retryCreated = await retryRepo.resolveAppleUser(
    retrySub,
    { email: null, emailVerified: false, isPrivateEmail: false },
    '碰撞重试用户',
  )
  trackedUserIds.add(retryCreated.userId)
  const [retryRow] = await db.select({ shortId: users.shortId }).from(users).where(eq(users.id, retryCreated.userId))
  assert.equal(retryRow?.shortId, uniqueFallback)

  // 连续 8 次全部碰撞应抛错
  const alwaysCollideRepo = createAuthRepository(db, {
    generateShortId: () => loginBody.user.shortId,
  })
  await assert.rejects(
    () =>
      alwaysCollideRepo.resolveAppleUser(
        trackAppleSub(`apple-exhausted-${randomUUID()}`),
        { email: null, emailVerified: false, isPrivateEmail: false },
        '碰撞耗尽用户',
      ),
    (error: unknown) => error instanceof Error,
  )
})

test('Story 10.2: 注销结转免费额度、同月重登防刷、多次注销累加、跨月重置与 Pro 不受限', async () => {
  const app = createApp({
    db,
    settings: baseSettings,
    enqueueRecipeJob: async () => undefined,
  })
  const sub = trackAppleSub(`apple-antiabuse-${randomUUID()}`)
  const identityHash = computeQuotaIdentityHash('apple', sub, FINGERPRINT_SECRET)
  const rawNonce = randomBytes(24).toString('hex')

  async function appleLogin() {
    const res = await app.request('/api/v1/auth/apple', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identityToken: makeMockAppleToken(sub, rawNonce, 'antiabuse@privaterelay.appleid.com'),
        rawNonce,
        installationId: randomUUID(),
        displayName: '防刷测试',
      }),
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { user: { userId: string; shortId: string }; accessToken: string }
    trackedUserIds.add(body.user.userId)
    return body
  }

  async function deleteAccount(accessToken: string) {
    const res = await app.request('/api/v1/me', {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        appleReauth: {
          identityToken: makeMockAppleToken(sub, rawNonce),
          rawNonce,
          authorizationCode: 'mock-auth-code',
        },
      }),
    })
    assert.equal(res.status, 202)
  }

  // 1. 首次注册：旧写死首月 +15 已退场，无已发布活动券时仅含免费月度包 20 次，user_quota_adjustments 零记录
  const first = await appleLogin()
  const initialAdjustments = await db
    .select()
    .from(userQuotaAdjustments)
    .where(eq(userQuotaAdjustments.userId, first.user.userId))
  assert.equal(initialAdjustments.length, 0)

  const usage1 = await getUsageSnapshot(db, first.user.userId)
  assert.equal(usage1.baseLimit, 20)
  assert.equal(usage1.bonusLimit, 0)
  assert.equal(usage1.limit, 20)
  assert.equal(usage1.remaining, 20)

  // 2. 消费 10 次后注销
  await seedSettledFreeUsage(first.user.userId, 10)
  await deleteAccount(first.accessToken)

  const [fp1] = await db
    .select()
    .from(quotaIdentityFingerprints)
    .where(eq(quotaIdentityFingerprints.identityHash, identityHash))
  assert.ok(fp1)
  assert.equal(fp1.firstMonthBonusClaimed, true)
  assert.equal(fp1.lastPeriodFreeUsed, 10)
  assert.equal(fp1.deletionCount, 1)

  // 3. 同月重新 Apple 登录：拿到全新 userId 和 shortId，无首月 +15，且结转已用 10 次
  const second = await appleLogin()
  assert.notEqual(second.user.userId, first.user.userId)
  assert.notEqual(second.user.shortId, first.user.shortId)

  const usage2 = await getUsageSnapshot(db, second.user.userId)
  assert.equal(usage2.bonusLimit, 0)
  assert.equal(usage2.limit, 20)
  assert.equal(usage2.used, 10)
  assert.equal(usage2.remaining, 10)

  // 4. 再消费 5 次并再次注销同月重登：已用次数累加为 15，剩余 5
  await seedSettledFreeUsage(second.user.userId, 5)
  await deleteAccount(second.accessToken)

  const [fp2] = await db
    .select()
    .from(quotaIdentityFingerprints)
    .where(eq(quotaIdentityFingerprints.identityHash, identityHash))
  assert.equal(fp2?.lastPeriodFreeUsed, 15)
  assert.equal(fp2?.deletionCount, 2)

  const third = await appleLogin()
  const usage3 = await getUsageSnapshot(db, third.user.userId)
  assert.equal(usage3.bonusLimit, 0)
  assert.equal(usage3.limit, 20)
  assert.equal(usage3.used, 15)
  assert.equal(usage3.remaining, 5)

  // 5. 再用完剩余 5 次并注销，同月第 4 次登录：剩余为 0，发起入谱被 QUOTA_EXCEEDED 拦截
  await seedSettledFreeUsage(third.user.userId, 5)
  await deleteAccount(third.accessToken)

  const fourth = await appleLogin()
  const usage4 = await getUsageSnapshot(db, fourth.user.userId)
  assert.equal(usage4.used, 20)
  assert.equal(usage4.remaining, 0)

  const blockedJobRes = await app.request('/api/v1/jobs/recipe-generate', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${fourth.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      clientRequestId: randomUUID(),
      sourceText: '西红柿炒鸡蛋',
    }),
  })
  assert.equal(blockedJobRes.status, 402)
  const blockedBody = (await blockedJobRes.json()) as { code: string }
  assert.equal(blockedBody.code, 'QUOTA_EXCEEDED')

  // 6. 重登账号升级 Pro：不受免费结转影响
  await db.insert(subscriptions).values({
    userId: fourth.user.userId,
    provider: 'apple',
    environment: getBillingConfig().APPLE_BILLING_ENVIRONMENT,
    originalTransactionId: `orig-${randomUUID()}`,
    latestTransactionId: `tx-${randomUUID()}`,
    productId: 'com.guqinghua.bita.pro.monthly',
    status: 'active',
    isTrial: false,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    lastSignedDate: new Date(),
  })
  const proUsage = await getUsageSnapshot(db, fourth.user.userId)
  assert.equal(proUsage.tier, 'pro')
  assert.equal(proUsage.baseLimit, 300)
  assert.equal(proUsage.limit, 300)
  assert.equal(proUsage.used, 0)
  assert.equal(proUsage.remaining, 300)

  // 7. 跨月重登：模拟指纹记录停留在上个月，新注册无首月 +15 但享满额 20
  const crossMonthSub = trackAppleSub(`apple-crossmonth-${randomUUID()}`)
  const crossRepo = createAuthRepository(db, {
    quotaFingerprintSecret: FINGERPRINT_SECRET,
    now: () => new Date('2027-01-10T04:00:00Z'),
  })
  const crossDelRepo = createAccountDeletionRepository(db, {
    quotaFingerprintSecret: FINGERPRINT_SECRET,
    now: () => new Date('2026-12-20T04:00:00Z'),
  })
  const decRepo = createAuthRepository(db, {
    quotaFingerprintSecret: FINGERPRINT_SECRET,
    now: () => new Date('2026-12-20T04:00:00Z'),
  })
  const decUser = await decRepo.resolveAppleUser(
    crossMonthSub,
    { email: null, emailVerified: false, isPrivateEmail: false },
    '跨月用户',
  )
  trackedUserIds.add(decUser.userId)
  await seedSettledFreeUsage(decUser.userId, 20, new Date('2026-12-20T04:00:00Z'))
  await crossDelRepo.createDeletionJob({
    userId: decUser.userId,
    provider: 'apple',
    appleRevokeStatus: 'skipped_mock',
    statusTokenHash: randomBytes(32).toString('hex'),
    statusTokenTtlSeconds: 600,
  })
  const janUser = await crossRepo.resolveAppleUser(
    crossMonthSub,
    { email: null, emailVerified: false, isPrivateEmail: false },
    '跨月重登用户',
  )
  trackedUserIds.add(janUser.userId)
  const janUsage = await getUsageSnapshot(db, janUser.userId, new Date('2027-01-10T04:00:00Z'))
  assert.equal(janUsage.bonusLimit, 0)
  assert.equal(janUsage.limit, 20)
  assert.equal(janUsage.used, 0)
  assert.equal(janUsage.remaining, 20)
})
