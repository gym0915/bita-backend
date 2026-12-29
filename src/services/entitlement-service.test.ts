/**
 * [INPUT]: 使用订阅配置和结构化日志脱敏函数。
 * [OUTPUT]: 验证生产验签配置、额度边界和日志脱敏。
 * [POS]: 订阅服务的离线测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getBillingConfig } from '../config.js'
import { redactLogValue } from '../lib/logger.js'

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
