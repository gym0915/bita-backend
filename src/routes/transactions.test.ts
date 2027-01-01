/**
 * [INPUT]: 使用 Hono 应用、bita_test 数据库、Apple 根证书、计费验签器与计费仓储。
 * [OUTPUT]: 验证 Story 9.1 权益查询、免费开关、试用/正式交易验签、幂等、跨账号隔离、disabled 熔断、脱敏日志与 02 状态机。
 * [POS]: Story 9.1 订阅交易验签与计费仓储核心集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID, X509Certificate } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { NotificationTypeV2, OfferType, Status, Subtype } from '@apple/app-store-server-library'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import {
  appStoreNotifications,
  appStoreTransactions,
  refreshSessions,
  subscriptions,
  userIdentities,
  users,
} from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import { createAccessTokens } from '../lib/jwt.js'
import { applyBillingEvent } from '../repositories/billing-repository.js'
import { verifyNotification, verifyRenewal, verifyTransaction } from '../services/apple-billing-verifier.js'
import { APPLE_ROOT_CERTIFICATES } from '../services/apple-root-certs.js'
import type { EntitlementSnapshot } from '../services/entitlement-service.js'
import { getEntitlements } from '../services/entitlement-service.js'

const authSettings = {
  devAuthEnabled: true,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
}

const ENV_KEYS = [
  'NODE_ENV',
  'APPLE_BILLING_MODE',
  'APPLE_BILLING_ENVIRONMENT',
  'APPLE_ALLOWED_AUDIENCES',
  'APPLE_SUBSCRIPTION_PRODUCT_IDS',
  'APPLE_APP_ID',
  'FREE_AI_ENABLED',
] as const

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']
let app: ReturnType<typeof createApp>

function restoreEnv() {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function setMockBillingEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}) {
  process.env.NODE_ENV = 'test'
  process.env.APPLE_BILLING_MODE = 'mock'
  process.env.APPLE_BILLING_ENVIRONMENT = 'sandbox'
  process.env.APPLE_ALLOWED_AUDIENCES = 'com.guqinghua.bita'
  process.env.APPLE_SUBSCRIPTION_PRODUCT_IDS = 'com.guqinghua.bita.pro.monthly,com.guqinghua.bita.pro.yearly'
  process.env.FREE_AI_ENABLED = 'true'
  delete process.env.APPLE_APP_ID
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

async function createAccount() {
  const userId = randomUUID()
  const sessionId = randomUUID()
  const account = `billing_test_${randomUUID().slice(0, 8)}`
  const [createdUser] = await db
    .insert(users)
    .values({ id: userId, displayName: account })
    .returning({ id: users.id, appAccountToken: users.appAccountToken })
  await db.insert(userIdentities).values({
    userId,
    provider: 'dev_password',
    providerSubject: account,
    passwordHash: 'unused-hash',
  })
  await db.insert(refreshSessions).values({
    id: sessionId,
    userId,
    installationId: `install-${randomUUID()}`,
    refreshTokenHash: `hash-${randomUUID()}`,
    expiresAt: new Date(Date.now() + 3600_000),
  })
  const tokens = createAccessTokens(authSettings.jwtSecret, authSettings.accessTokenTtl)
  const accessToken = await tokens.sign(userId, sessionId)
  return { userId, appAccountToken: createdUser.appAccountToken, accessToken }
}

before(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  setMockBillingEnv()

  const baseUrl = new URL(process.env.TEST_DATABASE_URL ?? '')
  assert.equal(baseUrl.pathname, '/bita_test')
  database = createDatabase(baseUrl.toString())
  db = database.db
  await migrate(db, { migrationsFolder: 'drizzle' })

  app = createApp({
    db,
    settings: { ...authSettings, recipeJobMaxAttempts: 2, rateLimitEnabled: false },
    enqueueRecipeJob: async () => {
      throw new Error('意外入队')
    },
  })
})

beforeEach(async () => {
  setMockBillingEnv()
  await db.delete(appStoreNotifications)
  await db.delete(appStoreTransactions)
  await db.delete(subscriptions)
  await db.delete(refreshSessions)
  await db.delete(userIdentities)
  await db.delete(users)
})

after(async () => {
  restoreEnv()
  await database.pool.end()
})

test('内置 Apple 官方根证书有效且 apple 模式拦截伪造 JWS', async () => {
  assert.equal(APPLE_ROOT_CERTIFICATES.length, 3)
  const subjects = APPLE_ROOT_CERTIFICATES.map((der) => new X509Certificate(der).subject)
  assert.ok(subjects.some((s) => s.includes('CN=Apple Root CA - G3')))
  assert.ok(subjects.some((s) => s.includes('CN=Apple Root CA - G2')))
  assert.ok(subjects.some((s) => s.includes('CN=Apple Root CA\n') || s.endsWith('CN=Apple Root CA')))

  setMockBillingEnv({ APPLE_BILLING_MODE: 'apple', APPLE_BILLING_ENVIRONMENT: 'sandbox' })
  await assert.rejects(
    () => verifyTransaction('invalid.jws.payload'),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_TRANSACTION_PAYLOAD',
  )
  await assert.rejects(
    () => verifyRenewal('invalid.renewal.jws'),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_TRANSACTION_PAYLOAD',
  )
  await assert.rejects(
    () => verifyNotification('invalid.notification.jws'),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_NOTIFICATION_PAYLOAD',
  )
})

test('免费用户查询权益与 FREE_AI_ENABLED=false 一键关闭生效', async () => {
  const user = await createAccount()

  const freeRes = await app.request('/api/v1/entitlements', {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  })
  assert.equal(freeRes.status, 200)
  const freeBody = (await freeRes.json()) as EntitlementSnapshot
  assert.equal(freeBody.tier, 'free')
  assert.equal(freeBody.status, 'none')
  assert.equal(freeBody.isTrial, false)
  assert.equal(freeBody.freeAiEnabled, true)
  assert.equal(freeBody.appAccountToken, user.appAccountToken)
  assert.equal(freeBody.limits.monthlyAiQuota, 20)
  assert.equal(freeBody.limits.firstMonthBonusQuota, 0)
  assert.equal(freeBody.limits.freeMealEditBonusPerMeal, 1)
  assert.equal(freeBody.limits.maxMealPhotoBurstCount, 2)
  assert.equal(freeBody.limits.maxRecipeSelectionCount, 1)
  assert.equal(freeBody.limits.maxActiveRecipeJobs, 1)
  assert.equal(freeBody.limits.proDailyMealEditSoftLimit, null)
  assert.equal(freeBody.features.nutritionStatsScope, 'today_only')
  assert.equal(freeBody.features.plateSkins, 'basic')

  // 关闭免费 AI 总开关后立即清零免费额度
  setMockBillingEnv({ FREE_AI_ENABLED: 'false' })
  const disabledFreeRes = await app.request('/api/v1/entitlements', {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  })
  assert.equal(disabledFreeRes.status, 200)
  const disabledFreeBody = (await disabledFreeRes.json()) as EntitlementSnapshot
  assert.equal(disabledFreeBody.freeAiEnabled, false)
  assert.equal(disabledFreeBody.limits.monthlyAiQuota, 0)
  assert.equal(disabledFreeBody.limits.firstMonthBonusQuota, 0)
  assert.equal(disabledFreeBody.limits.freeMealEditBonusPerMeal, 0)
})

test('mock 模式年卡试用、正式付费、续订信息、重复幂等与日志脱敏', async () => {
  const user = await createAccount()
  const futureMs = Date.now() + 30 * 24 * 3600_000
  const trialJws = `mock-tx:orig-yearly-1:tx-trial-1:com.guqinghua.bita.pro.yearly:${futureMs}:${user.appAccountToken}:trial`
  const renewalJws = `mock-renewal:${JSON.stringify({ originalTransactionId: 'orig-yearly-1', autoRenewStatus: 0 })}`

  const capturedLogs: string[] = []
  const origLog = console.log
  const origWarn = console.warn
  const origError = console.error
  console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '))
  console.warn = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '))
  console.error = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '))

  try {
    // 1. 提交年卡 7 天免费试用交易 + 续订信息
    const trialRes = await app.request('/api/v1/billing/apple/transactions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedTransactionInfo: trialJws, signedRenewalInfo: renewalJws }),
    })
    assert.equal(trialRes.status, 200)
    const trialBody = (await trialRes.json()) as EntitlementSnapshot
    assert.equal(trialBody.tier, 'pro')
    assert.equal(trialBody.status, 'active')
    assert.equal(trialBody.isTrial, true)
    assert.equal(trialBody.autoRenewStatus, false)
    assert.equal(trialBody.productId, 'com.guqinghua.bita.pro.yearly')
    assert.equal(trialBody.limits.monthlyAiQuota, 70)
    assert.equal(trialBody.limits.maxMealPhotoBurstCount, 6)
    assert.equal(trialBody.limits.maxRecipeSelectionCount, 5)
    assert.equal(trialBody.limits.maxActiveRecipeJobs, 5)
    assert.equal(trialBody.features.nutritionStatsScope, 'full_history')
    assert.equal(trialBody.features.plateSkins, 'all')

    // 2. 重复提交同一 transactionId 幂等返回 200 且不产生重复流水
    const dupRes = await app.request('/api/v1/billing/apple/transactions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedTransactionInfo: trialJws }),
    })
    assert.equal(dupRes.status, 200)
    const txRowsAfterDup = await db
      .select()
      .from(appStoreTransactions)
      .where(eq(appStoreTransactions.transactionId, 'tx-trial-1'))
    assert.equal(txRowsAfterDup.length, 1)

    // 3. 提交正式付费交易转正，沿用当月额度
    const paidFutureMs = Date.now() + 365 * 24 * 3600_000
    const paidJws = `mock-tx:orig-yearly-1:tx-paid-2:com.guqinghua.bita.pro.yearly:${paidFutureMs}:${user.appAccountToken}:paid`
    const paidRes = await app.request('/api/v1/billing/apple/transactions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedTransactionInfo: paidJws }),
    })
    assert.equal(paidRes.status, 200)
    const paidBody = (await paidRes.json()) as EntitlementSnapshot
    assert.equal(paidBody.tier, 'pro')
    assert.equal(paidBody.isTrial, false)
    assert.equal(paidBody.limits.monthlyAiQuota, 300)
    assert.equal(paidBody.limits.proDailyMealEditSoftLimit, 30)
    const previous = process.env.PRO_MONTHLY_AI_QUOTA
    try {
      process.env.PRO_MONTHLY_AI_QUOTA = '200'
      assert.equal((await getEntitlements(db, user.userId)).limits.monthlyAiQuota, 300)
    } finally {
      if (previous === undefined) delete process.env.PRO_MONTHLY_AI_QUOTA
      else process.env.PRO_MONTHLY_AI_QUOTA = previous
    }
  } finally {
    console.log = origLog
    console.warn = origWarn
    console.error = origError
  }

  // 脱敏核查：原始 JWS 严禁出现在日志中
  const allLogs = capturedLogs.join('\n')
  assert.equal(allLogs.includes(trialJws), false)
  assert.equal(allLogs.includes(renewalJws), false)
})

test('跨账号提交校验返回 403/409，非法商品返回 400，disabled 返回 503', async () => {
  const userA = await createAccount()
  const userB = await createAccount()
  const futureMs = Date.now() + 30 * 24 * 3600_000

  // userA 绑定 orig-shared-1
  const txA = `mock-tx:orig-shared-1:tx-a-1:com.guqinghua.bita.pro.monthly:${futureMs}:${userA.appAccountToken}:paid`
  const okRes = await app.request('/api/v1/billing/apple/transactions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ signedTransactionInfo: txA }),
  })
  assert.equal(okRes.status, 200)

  const mixed = await app.request('/api/v1/billing/apple/transactions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signedTransactionInfo: txA,
      signedRenewalInfo: 'mock-renewal:{"originalTransactionId":"different"}',
    }),
  })
  assert.equal(mixed.status, 400)
  // userB 携带 userA 的 appAccountToken -> 403 TRANSACTION_ACCOUNT_MISMATCH
  const mismatchRes = await app.request('/api/v1/billing/apple/transactions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userB.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ signedTransactionInfo: txA }),
  })
  assert.equal(mismatchRes.status, 403)
  assert.equal(((await mismatchRes.json()) as { code: string }).code, 'TRANSACTION_ACCOUNT_MISMATCH')

  // userB 携带自己的 token 或不带 token 提交 userA 已拥有的 originalTransactionId -> 409 TRANSACTION_OWNED_BY_ANOTHER_ACCOUNT
  const stolenTx = `mock-tx:orig-shared-1:tx-b-2:com.guqinghua.bita.pro.monthly:${futureMs}:${userB.appAccountToken}:paid`
  const ownedRes = await app.request('/api/v1/billing/apple/transactions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userB.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ signedTransactionInfo: stolenTx }),
  })
  assert.equal(ownedRes.status, 409)
  assert.equal(((await ownedRes.json()) as { code: string }).code, 'TRANSACTION_OWNED_BY_ANOTHER_ACCOUNT')

  const restore = () =>
    app.request('/api/v1/billing/apple/transactions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userB.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedTransactionInfo: txA, restore: true }),
    })
  assert.equal((await restore()).status, 403)
  await db
    .update(users)
    .set({ status: 'deleted', deletedAt: new Date(Date.now() - 1000) })
    .where(eq(users.id, userA.userId))
  await db.delete(appStoreTransactions).where(eq(appStoreTransactions.userId, userA.userId))
  await db.delete(subscriptions).where(eq(subscriptions.userId, userA.userId))
  assert.equal((await restore()).status, 200)
  assert.equal((await restore()).status, 200)

  // 非白名单商品 -> 400 INVALID_TRANSACTION_PAYLOAD
  const badProductTx = `mock-tx:orig-bad:tx-bad:com.other.product:${futureMs}:${userA.appAccountToken}:paid`
  const badRes = await app.request('/api/v1/billing/apple/transactions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userB.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ signedTransactionInfo: badProductTx }),
  })
  assert.equal(badRes.status, 400)
  assert.equal(((await badRes.json()) as { code: string }).code, 'INVALID_TRANSACTION_PAYLOAD')

  // APPLE_BILLING_MODE=disabled -> 503 BILLING_UNAVAILABLE
  setMockBillingEnv({ APPLE_BILLING_MODE: 'disabled' })
  const disabledRes = await app.request('/api/v1/billing/apple/transactions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userB.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ signedTransactionInfo: txA }),
  })
  assert.equal(disabledRes.status, 503)
  assert.equal(((await disabledRes.json()) as { code: string }).code, 'BILLING_UNAVAILABLE')
})

test('applyBillingEvent 覆盖 02 全生命周期通知状态机、幂等、乱序防护、TEST 与对账恢复', async () => {
  const user = await createAccount()
  const baseNow = Date.now()
  const origId = 'orig-lifecycle-1'
  const productId = 'com.guqinghua.bita.pro.yearly'

  // 1. TEST 通知仅记录 processed，不修改业务表
  const testNotification = await verifyNotification(
    `mock-notification:${JSON.stringify({
      notificationType: NotificationTypeV2.TEST,
      notificationUUID: 'notif-test-1',
      signedDate: baseNow,
    })}`,
  )
  const testRes = await applyBillingEvent(db, { source: 'notification', notification: testNotification })
  assert.equal(testRes.duplicateNotification, false)
  assert.equal(testRes.notificationStatus, 'processed')

  // 重复 TEST 通知幂等去重
  const testDup = await applyBillingEvent(db, { source: 'notification', notification: testNotification })
  assert.equal(testDup.duplicateNotification, true)

  // 2. 未知用户通知记录 ignored_unknown_user
  const unknownRes = await applyBillingEvent(db, {
    source: 'notification',
    notification: {
      notificationType: NotificationTypeV2.SUBSCRIBED,
      subtype: Subtype.INITIAL_BUY,
      notificationUUID: 'notif-unknown-1',
      signedDate: baseNow,
      data: { environment: 'Sandbox' },
    },
    transaction: {
      originalTransactionId: 'orig-ghost',
      transactionId: 'tx-ghost-1',
      productId,
      environment: 'Sandbox',
      appAccountToken: randomUUID(),
      purchaseDate: baseNow,
      expiresDate: baseNow + 7 * 86400_000,
      signedDate: baseNow,
    },
  })
  assert.equal(unknownRes.notificationStatus, 'ignored_unknown_user')

  // 3. SUBSCRIBED (INITIAL_BUY, 试用) -> active + isTrial=true
  await applyBillingEvent(db, {
    source: 'notification',
    notification: {
      notificationType: NotificationTypeV2.SUBSCRIBED,
      subtype: Subtype.INITIAL_BUY,
      notificationUUID: 'notif-sub-1',
      signedDate: baseNow + 1000,
      data: { environment: 'Sandbox' },
    },
    transaction: {
      originalTransactionId: origId,
      transactionId: 'tx-lc-1',
      productId,
      environment: 'Sandbox',
      appAccountToken: user.appAccountToken,
      offerType: OfferType.INTRODUCTORY_OFFER,
      offerDiscountType: 'FREE_TRIAL',
      purchaseDate: baseNow + 1000,
      expiresDate: baseNow + 7 * 86400_000,
      signedDate: baseNow + 1000,
    },
  })
  let [sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, origId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.isTrial, true)

  // 4. DID_RENEW -> active + isTrial=false
  await applyBillingEvent(db, {
    source: 'notification',
    notification: {
      notificationType: NotificationTypeV2.DID_RENEW,
      notificationUUID: 'notif-renew-2',
      signedDate: baseNow + 5000,
      data: { environment: 'Sandbox' },
    },
    transaction: {
      originalTransactionId: origId,
      transactionId: 'tx-lc-2',
      productId,
      environment: 'Sandbox',
      purchaseDate: baseNow + 5000,
      expiresDate: baseNow + 365 * 86400_000,
      signedDate: baseNow + 5000,
    },
  })
  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, origId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.isTrial, false)

  // 5. 乱序迟到的 EXPIRED (signedDate < lastSignedDate) -> ignored_stale，不覆盖 active
  const staleRes = await applyBillingEvent(db, {
    source: 'notification',
    notification: {
      notificationType: NotificationTypeV2.EXPIRED,
      notificationUUID: 'notif-stale-3',
      signedDate: baseNow + 2000,
      data: { environment: 'Sandbox' },
    },
    transaction: {
      originalTransactionId: origId,
      transactionId: 'tx-lc-1',
      productId,
      environment: 'Sandbox',
      purchaseDate: baseNow + 1000,
      expiresDate: baseNow + 2000,
      signedDate: baseNow + 2000,
    },
  })
  assert.equal(staleRes.applied, false)
  assert.equal(staleRes.notificationStatus, 'ignored_stale')
  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, origId))
  assert.equal(sub.status, 'active')

  // 6. DID_FAIL_TO_RENEW (GRACE_PERIOD) -> grace_period + gracePeriodExpiresAt
  const graceEnd = baseNow + 10 * 86400_000
  await applyBillingEvent(db, {
    source: 'notification',
    notification: {
      notificationType: NotificationTypeV2.DID_FAIL_TO_RENEW,
      subtype: Subtype.GRACE_PERIOD,
      notificationUUID: 'notif-grace-4',
      signedDate: baseNow + 6000,
      data: { environment: 'Sandbox' },
    },
    transaction: {
      originalTransactionId: origId,
      transactionId: 'tx-lc-2',
      productId,
      environment: 'Sandbox',
      purchaseDate: baseNow + 5000,
      expiresDate: baseNow + 6000,
      signedDate: baseNow + 6000,
    },
    renewal: {
      originalTransactionId: origId,
      gracePeriodExpiresDate: graceEnd,
      autoRenewStatus: 1,
    },
  })
  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, origId))
  assert.equal(sub.status, 'grace_period')
  assert.equal(sub.gracePeriodExpiresAt?.getTime(), graceEnd)

  // 7. DID_CHANGE_RENEWAL_STATUS (AUTO_RENEW_DISABLED) -> 仅更新 autoRenewStatus
  await applyBillingEvent(db, {
    source: 'notification',
    notification: {
      notificationType: NotificationTypeV2.DID_CHANGE_RENEWAL_STATUS,
      subtype: Subtype.AUTO_RENEW_DISABLED,
      notificationUUID: 'notif-autorenew-5',
      signedDate: baseNow + 7000,
      data: { environment: 'Sandbox' },
    },
    transaction: {
      originalTransactionId: origId,
      transactionId: 'tx-lc-2',
      productId,
      environment: 'Sandbox',
      purchaseDate: baseNow + 5000,
      expiresDate: baseNow + 6000,
      signedDate: baseNow + 7000,
    },
  })
  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, origId))
  assert.equal(sub.status, 'grace_period')
  assert.equal(sub.autoRenewStatus, false)

  // 8. 主动对账（Status.ACTIVE = 1）从过期待恢复状态恢复为 active
  await db
    .update(subscriptions)
    .set({ status: 'expired', expiresAt: new Date(baseNow - 1000) })
    .where(eq(subscriptions.originalTransactionId, origId))
  await applyBillingEvent(db, {
    source: 'reconcile',
    status: Status.ACTIVE,
    transaction: {
      originalTransactionId: origId,
      transactionId: 'tx-lc-3',
      productId,
      environment: 'Sandbox',
      purchaseDate: baseNow + 8000,
      expiresDate: baseNow + 400 * 86400_000,
      signedDate: baseNow + 8000,
    },
  })
  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, origId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.latestTransactionId, 'tx-lc-3')

  // 9. REFUND 携带有效 revocationDate，即使 signedDate 早于 lastSignedDate 也强制立即撤销
  const revokeAt = baseNow + 7500
  await applyBillingEvent(db, {
    source: 'notification',
    notification: {
      notificationType: NotificationTypeV2.REFUND,
      notificationUUID: 'notif-refund-6',
      signedDate: revokeAt,
      data: { environment: 'Sandbox' },
    },
    transaction: {
      originalTransactionId: origId,
      transactionId: 'tx-lc-3',
      productId,
      environment: 'Sandbox',
      purchaseDate: baseNow + 8000,
      expiresDate: baseNow + 400 * 86400_000,
      revocationDate: revokeAt,
      revocationReason: 0,
      signedDate: revokeAt,
    },
  })
  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, origId))
  assert.equal(sub.status, 'revoked')
  assert.equal(sub.isTrial, false)
  assert.equal(sub.autoRenewStatus, false)
  assert.equal(sub.revokedAt?.getTime(), revokeAt)
  assert.equal(sub.lastSignedDate.getTime(), baseNow + 8000)
})
