/**
 * [INPUT]: 使用 apns-client 分类与载荷构造工具及 push-dispatcher 退避计算。
 * [OUTPUT]: 验证 APNs 响应分类、脱敏载荷结构（无 badge）与指数退避间隔。
 * [POS]: 不依赖数据库的推送核心单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getPushConfig } from '../config.js'
import { buildApnsBody, classifyApnsResponse } from './apns-client.js'
import { getRetryDelayMs } from './push-dispatcher-service.js'

test('classifyApnsResponse 正确区分成功、永久失效 Token 与可重试错误', () => {
  assert.deepEqual(classifyApnsResponse(200, ''), { ok: true, status: 200 })

  const unregistered = classifyApnsResponse(410, 'Unregistered')
  assert.equal(unregistered.ok, false)
  if (!unregistered.ok) {
    assert.equal(unregistered.permanentInvalidToken, true)
    assert.equal(unregistered.retryable, false)
  }

  const badToken = classifyApnsResponse(400, 'BadDeviceToken')
  assert.equal(badToken.ok, false)
  if (!badToken.ok) {
    assert.equal(badToken.permanentInvalidToken, true)
    assert.equal(badToken.retryable, false)
  }

  const wrongTopic = classifyApnsResponse(400, 'DeviceTokenNotForTopic')
  assert.equal(wrongTopic.ok, false)
  if (!wrongTopic.ok) {
    assert.equal(wrongTopic.permanentInvalidToken, true)
    assert.equal(wrongTopic.retryable, false)
  }

  for (const status of [429, 500, 503, 0]) {
    const retryable = classifyApnsResponse(status, 'ServiceUnavailable')
    assert.equal(retryable.ok, false)
    if (!retryable.ok) {
      assert.equal(retryable.permanentInvalidToken, false)
      assert.equal(retryable.retryable, true)
    }
  }
})

test('buildApnsBody 生成脱敏载荷且不设置 badge 角标', () => {
  const raw = buildApnsBody({
    title: '食不食',
    body: '食谱已整理好，点击查看',
    route: {
      entityType: 'recipe',
      entityId: '11111111-1111-4111-8111-111111111111',
      jobId: '22222222-2222-4222-8222-222222222222',
    },
  })
  const parsed = JSON.parse(raw) as { aps: Record<string, unknown>; route: Record<string, unknown> }
  assert.deepEqual(parsed.aps, {
    alert: { title: '食不食', body: '食谱已整理好，点击查看' },
    sound: 'default',
  })
  assert.equal('badge' in parsed.aps, false)
  assert.equal(parsed.route.entityType, 'recipe')
})

test('getRetryDelayMs 按 10s -> 30s -> 120s 指数退避', () => {
  assert.equal(getRetryDelayMs(1), 10_000)
  assert.equal(getRetryDelayMs(2), 30_000)
  assert.equal(getRetryDelayMs(3), 120_000)
  assert.equal(getRetryDelayMs(4), 120_000)
})

test('getPushConfig 在生产环境禁止 PUSH_MODE=mock，非生产环境允许 mock', () => {
  assert.throws(() => getPushConfig({ PUSH_MODE: 'mock' }), /PUSH_MODE/)
  assert.throws(() => getPushConfig({ NODE_ENV: 'production', PUSH_MODE: 'mock' }), /PUSH_MODE/)
  assert.deepEqual(getPushConfig({ NODE_ENV: 'development', PUSH_MODE: 'mock' }), {
    mode: 'mock',
    pollIntervalMs: 2000,
  })
  assert.deepEqual(getPushConfig({ NODE_ENV: 'production', PUSH_MODE: 'disabled' }), { mode: 'disabled' })
})
