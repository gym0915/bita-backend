/**
 * [INPUT]: 使用 bita_test 数据库、Hono 应用、认证/注销/营销仓储与服务及注销清理 Worker。
 * [OUTPUT]: 覆盖 Story 11.4 第 4.4 节注册发券（G01-G03、左闭右开区间时间窗与永久券）及账号注销结转与匿名归档（R06）集成测试。
 * [POS]: 营销活动新客注册发券、跨注销防重、事务回滚与注销结转隔离的核心集成测试套件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  aiJobs,
  aiUsageLedger,
  campaignIdentityClaims,
  marketingCampaigns,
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
import { formatShanghaiDateKey, formatShanghaiPeriodKey } from '../lib/usage-config.js'
import { createAccountDeletionRepository } from '../repositories/account-deletion-repository.js'
import { createAuthRepository } from '../repositories/auth-repository.js'
import { createMarketingRepository } from '../repositories/marketing-repository.js'
import { runAccountDeletionBatch } from './account-deletion-worker.js'
import { createAuthService } from './auth-service.js'
import { createMarketingService, marketingService } from './marketing-service.js'
import { getUsageSnapshot } from './usage-service.js'

const BUNDLE_ID = 'com.guqinghua.bita'
const FINGERPRINT_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210'
const DAY_MS = 24 * 60 * 60 * 1000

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
const trackedCampaignIds = new Set<string>()
const trackedIdentityHashes = new Set<string>()

function trackUser(userId: string) {
  trackedUserIds.add(userId)
  return userId
}

function trackCampaign(campaignId: string) {
  trackedCampaignIds.add(campaignId)
  return campaignId
}

function trackIdentity(provider: 'apple' | 'dev_password', subject: string) {
  const hash = computeQuotaIdentityHash(provider, subject, FINGERPRINT_SECRET)
  trackedIdentityHashes.add(hash)
  return { subject, hash }
}

function makeMockAppleToken(sub: string, rawNonce: string, email?: string) {
  const nonceHash = createHash('sha256').update(rawNonce).digest('hex')
  return email ? `mock-apple:${sub}:${nonceHash}:${email}` : `mock-apple:${sub}:${nonceHash}`
}

async function seedCampaign(
  overrides: Partial<typeof marketingCampaigns.$inferInsert> & {
    name: string
    rewardPayload?: { units: number }
  },
) {
  const [row] = await db
    .insert(marketingCampaigns)
    .values({
      code: overrides.code ?? `camp_${randomUUID().slice(0, 12).replace(/-/g, '')}`,
      name: overrides.name,
      description: overrides.description ?? null,
      status: overrides.status ?? 'published',
      audienceType: overrides.audienceType ?? 'new_user',
      triggerEvent: overrides.triggerEvent ?? 'user_registered',
      activationMode: overrides.activationMode ?? 'auto_on_grant',
      campaignStartsAt: overrides.campaignStartsAt ?? null,
      campaignEndsAt: overrides.campaignEndsAt ?? null,
      rewardType: overrides.rewardType ?? 'ai_quota_pack',
      rewardPayload: overrides.rewardPayload ?? { units: 15 },
      rewardValidityDays: overrides.rewardValidityDays === undefined ? 30 : overrides.rewardValidityDays,
      perUserLimit: overrides.perUserLimit ?? 1,
      maxRecipients: overrides.maxRecipients,
      maxUnits: overrides.maxUnits,
      targetTiers: overrides.targetTiers,
      targetShortIds: overrides.targetShortIds,
      antiAbuseScope: overrides.antiAbuseScope ?? 'identity_fingerprint',
      publishedAt:
        overrides.status === 'draft' ? null : (overrides.publishedAt ?? new Date('2026-12-01T00:00:00.000Z')),
    })
    .returning()
  trackCampaign(row.id)
  return row
}

async function consumeFromVoucher(
  userId: string,
  voucherId: string | null,
  count: number,
  options: {
    status?: 'settled' | 'released' | 'reserved'
    unitsPerEntry?: number
    tier?: 'free' | 'pro'
    at?: Date
  } = {},
) {
  const at = options.at ?? new Date()
  const status = options.status ?? 'settled'
  const units = options.unitsPerEntry ?? 1
  const tier = options.tier ?? 'free'
  const periodKey = formatShanghaiPeriodKey(at)
  const dayKey = formatShanghaiDateKey(at)

  for (let i = 0; i < count; i += 1) {
    const [job] = await db
      .insert(aiJobs)
      .values({
        userId,
        jobType: 'recipe_generate',
        status: status === 'settled' ? 'succeeded' : status === 'released' ? 'failed' : 'processing',
        clientRequestId: randomUUID(),
        inputPayload: { source: 'marketing-test' },
      })
      .returning({ id: aiJobs.id })
    await db.insert(aiUsageLedger).values({
      userId,
      jobId: job.id,
      voucherId,
      jobType: 'recipe_generate',
      periodKey,
      dayKey,
      units,
      status,
      releaseReason: status === 'released' ? 'job_failed' : null,
      tier,
    })
  }

  if (voucherId && units > 0 && status === 'settled') {
    await db
      .update(userVouchers)
      .set({
        usedUnits: sql`${userVouchers.usedUnits} + ${count * units}`,
        updatedAt: at,
      })
      .where(eq(userVouchers.id, voucherId))
  }
}

before(async () => {
  const baseUrl = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (baseUrl?.pathname !== '/bita_test') throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  database = createDatabase(baseUrl.toString())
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
  if (trackedCampaignIds.size > 0) {
    const cIds = [...trackedCampaignIds]
    await db.delete(userVouchers).where(inArray(userVouchers.campaignId, cIds))
    await db.delete(campaignIdentityClaims).where(inArray(campaignIdentityClaims.campaignId, cIds))
    await db.delete(marketingCampaigns).where(inArray(marketingCampaigns.id, cIds))
    trackedCampaignIds.clear()
  }
  if (trackedIdentityHashes.size > 0) {
    const hashes = [...trackedIdentityHashes]
    await db.delete(campaignIdentityClaims).where(inArray(campaignIdentityClaims.identityHash, hashes))
    await db.delete(quotaIdentityFingerprints).where(inArray(quotaIdentityFingerprints.identityHash, hashes))
    trackedIdentityHashes.clear()
  }
})

after(async () => {
  await database.pool.end()
})

// =============================================================================
// G01：Apple / 开发建号触发、重放与复登幂等、多活动与错客群/错事件过滤
// =============================================================================

test('G01: Apple 首次建号与开发建号（含 CLI 路径）触发匹配活动发券，重放/复登不重发，单 15 次券加免费包共 35 次', async () => {
  const camp15 = await seedCampaign({
    name: '新客礼券15次',
    rewardPayload: { units: 15 },
    rewardValidityDays: 30,
  })
  const campPerm = await seedCampaign({
    name: '新客永久5次',
    rewardPayload: { units: 5 },
    rewardValidityDays: null,
  })

  // 混入不应发放的活动：不同状态、客群、触发事件、奖品类型
  await seedCampaign({ name: '草稿活动', status: 'draft' })
  await seedCampaign({ name: '已暂停活动', status: 'paused' })
  await seedCampaign({ name: '已结束活动', status: 'ended' })
  await seedCampaign({ name: '指定名单外账号', audienceType: 'specific_users', targetShortIds: ['10000000'] })
  await seedCampaign({ name: '回流客群活动', audienceType: 'returning' })
  await seedCampaign({ name: '首餐触发活动', triggerEvent: 'first_meal_logged' })
  await seedCampaign({ name: '手动领取活动', triggerEvent: 'manual_claim' })
  await seedCampaign({ name: '非额度包奖品', rewardType: 'plate_unlock' })

  const app = createApp({
    db,
    settings: baseSettings,
    enqueueRecipeJob: async () => undefined,
  })

  // 1. Apple 首次建号：两个匹配活动各发 1 张，其他不发
  const apple1 = trackIdentity('apple', `apple-g01-${randomUUID()}`)
  const nonce1 = randomBytes(24).toString('hex')
  const install1 = randomUUID()
  const loginRes = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(apple1.subject, nonce1, 'g01@privaterelay.appleid.com'),
      rawNonce: nonce1,
      installationId: install1,
      displayName: 'G01新客',
    }),
  })
  assert.equal(loginRes.status, 200)
  const loginBody = (await loginRes.json()) as { user: { userId: string }; accessToken: string }
  trackUser(loginBody.user.userId)

  const vouchers1 = await db
    .select()
    .from(userVouchers)
    .where(and(eq(userVouchers.userId, loginBody.user.userId), eq(userVouchers.sourceKind, 'campaign')))
  assert.equal(vouchers1.length, 2)
  const byCamp = new Map(vouchers1.map((v) => [v.campaignId, v]))
  const v15 = byCamp.get(camp15.id)
  const vPerm = byCamp.get(campPerm.id)
  assert.ok(v15)
  assert.ok(vPerm)
  assert.equal(v15.status, 'active')
  assert.equal(v15.totalUnits, 15)
  assert.equal(v15.validityDays, 30)
  assert.ok(v15.activatedAt)
  assert.equal(v15.activatedAt.getTime(), v15.grantedAt.getTime())
  assert.equal(v15.expiresAt?.getTime(), v15.activatedAt.getTime() + 30 * DAY_MS)
  assert.equal(vPerm.totalUnits, 5)
  assert.equal(vPerm.validityDays, null)
  assert.equal(vPerm.expiresAt, null)

  // 2. 重复登录 + 手动重放注册事件：均不重复发券
  const nonce2 = randomBytes(24).toString('hex')
  const reloginRes = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(apple1.subject, nonce2),
      rawNonce: nonce2,
      installationId: install1,
    }),
  })
  assert.equal(reloginRes.status, 200)
  const replayResult = await db.transaction((tx) =>
    marketingService.onUserRegisteredInTx(tx, {
      userId: loginBody.user.userId,
      identityHash: apple1.hash,
      now: new Date(),
    }),
  )
  assert.equal(replayResult.grantedCount, 0)
  const vouchersAfterReplay = await db
    .select()
    .from(userVouchers)
    .where(and(eq(userVouchers.userId, loginBody.user.userId), eq(userVouchers.sourceKind, 'campaign')))
  assert.equal(vouchersAfterReplay.length, 2)

  // 3. 开发建号（CLI dev-create-user 同款 AuthService.createDevUser 路径）同样自动发券
  const devAuth = createAuthService(
    createAuthRepository(db, {
      quotaFingerprintSecret: FINGERPRINT_SECRET,
      jwtSecret: baseSettings.jwtSecret,
    }),
    baseSettings,
  )
  const devIdentity = trackIdentity('dev_password', `dev_g01_${randomUUID().slice(0, 8)}`)
  const createdDev = await devAuth.createDevUser({
    account: devIdentity.subject,
    password: 'DevPassword123!',
    displayName: 'CLI建号用户',
  })
  trackUser(createdDev.userId)
  const devVouchers = await db
    .select()
    .from(userVouchers)
    .where(and(eq(userVouchers.userId, createdDev.userId), eq(userVouchers.sourceKind, 'campaign')))
  assert.equal(devVouchers.length, 2)

  // 4. 仅留单个 15 次新客活动：新客注册后免费月包 20 + 活动券 15 = 35，无旧首月加赠
  await db.update(marketingCampaigns).set({ status: 'paused' }).where(eq(marketingCampaigns.id, campPerm.id))
  const appleSingle = trackIdentity('apple', `apple-g01-single-${randomUUID()}`)
  const nonceSingle = randomBytes(24).toString('hex')
  const singleRes = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(appleSingle.subject, nonceSingle),
      rawNonce: nonceSingle,
      installationId: randomUUID(),
      displayName: '单活动新客',
    }),
  })
  assert.equal(singleRes.status, 200)
  const singleBody = (await singleRes.json()) as { user: { userId: string }; accessToken: string }
  trackUser(singleBody.user.userId)

  const usageRes = await app.request('/api/v1/usage', {
    headers: { authorization: `Bearer ${singleBody.accessToken}` },
  })
  assert.equal(usageRes.status, 200)
  const usageBody = (await usageRes.json()) as {
    baseLimit: number
    bonusLimit: number
    limit: number
    remaining: number
    vouchers: Array<{ campaignName: string; totalUnits: number; usedUnits: number; remainingUnits: number }>
  }
  assert.equal(usageBody.baseLimit, 20)
  assert.equal(usageBody.bonusLimit, 15)
  assert.equal(usageBody.limit, 35)
  assert.equal(usageBody.remaining, 35)
  assert.equal(usageBody.vouchers.length, 1)
  assert.equal(usageBody.vouchers[0]?.campaignName, '新客礼券15次')
  assert.equal(usageBody.vouchers[0]?.totalUnits, 15)
  assert.equal(usageBody.vouchers[0]?.remainingUnits, 15)
})

// =============================================================================
// G02：同身份并发注册、注销重登交错、清理后归档保留且不补发、异身份可领与零 PII
// =============================================================================

test('G02: 同身份并发注册与注销重登交错防重领、清理后匿名归档保留、异身份可领且指纹表零 PII', async () => {
  const camp = await seedCampaign({
    name: 'G02防重活动',
    rewardPayload: { units: 15 },
    rewardValidityDays: 30,
  })
  const app = createApp({
    db,
    settings: baseSettings,
    enqueueRecipeJob: async () => undefined,
  })

  // 1. 同 Apple 身份并发首次登录：仅 1 账号、1 指纹、1 券
  const identityA = trackIdentity('apple', `apple-g02-a-${randomUUID()}`)
  const installA = randomUUID()
  const nonceA1 = randomBytes(24).toString('hex')
  const nonceA2 = randomBytes(24).toString('hex')
  const [raceRes1, raceRes2] = await Promise.all([
    app.request('/api/v1/auth/apple', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identityToken: makeMockAppleToken(identityA.subject, nonceA1, 'g02a@privaterelay.appleid.com'),
        rawNonce: nonceA1,
        installationId: installA,
        displayName: '并发用户A',
      }),
    }),
    app.request('/api/v1/auth/apple', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identityToken: makeMockAppleToken(identityA.subject, nonceA2, 'g02a@privaterelay.appleid.com'),
        rawNonce: nonceA2,
        installationId: installA,
        displayName: '并发用户A',
      }),
    }),
  ])
  assert.equal(raceRes1.status, 200)
  assert.equal(raceRes2.status, 200)
  const bodyA1 = (await raceRes1.json()) as { user: { userId: string }; accessToken: string }
  const bodyA2 = (await raceRes2.json()) as { user: { userId: string }; accessToken: string }
  assert.equal(bodyA1.user.userId, bodyA2.user.userId)
  const userA1Id = trackUser(bodyA1.user.userId)

  const initialClaims = await db
    .select()
    .from(campaignIdentityClaims)
    .where(and(eq(campaignIdentityClaims.campaignId, camp.id), eq(campaignIdentityClaims.identityHash, identityA.hash)))
  assert.equal(initialClaims.length, 1)
  // 零 PII 校验：表行仅含 campaignId / identityHash / claimedAt，不含明文主体或邮箱
  assert.deepEqual(Object.keys(initialClaims[0]).sort(), ['campaignId', 'claimedAt', 'identityHash'])
  const claimJson = JSON.stringify(initialClaims[0])
  assert.equal(claimJson.includes(identityA.subject), false)
  assert.equal(claimJson.includes('g02a@privaterelay.appleid.com'), false)
  assert.equal(claimJson.includes(userA1Id), false)

  const [voucherA1] = await db
    .select()
    .from(userVouchers)
    .where(and(eq(userVouchers.userId, userA1Id), eq(userVouchers.campaignId, camp.id)))
  assert.ok(voucherA1)

  // 2. 并发 onUserRegisteredInTx（两独立连接同指纹竞争）：仅 1 笔成功
  const raceIdentity = trackIdentity('apple', `apple-g02-txrace-${randomUUID()}`)
  const raceUser1 = trackUser(randomUUID())
  const raceUser2 = trackUser(randomUUID())
  await db.insert(users).values([
    { id: raceUser1, displayName: '竞争1' },
    { id: raceUser2, displayName: '竞争2' },
  ])
  const [txRes1, txRes2] = await Promise.all([
    db.transaction((tx) =>
      marketingService.onUserRegisteredInTx(tx, { userId: raceUser1, identityHash: raceIdentity.hash }),
    ),
    db.transaction((tx) =>
      marketingService.onUserRegisteredInTx(tx, { userId: raceUser2, identityHash: raceIdentity.hash }),
    ),
  ])
  assert.equal(txRes1.grantedCount + txRes2.grantedCount, 1)

  // 3. 账号 A1 用完 15 次后发起注销，在 Worker 清理前交错重登（同 Apple sub）
  const activeAccessToken =
    (
      await app.request('/api/v1/me', {
        headers: { authorization: `Bearer ${bodyA1.accessToken}` },
      })
    ).status === 200
      ? bodyA1.accessToken
      : bodyA2.accessToken

  await consumeFromVoucher(userA1Id, voucherA1.id, 15, { status: 'settled' })
  const delNonce = randomBytes(24).toString('hex')
  const delRes = await app.request('/api/v1/me', {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${activeAccessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      appleReauth: {
        identityToken: makeMockAppleToken(identityA.subject, delNonce),
        rawNonce: delNonce,
        authorizationCode: 'mock-auth-code',
      },
    }),
  })
  assert.equal(delRes.status, 202)

  // 注销清理尚未执行时立即同 Apple sub 重登：拿到新账号 A2，但绝不补发活动券
  const reentryNonce1 = randomBytes(24).toString('hex')
  const reentryRes1 = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(identityA.subject, reentryNonce1),
      rawNonce: reentryNonce1,
      installationId: randomUUID(),
      displayName: '交错重登A2',
    }),
  })
  assert.equal(reentryRes1.status, 200)
  const bodyA2Reentry = (await reentryRes1.json()) as { user: { userId: string }; accessToken: string }
  const userA2Id = trackUser(bodyA2Reentry.user.userId)
  assert.notEqual(userA2Id, userA1Id)
  assert.equal(
    (
      await db
        .select()
        .from(userVouchers)
        .where(and(eq(userVouchers.userId, userA2Id), eq(userVouchers.campaignId, camp.id)))
    ).length,
    0,
  )

  // 4. 运行注销清理 Worker：旧账号 A1 持券清零、指纹保留、活动匿名归档留存历史计数
  await runAccountDeletionBatch(db)
  assert.equal((await db.select().from(userVouchers).where(eq(userVouchers.userId, userA1Id))).length, 0)
  assert.equal(
    (
      await db
        .select()
        .from(campaignIdentityClaims)
        .where(
          and(eq(campaignIdentityClaims.campaignId, camp.id), eq(campaignIdentityClaims.identityHash, identityA.hash)),
        )
    ).length,
    1,
  )
  const [campAfterDelete] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, camp.id))
  assert.equal(campAfterDelete.deletedGrantedUsers, 1)
  assert.equal(campAfterDelete.deletedActivatedUsers, 1)
  assert.equal(campAfterDelete.deletedGrantedUnits, 15)
  assert.equal(campAfterDelete.deletedSettledUnits, 15)
  assert.equal(campAfterDelete.deletedExhaustedUsers, 1)

  // 5. 注销 A2 并再次完成清理后同身份建号 A3：仍不补发
  const delNonce2 = randomBytes(24).toString('hex')
  const delRes2 = await app.request('/api/v1/me', {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${bodyA2Reentry.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      appleReauth: {
        identityToken: makeMockAppleToken(identityA.subject, delNonce2),
        rawNonce: delNonce2,
        authorizationCode: 'mock-auth-code',
      },
    }),
  })
  assert.equal(delRes2.status, 202)
  await runAccountDeletionBatch(db)

  const reentryNonce2 = randomBytes(24).toString('hex')
  const reentryRes2 = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(identityA.subject, reentryNonce2),
      rawNonce: reentryNonce2,
      installationId: randomUUID(),
      displayName: '清理后重登A3',
    }),
  })
  assert.equal(reentryRes2.status, 200)
  const bodyA3 = (await reentryRes2.json()) as { user: { userId: string } }
  trackUser(bodyA3.user.userId)
  assert.equal(
    (
      await db
        .select()
        .from(userVouchers)
        .where(and(eq(userVouchers.userId, bodyA3.user.userId), eq(userVouchers.campaignId, camp.id)))
    ).length,
    0,
  )

  // 6. 不同 Apple 身份可正常领券
  const identityB = trackIdentity('apple', `apple-g02-b-${randomUUID()}`)
  const nonceB = randomBytes(24).toString('hex')
  const resB = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(identityB.subject, nonceB),
      rawNonce: nonceB,
      installationId: randomUUID(),
      displayName: '异身份用户B',
    }),
  })
  assert.equal(resB.status, 200)
  const bodyB = (await resB.json()) as { user: { userId: string } }
  trackUser(bodyB.user.userId)
  assert.equal(
    (
      await db
        .select()
        .from(userVouchers)
        .where(and(eq(userVouchers.userId, bodyB.user.userId), eq(userVouchers.campaignId, camp.id)))
    ).length,
    1,
  )
})

// =============================================================================
// G03：插入指纹后写券失败整事务回滚（零孤立指纹），重试恰好各一行
// =============================================================================

test('G03: 写指纹后令写券失败整事务回滚无孤立指纹，重试后指纹与券恰好各一行', async () => {
  const camp = await seedCampaign({
    name: 'G03回滚测试活动',
    rewardPayload: { units: 15 },
    rewardValidityDays: 30,
  })
  const identity = trackIdentity('apple', `apple-g03-${randomUUID()}`)

  const realRepo = createMarketingRepository()
  let failOnce = true
  let claimCallCount = 0
  const flakyMarketingService = createMarketingService({
    ...realRepo,
    async claimCampaignIdentity(tx, input) {
      claimCallCount += 1
      return realRepo.claimCampaignIdentity(tx, input)
    },
    async insertCampaignVoucher(tx, input) {
      if (failOnce) {
        failOnce = false
        throw new Error('INJECTED_VOUCHER_INSERT_FAILURE')
      }
      return realRepo.insertCampaignVoucher(tx, input)
    },
  })

  const authRepo = createAuthRepository(db, {
    quotaFingerprintSecret: FINGERPRINT_SECRET,
    marketingService: flakyMarketingService,
  })

  // 首次建号：先真写 campaign_identity_claims，再在写 user_vouchers 时失败并整事务回滚
  await assert.rejects(
    () =>
      authRepo.resolveAppleUser(
        identity.subject,
        { email: null, emailVerified: false, isPrivateEmail: false },
        'G03失败用户',
      ),
    /INJECTED_VOUCHER_INSERT_FAILURE/,
  )
  assert.equal(claimCallCount, 1)

  // 回滚后数据库无孤立指纹、无券、无身份
  assert.equal(
    (
      await db
        .select()
        .from(campaignIdentityClaims)
        .where(
          and(eq(campaignIdentityClaims.campaignId, camp.id), eq(campaignIdentityClaims.identityHash, identity.hash)),
        )
    ).length,
    0,
  )
  assert.equal((await db.select().from(userVouchers).where(eq(userVouchers.campaignId, camp.id))).length, 0)
  assert.equal(
    (
      await db
        .select()
        .from(userIdentities)
        .where(and(eq(userIdentities.provider, 'apple'), eq(userIdentities.providerSubject, identity.subject)))
    ).length,
    0,
  )

  // 重试成功：指纹与活动券恰好各一行
  const created = await authRepo.resolveAppleUser(
    identity.subject,
    { email: null, emailVerified: false, isPrivateEmail: false },
    'G03重试用户',
  )
  trackUser(created.userId)

  assert.equal(
    (
      await db
        .select()
        .from(campaignIdentityClaims)
        .where(
          and(eq(campaignIdentityClaims.campaignId, camp.id), eq(campaignIdentityClaims.identityHash, identity.hash)),
        )
    ).length,
    1,
  )
  const vouchers = await db
    .select()
    .from(userVouchers)
    .where(and(eq(userVouchers.userId, created.userId), eq(userVouchers.campaignId, camp.id)))
  assert.equal(vouchers.length, 1)
  assert.equal(vouchers[0]?.totalUnits, 15)
})

// =============================================================================
// M03（注册左闭右开区间与有效期精度）：开始前 1ms / 开始 / 结束 / 结束后 1ms、空边界与永久券
// =============================================================================

test('4.4 左闭右开区间时间窗与有效期精度：起止临界 1ms、空开始/空结束、永久券与平/闰年 30 天', async () => {
  const startsAt = new Date('2027-01-10T00:00:00.000Z')
  const endsAt = new Date('2027-01-20T00:00:00.000Z')
  const windowedCamp = await seedCampaign({
    name: '限时窗口活动',
    campaignStartsAt: startsAt,
    campaignEndsAt: endsAt,
    rewardPayload: { units: 10 },
    rewardValidityDays: 30,
  })

  async function registerAt(at: Date) {
    const identity = trackIdentity('apple', `apple-win-${randomUUID()}`)
    const repo = createAuthRepository(db, {
      quotaFingerprintSecret: FINGERPRINT_SECRET,
      now: () => at,
    })
    const created = await repo.resolveAppleUser(
      identity.subject,
      { email: null, emailVerified: false, isPrivateEmail: false },
      '窗口测试用户',
    )
    trackUser(created.userId)
    return db.select().from(userVouchers).where(eq(userVouchers.userId, created.userId))
  }

  // 左闭右开区间：开始前 1ms(0) / 开始(1) / 结束(0) / 结束后 1ms(0)
  assert.equal((await registerAt(new Date(startsAt.getTime() - 1))).length, 0)
  assert.equal((await registerAt(startsAt)).length, 1)
  assert.equal((await registerAt(endsAt)).length, 0)
  assert.equal((await registerAt(new Date(endsAt.getTime() + 1))).length, 0)

  await db.update(marketingCampaigns).set({ status: 'ended' }).where(eq(marketingCampaigns.id, windowedCamp.id))

  // 空开始 + 空结束（永久活动）+ 永久券与 30 天券平闰年精度
  const permCamp = await seedCampaign({
    name: '永久活动永久券',
    campaignStartsAt: null,
    campaignEndsAt: null,
    rewardPayload: { units: 8 },
    rewardValidityDays: null,
  })
  const d30Camp = await seedCampaign({
    name: '30天精准活动',
    campaignStartsAt: null,
    campaignEndsAt: null,
    rewardPayload: { units: 12 },
    rewardValidityDays: 30,
  })

  const nonLeapVouchers = await registerAt(new Date('2027-01-31T12:00:00+08:00'))
  assert.equal(nonLeapVouchers.length, 2)
  assert.equal(nonLeapVouchers.find((v) => v.campaignId === permCamp.id)?.expiresAt, null)
  assert.equal(
    nonLeapVouchers.find((v) => v.campaignId === d30Camp.id)?.expiresAt?.getTime(),
    new Date('2027-03-02T12:00:00+08:00').getTime(),
  )

  const leapVouchers = await registerAt(new Date('2028-01-31T12:00:00+08:00'))
  assert.equal(
    leapVouchers.find((v) => v.campaignId === d30Camp.id)?.expiresAt?.getTime(),
    new Date('2028-03-01T12:00:00+08:00').getTime(),
  )
})

// =============================================================================
// R06：注销结转 0/6/25 边界与活动券消费绝不误计入免费月包结转
// =============================================================================

test('R06: 免费月包结转 0/6/25 边界及新客消费 15 次活动券 + 2 次免费月包后注销重登仅结转 2 次', async () => {
  const janNow = new Date('2027-01-15T04:00:00.000Z')
  const febNow = new Date('2027-02-02T04:00:00.000Z')
  const janPeriod = formatShanghaiPeriodKey(janNow)

  // Part A：结转 0 / 6 / 25（超上限截断至 20）
  for (const [carried, expectedUsed, expectedRemaining] of [
    [0, 0, 20],
    [6, 6, 14],
    [25, 20, 0],
  ] as const) {
    const identity = trackIdentity('apple', `apple-r06-cap-${carried}-${randomUUID()}`)
    await db.insert(quotaIdentityFingerprints).values({
      identityHash: identity.hash,
      firstMonthBonusClaimed: true,
      lastPeriodKey: janPeriod,
      lastPeriodFreeUsed: carried,
      deletionCount: 1,
      createdAt: janNow,
      updatedAt: janNow,
    })
    const authRepo = createAuthRepository(db, {
      quotaFingerprintSecret: FINGERPRINT_SECRET,
      now: () => janNow,
    })
    const created = await authRepo.resolveAppleUser(
      identity.subject,
      { email: null, emailVerified: false, isPrivateEmail: false },
      `结转${carried}`,
    )
    trackUser(created.userId)
    const snap = await getUsageSnapshot(db, created.userId, janNow)
    assert.equal(snap.baseLimit, 20)
    assert.equal(snap.used, expectedUsed)
    assert.equal(snap.remaining, expectedRemaining)

    // 跨月不带入上月结转
    const nextSnap = await getUsageSnapshot(db, created.userId, febNow)
    assert.equal(nextSnap.used, 0)
    assert.equal(nextSnap.remaining, 20)
  }

  // Part B：新客领取 15 次活动券，消费 15 次活动券 + 2 次免费月包（混入 released 与 0 单位记录），注销仅结转 2 次
  const camp = await seedCampaign({
    name: 'R06新客15次活动',
    rewardPayload: { units: 15 },
    rewardValidityDays: 30,
  })
  const identity = trackIdentity('apple', `apple-r06-mix-${randomUUID()}`)
  const janAuthRepo = createAuthRepository(db, {
    quotaFingerprintSecret: FINGERPRINT_SECRET,
    now: () => janNow,
  })
  const janDelRepo = createAccountDeletionRepository(db, {
    quotaFingerprintSecret: FINGERPRINT_SECRET,
    now: () => janNow,
  })

  const first = await janAuthRepo.resolveAppleUser(
    identity.subject,
    { email: null, emailVerified: false, isPrivateEmail: false },
    'R06混合消费用户',
  )
  trackUser(first.userId)

  const snapBefore = await getUsageSnapshot(db, first.userId, janNow)
  assert.equal(snapBefore.baseLimit, 20)
  assert.equal(snapBefore.bonusLimit, 15)
  assert.equal(snapBefore.limit, 35)

  const vouchers = await db.select().from(userVouchers).where(eq(userVouchers.userId, first.userId))
  const campVoucher = vouchers.find((v) => v.sourceKind === 'campaign' && v.campaignId === camp.id)
  const monthlyFreePack = vouchers.find((v) => v.sourceKind === 'monthly_reset' && v.tierScope === 'free')
  assert.ok(campVoucher)
  assert.ok(monthlyFreePack)

  // 用完 15 次活动券 + 2 次免费月包 + 1 次免费月包失败释放 + 1 次 0 单位任务
  await consumeFromVoucher(first.userId, campVoucher.id, 15, { status: 'settled', at: janNow })
  await consumeFromVoucher(first.userId, monthlyFreePack.id, 2, { status: 'settled', at: janNow })
  await consumeFromVoucher(first.userId, monthlyFreePack.id, 1, { status: 'released', at: janNow })
  await consumeFromVoucher(first.userId, null, 1, { status: 'settled', unitsPerEntry: 0, at: janNow })

  const delJob = await janDelRepo.createDeletionJob({
    userId: first.userId,
    provider: 'apple',
    appleRevokeStatus: 'skipped_mock',
    statusTokenHash: randomBytes(32).toString('hex'),
    statusTokenTtlSeconds: 600,
  })
  assert.ok(delJob)

  // 核验指纹仅结转免费月包 2 次，绝不计入 15 次活动券消费
  const [fp] = await db
    .select()
    .from(quotaIdentityFingerprints)
    .where(eq(quotaIdentityFingerprints.identityHash, identity.hash))
  assert.ok(fp)
  assert.equal(fp.lastPeriodKey, janPeriod)
  assert.equal(fp.lastPeriodFreeUsed, 2)

  // 完成异步清理后，核验活动匿名归档留存 15 次核销与 1 名用完人数
  await runAccountDeletionBatch(db, undefined, { now: janNow })
  const [campStats] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, camp.id))
  assert.equal(campStats.deletedGrantedUsers, 1)
  assert.equal(campStats.deletedActivatedUsers, 1)
  assert.equal(campStats.deletedGrantedUnits, 15)
  assert.equal(campStats.deletedSettledUnits, 15)
  assert.equal(campStats.deletedExhaustedUsers, 1)

  // 同月重登：不再发活动券，免费月包仅结转 2 次（剩 18 次）
  const second = await janAuthRepo.resolveAppleUser(
    identity.subject,
    { email: null, emailVerified: false, isPrivateEmail: false },
    'R06同月重登用户',
  )
  trackUser(second.userId)
  const snapSecond = await getUsageSnapshot(db, second.userId, janNow)
  assert.equal(snapSecond.bonusLimit, 0)
  assert.equal(snapSecond.baseLimit, 20)
  assert.equal(snapSecond.limit, 20)
  assert.equal(snapSecond.used, 2)
  assert.equal(snapSecond.remaining, 18)

  // 次月查询：恢复完整 20 次免费月包
  const snapNextMonth = await getUsageSnapshot(db, second.userId, febNow)
  assert.equal(snapNextMonth.bonusLimit, 0)
  assert.equal(snapNextMonth.baseLimit, 20)
  assert.equal(snapNextMonth.used, 0)
  assert.equal(snapNextMonth.remaining, 20)
})

test('登录活动按身份发券、并发预算和领取上限', async () => {
  const campaign = await seedCampaign({
    name: '登录礼',
    audienceType: 'all',
    triggerEvent: 'user_login',
    antiAbuseScope: 'user',
    maxUnits: 35,
    maxRecipients: 1,
    perUserLimit: 3,
  })
  const accounts = await db
    .insert(users)
    .values([{ displayName: 'A' }, { displayName: 'B' }])
    .returning()
  for (const user of accounts) trackUser(user.id)
  const grant = (userId: string, eventKey: string) =>
    db.transaction((tx) =>
      marketingService.onEventInTx(tx, { event: 'user_login', eventKey, userId, campaignId: campaign.id }),
    )
  const results = await Promise.all(accounts.map((user) => grant(user.id, 'login1')))
  assert.equal(results.filter((row) => row.grantedCount === 1).length, 1)
  const winner = accounts[results.findIndex((row) => row.grantedCount === 1)]
  assert.equal((await grant(winner.id, 'login1')).grantedCount, 0)
  assert.equal((await grant(winner.id, 'login2')).grantedCount, 1)
  assert.equal((await grant(winner.id, 'login3')).grantedCount, 0)
})
