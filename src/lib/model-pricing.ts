/**
 * [INPUT]: 使用模型名、峰谷标记和聚合 Token 数。
 * [OUTPUT]: 提供人民币预估费用与缓存节省金额。
 * [POS]: 模型统计服务的独立价目表与计价函数。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { ModelTokenDetails } from '../schemas/model-analytics.js'

// 每百万 Token 的人民币单价
const prices = new Map([
  [
    'deepseek-flash',
    {
      peak: { hit: 0.04, miss: 2, output: 8 },
      offPeak: { hit: 0.02, miss: 1, output: 4 },
    },
  ],
])

type Usage = Pick<ModelTokenDetails, 'inputTokens' | 'outputTokens' | 'cacheHitTokens' | 'cacheMissTokens'> & {
  model: string
  isPeak: boolean
}

export function estimateModelCost({
  model,
  isPeak,
  inputTokens,
  outputTokens,
  cacheHitTokens,
  cacheMissTokens,
}: Usage) {
  const rates = prices.get(model)
  if (!rates) return null
  const { hit, miss, output } = isPeak ? rates.peak : rates.offPeak
  const input =
    cacheHitTokens + cacheMissTokens > 0 ? cacheHitTokens * hit + cacheMissTokens * miss : inputTokens * miss
  return {
    estimatedCostCny: Number(((input + outputTokens * output) / 1_000_000).toFixed(6)),
    cacheSavedCny: cacheHitTokens > 0 ? Number(((cacheHitTokens * (miss - hit)) / 1_000_000).toFixed(6)) : null,
  }
}
