/**
 * [INPUT]: 使用上海时区订阅周期计算。
 * [OUTPUT]: 验证权益版本、月卡、年卡、试用及宽限期的周期边界。
 * [POS]: 订阅额度的时间边界单测。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectEntitlementVersion, subscriptionCycle } from './subscription-cycle.js'

test('年卡月末以原始购买时间为锚点，宽限期沿用第十二期', () => {
  for (const [year, end] of [
    [2027, 28],
    [2028, 29],
  ] as const) {
    const start = new Date(Date.UTC(year, 0, 30, 17))
    const expiry = new Date(Date.UTC(year + 1, 0, 30, 17))
    const feb = new Date(Date.UTC(year, 1, end - 1, 17))
    const march = new Date(Date.UTC(year, 2, 30, 17))
    const cycle = (now: Date) => subscriptionCycle(start, expiry, true, now)
    assert.equal(+cycle(new Date(+feb - 1)).end, +feb)
    assert.equal(+cycle(feb).end, +march)
    assert.equal(cycle(march).index, 2)
    assert.equal(cycle(expiry).index, 11)
  }
})
test('单次试用与月卡跨月不重置', () => {
  const expiry = new Date('2027-02-04T00:00Z')
  assert.equal(+subscriptionCycle(null, expiry, false, new Date('2027-02-01T00:00Z')).end, +expiry)
  assert.throws(() => subscriptionCycle(null, expiry, true, new Date('2027-02-01T00:00Z')))
})

test('订阅版本以交易购买时间为准，版本重叠或缺失拒绝发放', () => {
  const start = new Date('2027-01-01T00:00Z')
  const next = new Date('2027-02-01T00:00Z')
  const versions = [
    { version: 'v1', from: start, until: next, units: 300 },
    { version: 'v2', from: next, until: null, units: 200 },
  ]
  assert.equal(selectEntitlementVersion(start, versions).units, 300)
  assert.equal(selectEntitlementVersion(next, versions).units, 200)
  assert.throws(() => selectEntitlementVersion(new Date(0), versions))
  assert.throws(() => selectEntitlementVersion(start, [...versions, ...versions]))
})
