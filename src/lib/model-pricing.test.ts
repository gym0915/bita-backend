/**
 * [INPUT]: 使用模型计价函数与固定 Token 样本。
 * [OUTPUT]: 验证峰谷价格、缓存节省、历史输入和未定价模型。
 * [POS]: 独立价目表的单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateModelCost } from './model-pricing.js'

const usage = {
  model: 'deepseek-flash',
  isPeak: true,
  inputTokens: 1500,
  cacheHitTokens: 1000,
  cacheMissTokens: 500,
  outputTokens: 100,
}
test('高峰和空闲时段分别计算输入、输出与缓存节省', () => {
  assert.deepEqual(estimateModelCost(usage), { estimatedCostCny: 0.00184, cacheSavedCny: 0.00196 })
  assert.deepEqual(estimateModelCost({ ...usage, isPeak: false }), {
    estimatedCostCny: 0.00092,
    cacheSavedCny: 0.00098,
  })
})
test('历史输入按未命中计费，未定价模型不计费', () => {
  assert.deepEqual(estimateModelCost({ ...usage, cacheHitTokens: 0, cacheMissTokens: 0 }), {
    estimatedCostCny: 0.0038,
    cacheSavedCny: null,
  })
  assert.equal(estimateModelCost({ ...usage, model: 'unpriced-model' }), null)
})
