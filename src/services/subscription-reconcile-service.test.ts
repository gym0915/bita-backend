/**
 * [INPUT]: 使用 bita_test 数据库、模拟 Apple Server API 客户端、计时器与临时 P-256 .p8 密钥。
 * [OUTPUT]: 验证通知丢失对账自愈、临期扫描过滤、错误隔离、.p8 私钥加载与脱敏、周期调度停机及 CLI 参数执行。
 * [POS]: Story 9.2 对账服务、周期调度与手动对账脚本的单元与集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import { Status } from '@apple/app-store-server-library'
import { eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getBillingConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import { appStoreTransactions, subscriptions, users } from '../db/schema.js'
import { parseReconcileCliArgs, runReconcileCli } from '../scripts/reconcile.js'
import { getEntitlements } from './entitlement-service.js'
import {
  createAppleSubscriptionStatusClient,
  createMockAppleSubscriptionStatusClient,
  createSubscriptionReconcileService,
  loadAppStorePrivateKey,
  startSubscriptionReconcile,
} from './subscription-reconcile-service.js'

const YEARLY_PRODUCT_ID = 'com.guqinghua.bita.pro.yearly'
const BUNDLE_ID = 'com.guqinghua.bita'

const savedEnv = {
  NODE_ENV: process.env.NODE_ENV,
  APPLE_BILLING_MODE: process.env.APPLE_BILLING_MODE,
  APPLE_BILLING_ENVIRONMENT: process.env.APPLE_BILLING_ENVIRONMENT,
  APPLE_ALLOWED_AUDIENCES: process.env.APPLE_ALLOWED_AUDIENCES,
  APPLE_SUBSCRIPTION_PRODUCT_IDS: process.env.APPLE_SUBSCRIPTION_PRODUCT_IDS,
  APPLE_APP_STORE_ISSUER_ID: process.env.APPLE_APP_STORE_ISSUER_ID,
  APPLE_APP_STORE_KEY_ID: process.env.APPLE_APP_STORE_KEY_ID,
  APPLE_APP_STORE_PRIVATE_KEY: process.env.APPLE_APP_STORE_PRIVATE_KEY,
}

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']
const createdUserIds: string[] = []

function buildMockTx({
  originalTransactionId,
  transactionId,
  productId = YEARLY_PRODUCT_ID,
  expiresAtMs,
  appAccountToken,
  signedAt,
  tierMode = 'paid',
}: {
  originalTransactionId: string
  transactionId: string
  productId?: string
  expiresAtMs: number
  appAccountToken?: string
  signedAt?: number
  tierMode?: 'trial' | 'paid'
}): string {
  const parts = ['mock-tx', originalTransactionId, transactionId, productId, String(expiresAtMs)]
  if (appAccountToken !== undefined) {
    parts.push(appAccountToken, tierMode)
  } else {
    parts.push('', tierMode)
  }
  if (signedAt !== undefined) parts.push(String(signedAt))
  return parts.join(':')
}

function buildMockRenewal(payload: Record<string, unknown>): string {
  return `mock-renewal:${JSON.stringify(payload)}`
}

async function createUserAccount() {
  const userId = randomUUID()
  const appAccountToken = randomUUID()
  await db.insert(users).values({
    id: userId,
    appAccountToken,
    displayName: `reconcile_test_${userId.slice(0, 8)}`,
  })
  createdUserIds.push(userId)
  return { userId, appAccountToken }
}

async function cleanupTestData() {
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

  const baseUrl = new URL(process.env.TEST_DATABASE_URL ?? '')
  assert.equal(baseUrl.pathname, '/bita_test')
  database = createDatabase(baseUrl.toString())
  db = database.db
  await migrate(db, { migrationsFolder: 'drizzle' })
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

test('通知丢失自愈：库中订阅已过期但 Apple 侧已续订，对账后恢复 active、最新到期时间与 Pro 权益', async () => {
  const { userId, appAccountToken } = await createUserAccount()
  const originalTransactionId = `orig-lost-${randomUUID()}`
  const oldTxId = `tx-old-${randomUUID()}`
  const renewedTxId = `tx-renewed-${randomUUID()}`
  const now = new Date()
  const staleExpiresAt = new Date(now.getTime() - 15 * 60 * 1000)
  const renewedExpiresAtMs = now.getTime() + 365 * 24 * 60 * 60 * 1000

  // 模拟通知丢失：库中仍停留在已过期的试用订阅
  await db.insert(subscriptions).values({
    userId,
    provider: 'apple',
    environment: 'sandbox',
    originalTransactionId,
    latestTransactionId: oldTxId,
    productId: YEARLY_PRODUCT_ID,
    status: 'active',
    isTrial: true,
    autoRenewStatus: true,
    expiresAt: staleExpiresAt,
    lastSignedDate: new Date(now.getTime() - 24 * 60 * 60 * 1000),
  })

  // 对账前因 expiresAt 已过期，权益应降级为 free
  assert.equal((await getEntitlements(db, userId, now)).tier, 'free')

  const mockClient = createMockAppleSubscriptionStatusClient(async (txId) => {
    assert.equal(txId, originalTransactionId)
    return {
      environment: 'Sandbox',
      bundleId: BUNDLE_ID,
      data: [
        {
          subscriptionGroupIdentifier: 'group-1',
          lastTransactions: [
            {
              originalTransactionId,
              status: Status.ACTIVE,
              signedTransactionInfo: buildMockTx({
                originalTransactionId,
                transactionId: renewedTxId,
                signedAt: now.getTime(),
                expiresAtMs: renewedExpiresAtMs,
                appAccountToken,
                tierMode: 'paid',
              }),
              signedRenewalInfo: buildMockRenewal({
                originalTransactionId,
                productId: YEARLY_PRODUCT_ID,
                autoRenewStatus: 1,
                environment: 'Sandbox',
                signedDate: now.getTime(),
              }),
            },
          ],
        },
      ],
    }
  })

  const service = createSubscriptionReconcileService(db, mockClient)
  const batch = await service.reconcileDueSubscriptions({ now })
  assert.deepEqual(batch, { scanned: 1, succeeded: 1, failed: 0 })

  const [updated] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(updated.status, 'active')
  assert.equal(updated.isTrial, false)
  assert.equal(updated.latestTransactionId, renewedTxId)
  assert.equal(updated.expiresAt.getTime(), renewedExpiresAtMs)

  const entitlements = await getEntitlements(db, userId, now)
  assert.equal(entitlements.tier, 'pro')
  assert.equal(entitlements.isTrial, false)
  assert.equal(entitlements.limits.monthlyAiQuota, 300)
})

test('定时扫描仅处理 active/grace_period/billing_retry 且 expires_at <= now + 1h 的记录，并隔离单条错误', async (t) => {
  const capturedLogs: string[] = []
  t.mock.method(console, 'log', (...args: unknown[]) => capturedLogs.push(args.join(' ')))
  t.mock.method(console, 'warn', (...args: unknown[]) => capturedLogs.push(args.join(' ')))

  const userA = await createUserAccount()
  const userB = await createUserAccount()
  const now = new Date()
  const signedAt = new Date(now.getTime() - 3600_000)

  const dueActiveId = `orig-due-active-${randomUUID()}`
  const dueGraceId = `orig-due-grace-${randomUUID()}`
  const dueRetryFailId = `orig-due-retry-fail-${randomUUID()}`
  const farFutureId = `orig-far-future-${randomUUID()}`
  const alreadyExpiredId = `orig-already-expired-${randomUUID()}`
  const revokedId = `orig-revoked-${randomUUID()}`

  await db.insert(subscriptions).values([
    {
      userId: userA.userId,
      provider: 'apple',
      environment: 'sandbox',
      originalTransactionId: dueActiveId,
      latestTransactionId: `tx-${randomUUID()}`,
      productId: YEARLY_PRODUCT_ID,
      status: 'active',
      expiresAt: new Date(now.getTime() + 30 * 60 * 1000),
      lastSignedDate: signedAt,
    },
    {
      userId: userA.userId,
      provider: 'apple',
      environment: 'sandbox',
      originalTransactionId: dueGraceId,
      latestTransactionId: `tx-${randomUUID()}`,
      productId: YEARLY_PRODUCT_ID,
      status: 'grace_period',
      expiresAt: new Date(now.getTime() - 5 * 60 * 1000),
      gracePeriodExpiresAt: new Date(now.getTime() + 2 * 24 * 3600_000),
      lastSignedDate: signedAt,
    },
    {
      userId: userB.userId,
      provider: 'apple',
      environment: 'sandbox',
      originalTransactionId: dueRetryFailId,
      latestTransactionId: `tx-${randomUUID()}`,
      productId: YEARLY_PRODUCT_ID,
      status: 'billing_retry',
      expiresAt: new Date(now.getTime() - 60 * 60 * 1000),
      lastSignedDate: signedAt,
    },
    {
      userId: userB.userId,
      provider: 'apple',
      environment: 'sandbox',
      originalTransactionId: farFutureId,
      latestTransactionId: `tx-${randomUUID()}`,
      productId: YEARLY_PRODUCT_ID,
      status: 'active',
      expiresAt: new Date(now.getTime() + 3 * 60 * 60 * 1000),
      lastSignedDate: signedAt,
    },
    {
      userId: userB.userId,
      provider: 'apple',
      environment: 'sandbox',
      originalTransactionId: alreadyExpiredId,
      latestTransactionId: `tx-${randomUUID()}`,
      productId: YEARLY_PRODUCT_ID,
      status: 'expired',
      expiresAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
      lastSignedDate: signedAt,
    },
    {
      userId: userB.userId,
      provider: 'apple',
      environment: 'sandbox',
      originalTransactionId: revokedId,
      latestTransactionId: `tx-${randomUUID()}`,
      productId: YEARLY_PRODUCT_ID,
      status: 'revoked',
      expiresAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
      revokedAt: signedAt,
      lastSignedDate: signedAt,
    },
  ])

  const calledIds: string[] = []
  const mockClient = createMockAppleSubscriptionStatusClient(async (originalTransactionId) => {
    calledIds.push(originalTransactionId)
    if (originalTransactionId === dueRetryFailId) {
      throw new Error('UPSTREAM_TIMEOUT_WITH_PRIVATE_KEY_-----BEGIN PRIVATE KEY-----SECRET')
    }
    return {
      environment: 'Sandbox',
      bundleId: BUNDLE_ID,
      data: [
        {
          subscriptionGroupIdentifier: 'group-1',
          lastTransactions: [
            {
              originalTransactionId,
              status: Status.ACTIVE,
              signedTransactionInfo: buildMockTx({
                originalTransactionId,
                transactionId: `tx-sync-${randomUUID()}`,
                expiresAtMs: now.getTime() + 30 * 24 * 3600_000,
                appAccountToken: userA.appAccountToken,
                tierMode: 'paid',
              }),
            },
          ],
        },
      ],
    }
  })

  const service = createSubscriptionReconcileService(db, mockClient, { batchSize: 2 })
  const summary = await service.reconcileDueSubscriptions({ now })

  assert.deepEqual(summary, { scanned: 3, succeeded: 2, failed: 1 })
  assert.deepEqual(calledIds.sort(), [dueActiveId, dueGraceId, dueRetryFailId].sort())

  const combinedLogs = capturedLogs.join('\n')
  assert.ok(combinedLogs.includes('subscription_reconcile_item_failed'))
  assert.doesNotMatch(combinedLogs, /BEGIN PRIVATE KEY/)
})

test('CLI 参数解析与手动单条/按 userId 对账入口', async () => {
  const { userId, appAccountToken } = await createUserAccount()
  const originalTransactionId = `orig-cli-${randomUUID()}`
  const renewedTxId = `tx-cli-renew-${randomUUID()}`
  const now = new Date()
  const renewedExpiresAtMs = now.getTime() + 90 * 24 * 3600_000

  assert.deepEqual(parseReconcileCliArgs(['--original-transaction-id', originalTransactionId]), {
    mode: 'originalTransactionId',
    originalTransactionId,
  })
  assert.deepEqual(parseReconcileCliArgs(['--user-id', userId]), {
    mode: 'userId',
    userId,
  })
  assert.deepEqual(parseReconcileCliArgs(['--due']), { mode: 'due' })
  assert.throws(() => parseReconcileCliArgs([]), /请指定且仅指定一个参数/)
  assert.throws(
    () => parseReconcileCliArgs(['--original-transaction-id', 'abc', '--user-id', userId]),
    /请指定且仅指定一个参数/,
  )
  assert.throws(() => parseReconcileCliArgs(['--user-id', 'not-a-uuid']), /合法 UUID/)

  await db.insert(subscriptions).values({
    userId,
    provider: 'apple',
    environment: 'sandbox',
    originalTransactionId,
    latestTransactionId: `tx-init-${randomUUID()}`,
    productId: YEARLY_PRODUCT_ID,
    status: 'billing_retry',
    expiresAt: new Date(now.getTime() - 3600_000),
    lastSignedDate: new Date(now.getTime() - 7200_000),
  })

  const mockClient = createMockAppleSubscriptionStatusClient(async (txId) => ({
    environment: 'Sandbox',
    bundleId: BUNDLE_ID,
    data: [
      {
        subscriptionGroupIdentifier: 'group-1',
        lastTransactions: [
          {
            originalTransactionId: txId,
            status: Status.ACTIVE,
            signedTransactionInfo: buildMockTx({
              originalTransactionId: txId,
              transactionId: renewedTxId,
              expiresAtMs: renewedExpiresAtMs,
              appAccountToken,
              tierMode: 'paid',
            }),
          },
        ],
      },
    ],
  }))

  const byTxResult = await runReconcileCli(['--original-transaction-id', originalTransactionId], {
    db,
    client: mockClient,
  })
  assert.equal('updated' in byTxResult && byTxResult.updated, true)

  const byUserResult = await runReconcileCli(['--user-id', userId], {
    db,
    client: mockClient,
  })
  assert.equal('scanned' in byUserResult && byUserResult.scanned, 1)
  assert.equal('succeeded' in byUserResult && byUserResult.succeeded, 1)

  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))
  assert.equal(sub.status, 'active')
  assert.equal(sub.latestTransactionId, renewedTxId)
})

test('.p8 私钥支持原文与路径读取，非法密钥报错脱敏不泄露原文', () => {
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const escapedInlinePem = privateKey.replace(/\n/g, '\\n')

  assert.equal(loadAppStorePrivateKey(privateKey), privateKey)
  assert.equal(loadAppStorePrivateKey(escapedInlinePem), privateKey)
  assert.equal(
    loadAppStorePrivateKey('/fake/AuthKey_TEST.p8', () => privateKey),
    privateKey,
  )

  assert.throws(
    () => loadAppStorePrivateKey('-----BEGIN PRIVATE KEY-----\nINVALID_SECRET_BODY\n-----END PRIVATE KEY-----'),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes('APPLE_APP_STORE_PRIVATE_KEY') &&
      !error.message.includes('INVALID_SECRET_BODY'),
  )
  assert.throws(
    () =>
      loadAppStorePrivateKey('/missing/key.p8', () => {
        throw new Error('ENOENT')
      }),
    /APPLE_APP_STORE_PRIVATE_KEY/,
  )

  const appleConfig = getBillingConfig({
    NODE_ENV: 'test',
    APPLE_BILLING_MODE: 'apple',
    APPLE_BILLING_ENVIRONMENT: 'sandbox',
    APPLE_ALLOWED_AUDIENCES: BUNDLE_ID,
    APPLE_APP_STORE_ISSUER_ID: 'issuer-123',
    APPLE_APP_STORE_KEY_ID: 'KEY1234567',
    APPLE_APP_STORE_PRIVATE_KEY: privateKey,
  })
  const realClient = createAppleSubscriptionStatusClient(appleConfig)
  assert.ok(realClient)
})

test('startSubscriptionReconcile 启动即运行、不重叠，停机取消信号并等待在途批次结束', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  let capturedSignal: AbortSignal | undefined
  const runBatch = t.mock.fn(async (signal: AbortSignal) => {
    capturedSignal = signal
    await pending
  })

  const stop = startSubscriptionReconcile(runBatch, 100)
  await Promise.resolve()
  assert.equal(runBatch.mock.callCount(), 1)
  t.mock.timers.tick(300)
  assert.equal(runBatch.mock.callCount(), 1)

  let stopped = false
  const stopping = stop().then(() => {
    stopped = true
  })
  assert.equal(capturedSignal?.aborted, true)
  await Promise.resolve()
  assert.equal(stopped, false)

  finish()
  await stopping
  assert.equal(stopped, true)

  t.mock.timers.tick(300)
  assert.equal(runBatch.mock.callCount(), 1)
})
