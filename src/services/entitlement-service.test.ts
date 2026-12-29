/**
 * [INPUT]: 使用测试数据库、订阅配置和结构化日志脱敏函数。
 * [OUTPUT]: 验证生产验签配置、额度边界和日志脱敏。
 * [POS]: 订阅服务的配置与数据库测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { getBillingConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import { subscriptions, users } from '../db/schema.js'
import { redactLogValue } from '../lib/logger.js'
import { getEntitlements } from './entitlement-service.js'

test('生产拒绝模拟交易及缺少应用编号的生产验签', () => {
  assert.throws(() => getBillingConfig({ APPLE_BILLING_MODE: 'mock' }))
  assert.throws(() => getBillingConfig({ APPLE_BILLING_MODE: 'apple' }))
  assert.equal(getBillingConfig({ NODE_ENV: 'test', APPLE_BILLING_MODE: 'mock' }).APPLE_BILLING_ENVIRONMENT, 'sandbox')
})
test('免费额度支持零值，拒绝负数与错误开关', () => {
  assert.equal(getBillingConfig({ FREE_MONTHLY_AI_QUOTA: '0' }).FREE_MONTHLY_AI_QUOTA, 0)
  assert.throws(() => getBillingConfig({ FREE_MONTHLY_AI_QUOTA: '-1' }))
  assert.throws(() => getBillingConfig({ FREE_AI_ENABLED: 'off' }))
})
test('嵌套交易、通知和私钥脱敏', () => {
  for (const key of [
    'signedTransactionInfo',
    'signedPayload',
    'signedRenewalInfo',
    'APPLE_APP_STORE_PRIVATE_KEY',
    'appAccountToken',
  ]) {
    assert.doesNotMatch(JSON.stringify(redactLogValue({ data: { [key]: 'sensitive' } })), /sensitive/)
  }
})

test('订阅按环境隔离，宽限期截止后立即降级，撤销记录不覆盖有效权益', async () => {
  const url = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  assert.equal(url?.pathname, '/bita_test')
  const { pool, db } = createDatabase(String(url))
  const id = randomUUID()
  try {
    await db.insert(users).values({ id, displayName: '权益测试' })
    const environment = getBillingConfig().APPLE_BILLING_ENVIRONMENT
    const now = new Date('2026-12-31T15:59:59Z')
    const deadline = new Date(now.getTime() + 1000)
    const common = {
      userId: id,
      provider: 'apple',
      productId: getBillingConfig().APPLE_SUBSCRIPTION_PRODUCT_IDS[0] as string,
      environment,
      lastSignedDate: now,
    }
    for (const row of [
      { status: 'active', environment: environment === 'sandbox' ? 'production' : 'sandbox', expiresAt: deadline },
      { status: 'revoked', expiresAt: deadline, revokedAt: now },
      { status: 'grace_period', expiresAt: now, gracePeriodExpiresAt: deadline, isTrial: true },
    ]) {
      await db
        .insert(subscriptions)
        .values({ ...common, ...row, originalTransactionId: randomUUID(), latestTransactionId: randomUUID() })
    }
    const active = await getEntitlements(db, id, now)
    assert.equal(active.tier, 'pro')
    assert.equal(active.isTrial, true)
    assert.equal(active.status, 'grace_period')
    const expired = await getEntitlements(db, id, deadline)
    assert.equal(expired.tier, 'free')
    assert.equal(expired.appAccountToken, active.appAccountToken)
    assert.equal(expired.isTrial, false)
  } finally {
    await db.delete(users).where(eq(users.id, id))
    await pool.end()
  }
})
