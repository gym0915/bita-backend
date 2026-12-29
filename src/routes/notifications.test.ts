/**
 * [INPUT]: 使用 Hono 通知路由工厂、bita_test 数据库、订阅/交易/通知表与权益判定服务。
 * [OUTPUT]: 验证 Apple Server Notifications V2 全生命周期状态机、幂等、防乱序、用户反查、禁用模式与日志脱敏。
 * [POS]: Story 9.2 Webhook 端到端集成测试，覆盖 docs/sprints/sprint-9/02 全部通知验收场景。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Hono } from 'hono'
import { getDatabaseUrl } from '../config.js'
import { createDatabase } from '../db/client.js'
import { appStoreNotifications, appStoreTransactions, subscriptions, users } from '../db/schema.js'
import { handleError } from '../middleware/error-handler.js'
import { createRequestIdMiddleware, type RequestIdEnv } from '../middleware/request-id.js'
import { getEntitlements } from '../services/entitlement-service.js'
import { createNotificationRoutes } from './notifications.js'

const YEARLY_PRODUCT_ID = 'com.guqinghua.bita.pro.yearly'
const BUNDLE_ID = 'com.guqinghua.bita'

const savedEnv = {
  NODE_ENV: process.env.NODE_ENV,
  APPLE_BILLING_MODE: process.env.APPLE_BILLING_MODE,
  APPLE_BILLING_ENVIRONMENT: process.env.APPLE_BILLING_ENVIRONMENT,
  APPLE_ALLOWED_AUDIENCES: process.env.APPLE_ALLOWED_AUDIENCES,
  APPLE_SUBSCRIPTION_PRODUCT_IDS: process.env.APPLE_SUBSCRIPTION_PRODUCT_IDS,
}

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']
let app: Hono<RequestIdEnv>
const createdUserIds: string[] = []

function buildMockTx({
  originalTransactionId,
  transactionId,
  productId = YEARLY_PRODUCT_ID,
  expiresAtMs,
  appAccountToken,
  tierMode,
}: {
  originalTransactionId: string
  transactionId: string
  productId?: string
  expiresAtMs: number
  appAccountToken?: string
  tierMode?: 'trial' | 'paid'
}): string {
  const parts = ['mock-tx', originalTransactionId, transactionId, productId, String(expiresAtMs)]
  if (appAccountToken !== undefined) {
    parts.push(appAccountToken)
    if (tierMode !== undefined) parts.push(tierMode)
  } else if (tierMode !== undefined) {
    parts.push('', tierMode)
  }
  return parts.join(':')
}

function buildMockRenewal(payload: Record<string, unknown>): string {
  return `mock-renewal:${JSON.stringify(payload)}`
}

function buildMockNotification(payload: Record<string, unknown>): string {
  return `mock-notification:${JSON.stringify(payload)}`
}

async function createUserAccount() {
  const userId = randomUUID()
  const appAccountToken = randomUUID()
  await db.insert(users).values({
    id: userId,
    appAccountToken,
    displayName: `billing_test_${userId.slice(0, 8)}`,
  })
  createdUserIds.push(userId)
  return { userId, appAccountToken }
}

async function postNotification(body: unknown) {
  return await app.request('/api/v1/billing/apple/notifications', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function cleanupTestData() {
  await db.delete(appStoreNotifications)
  await db.delete(appStoreTransactions)
  await db.delete(subscriptions)
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds))
    createdUserIds.length = 0
  }
}

before(async () => {
  process.env.NODE_ENV = 'test'
  process.env.APPLE_BILLING_MODE = 'mock'
  process.env.APPLE_BILLING_ENVIRONMENT = 'sandbox'
  process.env.APPLE_ALLOWED_AUDIENCES = BUNDLE_ID
  process.env.APPLE_SUBSCRIPTION_PRODUCT_IDS = `com.guqinghua.bita.pro.monthly,${YEARLY_PRODUCT_ID}`

  const baseUrl = new URL(getDatabaseUrl())
  baseUrl.pathname = '/bita_test'
  database = createDatabase(baseUrl.toString())
  db = database.db
  await migrate(db, { migrationsFolder: 'drizzle' })

  app = new Hono<RequestIdEnv>()
  app.onError(handleError)
  app.use('*', createRequestIdMiddleware())
  app.route('/api/v1', createNotificationRoutes(db))
})

beforeEach(async () => {
  process.env.NODE_ENV = 'test'
  process.env.APPLE_BILLING_MODE = 'mock'
  process.env.APPLE_BILLING_ENVIRONMENT = 'sandbox'
  await cleanupTestData()
})

after(async () => {
  await cleanupTestData()
  await database.pool.end()
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('全生命周期通知流转：SUBSCRIBED(试用) -> DID_RENEW(转正) -> GRACE_PERIOD -> GRACE_PERIOD_EXPIRED -> EXPIRED -> REFUND', async () => {
  const { userId, appAccountToken } = await createUserAccount()
  const originalTransactionId = `orig-${randomUUID()}`
  const nowMs = Date.now()
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000
  const oneYearMs = 365 * 24 * 60 * 60 * 1000

  // 1. SUBSCRIBED (INITIAL_BUY，年卡 7 天免费试用，通过 appAccountToken 反查自动建档)
  const t1 = nowMs
  const trialExpiresAt = nowMs + sevenDaysMs
  const res1 = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'SUBSCRIBED',
      subtype: 'INITIAL_BUY',
      notificationUUID: randomUUID(),
      signedDate: t1,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: `tx-sub-${randomUUID()}`,
          expiresAtMs: trialExpiresAt,
          appAccountToken,
          tierMode: 'trial',
        }),
        signedRenewalInfo: buildMockRenewal({
          originalTransactionId,
          productId: YEARLY_PRODUCT_ID,
          autoRenewStatus: 1,
          environment: 'Sandbox',
          signedDate: t1,
        }),
      },
    }),
  })
  assert.equal(res1.status, 200)
  assert.deepEqual(await res1.json(), { status: 'ok' })

  let [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.ok(sub)
  assert.equal(sub.userId, userId)
  assert.equal(sub.status, 'active')
  assert.equal(sub.isTrial, true)
  assert.equal(sub.autoRenewStatus, true)

  let entitlements = await getEntitlements(db, userId)
  assert.equal(entitlements.tier, 'pro')
  assert.equal(entitlements.isTrial, true)
  assert.equal(entitlements.limits.monthlyAiQuota, 40)

  // 2. DID_RENEW（试用转正式付费，is_trial 置 false，立即解锁全额 300 次/月）
  const t2 = t1 + 10_000
  const paidExpiresAt = nowMs + oneYearMs
  const renewTxId = `tx-renew-${randomUUID()}`
  const res2 = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_RENEW',
      notificationUUID: randomUUID(),
      signedDate: t2,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: renewTxId,
          expiresAtMs: paidExpiresAt,
          appAccountToken,
          tierMode: 'paid',
        }),
        signedRenewalInfo: buildMockRenewal({
          originalTransactionId,
          productId: YEARLY_PRODUCT_ID,
          autoRenewStatus: 1,
          environment: 'Sandbox',
          signedDate: t2,
        }),
      },
    }),
  })
  assert.equal(res2.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.isTrial, false)
  assert.equal(sub.latestTransactionId, renewTxId)
  assert.equal(sub.gracePeriodExpiresAt, null)

  entitlements = await getEntitlements(db, userId)
  assert.equal(entitlements.tier, 'pro')
  assert.equal(entitlements.isTrial, false)
  assert.equal(entitlements.limits.monthlyAiQuota, 300)

  // 3. DID_FAIL_TO_RENEW (GRACE_PERIOD，宽限期内仍享 Pro 权益)
  const t3 = t2 + 10_000
  const graceExpiresAt = nowMs + 3 * 24 * 60 * 60 * 1000
  const res3 = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_FAIL_TO_RENEW',
      subtype: 'GRACE_PERIOD',
      notificationUUID: randomUUID(),
      signedDate: t3,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: renewTxId,
          expiresAtMs: nowMs - 60_000,
          appAccountToken,
          tierMode: 'paid',
        }),
        signedRenewalInfo: buildMockRenewal({
          originalTransactionId,
          productId: YEARLY_PRODUCT_ID,
          autoRenewStatus: 1,
          gracePeriodExpiresDate: graceExpiresAt,
          environment: 'Sandbox',
          signedDate: t3,
        }),
      },
    }),
  })
  assert.equal(res3.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'grace_period')
  assert.equal(sub.gracePeriodExpiresAt?.getTime(), graceExpiresAt)

  entitlements = await getEntitlements(db, userId)
  assert.equal(entitlements.tier, 'pro')
  assert.equal(entitlements.status, 'grace_period')

  // 4. GRACE_PERIOD_EXPIRED（清空宽限期截止时间，降级）
  const t4 = t3 + 10_000
  const res4 = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'GRACE_PERIOD_EXPIRED',
      notificationUUID: randomUUID(),
      signedDate: t4,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: renewTxId,
          expiresAtMs: nowMs - 60_000,
          appAccountToken,
          tierMode: 'paid',
        }),
      },
    }),
  })
  assert.equal(res4.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.ok(sub.status === 'billing_retry' || sub.status === 'expired')
  assert.equal(sub.gracePeriodExpiresAt, null)

  // 5. EXPIRED（过期降级，autoRenewStatus=false, isTrial=false）
  const t5 = t4 + 10_000
  const expiredAt = nowMs - 30_000
  const res5 = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'EXPIRED',
      subtype: 'BILLING_RETRY',
      notificationUUID: randomUUID(),
      signedDate: t5,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: renewTxId,
          expiresAtMs: expiredAt,
          appAccountToken,
          tierMode: 'paid',
        }),
      },
    }),
  })
  assert.equal(res5.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'expired')
  assert.equal(sub.autoRenewStatus, false)
  assert.equal(sub.isTrial, false)

  entitlements = await getEntitlements(db, userId)
  assert.equal(entitlements.tier, 'free')

  // 6. REFUND（退款撤销，写入 revokedAt 并立即降级）
  const t6 = t5 + 10_000
  const res6 = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'REFUND',
      notificationUUID: randomUUID(),
      signedDate: t6,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: `mock-tx:${JSON.stringify({
          originalTransactionId,
          transactionId: renewTxId,
          productId: YEARLY_PRODUCT_ID,
          expiresDate: paidExpiresAt,
          revocationDate: t6,
          revocationReason: 0,
          signedDate: t6,
          appAccountToken,
        })}`,
      },
    }),
  })
  assert.equal(res6.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'revoked')
  assert.ok(sub.revokedAt instanceof Date)
  assert.equal(sub.autoRenewStatus, false)
  assert.equal(sub.isTrial, false)

  entitlements = await getEntitlements(db, userId)
  assert.equal(entitlements.tier, 'free')
})

test('DID_CHANGE_RENEWAL_STATUS 仅切换自动续订开关且保留原状态；DID_FAIL_TO_RENEW 非宽限期进入 billing_retry', async () => {
  const { userId, appAccountToken } = await createUserAccount()
  const originalTransactionId = `orig-${randomUUID()}`
  const txId = `tx-${randomUUID()}`
  const nowMs = Date.now()
  const expiresAtMs = nowMs + 30 * 24 * 60 * 60 * 1000

  // 先建立 active 订阅
  const initRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'SUBSCRIBED',
      subtype: 'INITIAL_BUY',
      notificationUUID: randomUUID(),
      signedDate: nowMs,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: txId,
          expiresAtMs,
          appAccountToken,
          tierMode: 'paid',
        }),
      },
    }),
  })
  assert.equal(initRes.status, 200)

  // 关闭自动续订
  const disableRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_CHANGE_RENEWAL_STATUS',
      subtype: 'AUTO_RENEW_DISABLED',
      notificationUUID: randomUUID(),
      signedDate: nowMs + 5_000,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: txId,
          expiresAtMs,
        }),
        signedRenewalInfo: buildMockRenewal({
          originalTransactionId,
          productId: YEARLY_PRODUCT_ID,
          autoRenewStatus: 0,
          environment: 'Sandbox',
          signedDate: nowMs + 5_000,
        }),
      },
    }),
  })
  assert.equal(disableRes.status, 200)

  let [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.autoRenewStatus, false)
  assert.equal((await getEntitlements(db, userId)).tier, 'pro')

  // 重新开启自动续订
  const enableRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_CHANGE_RENEWAL_STATUS',
      subtype: 'AUTO_RENEW_ENABLED',
      notificationUUID: randomUUID(),
      signedDate: nowMs + 10_000,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: txId,
          expiresAtMs,
        }),
        signedRenewalInfo: buildMockRenewal({
          originalTransactionId,
          productId: YEARLY_PRODUCT_ID,
          autoRenewStatus: 1,
          environment: 'Sandbox',
          signedDate: nowMs + 10_000,
        }),
      },
    }),
  })
  assert.equal(enableRes.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.autoRenewStatus, true)

  // DID_FAIL_TO_RENEW 非 GRACE_PERIOD -> billing_retry
  const retryRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_FAIL_TO_RENEW',
      notificationUUID: randomUUID(),
      signedDate: nowMs + 15_000,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: txId,
          expiresAtMs: nowMs - 1_000,
        }),
      },
    }),
  })
  assert.equal(retryRes.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'billing_retry')
  assert.equal(sub.gracePeriodExpiresAt, null)
})

test('TEST 通知无需交易载荷，返回 200 并记录 processed，不修改业务订阅表', async () => {
  const notificationUUID = randomUUID()
  const res = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'TEST',
      notificationUUID,
      signedDate: Date.now(),
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
      },
    }),
  })

  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { status: 'ok' })

  const [record] = await db
    .select()
    .from(appStoreNotifications)
    .where(eq(appStoreNotifications.notificationUuid, notificationUUID))
  assert.ok(record)
  assert.equal(record.notificationType, 'TEST')
  assert.equal(record.originalTransactionId, null)
  assert.equal(record.status, 'processed')

  const subRows = await db.select().from(subscriptions)
  assert.equal(subRows.length, 0)
})

test('重复投递相同 notificationUUID 幂等返回 200 且不重复修改数据库', async () => {
  const { userId, appAccountToken } = await createUserAccount()
  const originalTransactionId = `orig-${randomUUID()}`
  const notificationUUID = randomUUID()
  const nowMs = Date.now()
  const expiresAtMs = nowMs + 30 * 24 * 60 * 60 * 1000

  const payload = {
    signedPayload: buildMockNotification({
      notificationType: 'SUBSCRIBED',
      subtype: 'INITIAL_BUY',
      notificationUUID,
      signedDate: nowMs,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: `tx-${randomUUID()}`,
          expiresAtMs,
          appAccountToken,
          tierMode: 'paid',
        }),
      },
    }),
  }

  const first = await postNotification(payload)
  assert.equal(first.status, 200)
  const [subAfterFirst] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))

  const second = await postNotification(payload)
  assert.equal(second.status, 200)
  assert.deepEqual(await second.json(), { status: 'ok' })

  const [subAfterSecond] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(subAfterSecond.userId, userId)
  assert.equal(subAfterSecond.updatedAt.getTime(), subAfterFirst.updatedAt.getTime())

  const notifRows = await db
    .select()
    .from(appStoreNotifications)
    .where(eq(appStoreNotifications.notificationUuid, notificationUUID))
  assert.equal(notifRows.length, 1)
})

test('乱序防护：更早 signedDate 的 EXPIRED 不覆盖更新的 DID_RENEW 并记录 ignored_stale；REVOKE 强制生效', async () => {
  const { userId, appAccountToken } = await createUserAccount()
  const originalTransactionId = `orig-${randomUUID()}`
  const nowMs = Date.now()
  const renewedExpiresAt = nowMs + 365 * 24 * 60 * 60 * 1000
  const newerSignedDate = nowMs + 20_000
  const olderSignedDate = nowMs + 5_000

  // 先到达较新的 DID_RENEW
  const renewRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_RENEW',
      notificationUUID: randomUUID(),
      signedDate: newerSignedDate,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: `tx-new-${randomUUID()}`,
          expiresAtMs: renewedExpiresAt,
          appAccountToken,
          tierMode: 'paid',
        }),
      },
    }),
  })
  assert.equal(renewRes.status, 200)

  // 后到达更早 signedDate 的 EXPIRED
  const staleUuid = randomUUID()
  const staleRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'EXPIRED',
      notificationUUID: staleUuid,
      signedDate: olderSignedDate,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId,
          transactionId: `tx-old-${randomUUID()}`,
          expiresAtMs: nowMs - 60_000,
          appAccountToken,
          tierMode: 'paid',
        }),
      },
    }),
  })
  assert.equal(staleRes.status, 200)

  const [staleNotif] = await db
    .select()
    .from(appStoreNotifications)
    .where(eq(appStoreNotifications.notificationUuid, staleUuid))
  assert.equal(staleNotif.status, 'ignored_stale')

  let [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.expiresAt.getTime(), renewedExpiresAt)
  assert.equal((await getEntitlements(db, userId)).tier, 'pro')

  // REVOKE 携带有效 revocationDate，即使 signedDate 更早仍强制立即撤销
  const revokeUuid = randomUUID()
  const revokeRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'REVOKE',
      notificationUUID: revokeUuid,
      signedDate: olderSignedDate,
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: `mock-tx:${JSON.stringify({
          originalTransactionId,
          transactionId: `tx-rev-${randomUUID()}`,
          productId: YEARLY_PRODUCT_ID,
          expiresDate: renewedExpiresAt,
          revocationDate: olderSignedDate,
          revocationReason: 1,
          signedDate: olderSignedDate,
          appAccountToken,
        })}`,
      },
    }),
  })
  assert.equal(revokeRes.status, 200)

  ;[sub] = await db.select().from(subscriptions).where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'revoked')
  assert.ok(sub.revokedAt instanceof Date)
  assert.equal((await getEntitlements(db, userId)).tier, 'free')
})

test('未知账号通知记录 ignored_unknown_user 并返回 200 避免 Apple 重试', async () => {
  const unknownNotificationUuid = randomUUID()
  const res = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_RENEW',
      notificationUUID: unknownNotificationUuid,
      signedDate: Date.now(),
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId: `orig-unknown-${randomUUID()}`,
          transactionId: `tx-unknown-${randomUUID()}`,
          expiresAtMs: Date.now() + 3600_000,
          appAccountToken: randomUUID(),
          tierMode: 'paid',
        }),
      },
    }),
  })

  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { status: 'ok' })

  const [record] = await db
    .select()
    .from(appStoreNotifications)
    .where(eq(appStoreNotifications.notificationUuid, unknownNotificationUuid))
  assert.ok(record)
  assert.equal(record.status, 'ignored_unknown_user')
})

test('非法载荷与验签失败返回 400 INVALID_NOTIFICATION_PAYLOAD，日志不含 signedPayload 片段', async (t) => {
  const capturedLogs: string[] = []
  t.mock.method(console, 'log', (...args: unknown[]) => capturedLogs.push(args.join(' ')))
  t.mock.method(console, 'warn', (...args: unknown[]) => capturedLogs.push(args.join(' ')))
  t.mock.method(console, 'error', (...args: unknown[]) => capturedLogs.push(args.join(' ')))

  const secretJwsMarker = 'eyJhbGciOiJFUzI1NiJ9.SENSITIVE_SIGNED_PAYLOAD_SECRET.SIGNATURE_PART'

  // 1. 非法 JSON
  const badJsonRes = await postNotification('{bad-json')
  assert.equal(badJsonRes.status, 400)
  assert.equal(((await badJsonRes.json()) as { code: string }).code, 'INVALID_NOTIFICATION_PAYLOAD')

  // 2. 缺少 signedPayload
  const missingFieldRes = await postNotification({})
  assert.equal(missingFieldRes.status, 400)
  assert.equal(((await missingFieldRes.json()) as { code: string }).code, 'INVALID_NOTIFICATION_PAYLOAD')

  // 3. 验签失败
  const invalidSigRes = await postNotification({ signedPayload: secretJwsMarker })
  assert.equal(invalidSigRes.status, 400)
  assert.equal(((await invalidSigRes.json()) as { code: string }).code, 'INVALID_NOTIFICATION_PAYLOAD')

  // 4. 非 TEST 通知缺少 signedTransactionInfo
  const missingTxRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_RENEW',
      notificationUUID: randomUUID(),
      signedDate: Date.now(),
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
      },
    }),
  })
  assert.equal(missingTxRes.status, 400)
  assert.equal(((await missingTxRes.json()) as { code: string }).code, 'INVALID_NOTIFICATION_PAYLOAD')

  // 5. 内层 signedRenewalInfo 验签失败
  const badRenewalMarker = 'eyJhbGciOiJFUzI1NiJ9.SENSITIVE_RENEWAL_SECRET.SIG'
  const badRenewalRes = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'DID_RENEW',
      notificationUUID: randomUUID(),
      signedDate: Date.now(),
      version: '2.0',
      data: {
        environment: 'Sandbox',
        bundleId: BUNDLE_ID,
        signedTransactionInfo: buildMockTx({
          originalTransactionId: `orig-${randomUUID()}`,
          transactionId: `tx-${randomUUID()}`,
          expiresAtMs: Date.now() + 3600_000,
        }),
        signedRenewalInfo: badRenewalMarker,
      },
    }),
  })
  assert.equal(badRenewalRes.status, 400)
  assert.equal(((await badRenewalRes.json()) as { code: string }).code, 'INVALID_NOTIFICATION_PAYLOAD')

  const combinedLogs = capturedLogs.join('\n')
  assert.ok(combinedLogs.includes('apple_notification_rejected'))
  assert.doesNotMatch(combinedLogs, /SENSITIVE_SIGNED_PAYLOAD_SECRET/)
  assert.doesNotMatch(combinedLogs, /SENSITIVE_RENEWAL_SECRET/)
})

test('APPLE_BILLING_MODE=disabled 时 Webhook 返回 503 BILLING_UNAVAILABLE', async () => {
  process.env.APPLE_BILLING_MODE = 'disabled'
  const res = await postNotification({
    signedPayload: buildMockNotification({
      notificationType: 'TEST',
      notificationUUID: randomUUID(),
      signedDate: Date.now(),
      version: '2.0',
    }),
  })

  assert.equal(res.status, 503)
  assert.equal(((await res.json()) as { code: string }).code, 'BILLING_UNAVAILABLE')
})
