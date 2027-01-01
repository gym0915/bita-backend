/**
 * [INPUT]: 使用模型价目表、上海日期工具、模型统计查询和仓储分组计数。
 * [OUTPUT]: 提供预估费用、缓存节省金额、调用次数、Token 明细与缓存命中率摘要、全天小时分布和用餐时段分布。
 * [POS]: 为运营统计路由计算自然日窗口、补零和排名。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { estimateModelCost } from '../lib/model-pricing.js'
import { formatShanghaiDateKey, shiftShanghaiDateKey } from '../lib/usage-config.js'
import type { ModelAnalyticsRepository } from '../repositories/model-analytics-repository.js'
import { type ModelQuery, type ModelTokenDetails, type ModelType, modelTypes } from '../schemas/model-analytics.js'

const periods = [
  ['dawn', '凌晨', 0, 6],
  ['breakfast', '早餐', 6, 10],
  ['lunch', '午餐', 10, 14],
  ['afternoon', '下午', 14, 17],
  ['dinner', '晚餐', 17, 21],
  ['night', '夜间', 21, 24],
] as const
const clock = (hour: number) => `${String(hour).padStart(2, '0')}:00`
const rate = (n: number, total: number) => (total ? Number((n / total).toFixed(4)) : null)

function bucket() {
  return {
    total: 0,
    succeeded: 0,
    failed: 0,
    byType: Object.fromEntries(modelTypes.map((type) => [type, 0])) as Record<ModelType, number>,
  }
}

function tokenBucket() {
  return {
    ...bucket(),
    estimatedCostCny: null as number | null,
    cacheSavedCny: null as number | null,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
  }
}

function tokenDetails(data: ReturnType<typeof tokenBucket>): ModelTokenDetails {
  const { inputTokens, outputTokens, reasoningTokens, cacheHitTokens, cacheMissTokens } = data
  return {
    estimatedCostCny: data.estimatedCostCny,
    cacheSavedCny: data.cacheSavedCny,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheHitRate: rate(cacheHitTokens, cacheHitTokens + cacheMissTokens),
  }
}

export function createModelAnalyticsService(query: ModelAnalyticsRepository, now = () => new Date()) {
  return async ({ range, status, jobTypes }: ModelQuery) => {
    const today = formatShanghaiDateKey(now())
    const midnight = (offset: number) => `${shiftShanghaiDateKey(today, offset)}T00:00:00+08:00`
    const startAt = midnight({ today: 0, yesterday: -1, '7d': -6, '30d': -29 }[range])
    const endAt = midnight(range === 'yesterday' ? 0 : 1)
    const rows = await query({ startAt, endAt, status, jobTypes })
    function aggregate<T extends ReturnType<typeof bucket>>(
      metric: 'calls' | 'totalTokens',
      createBucket: () => T,
      addDetails?: (target: T, row: (typeof rows)[number]) => void,
    ) {
      const overall = createBucket()
      const hours = Array.from({ length: 24 }, createBucket)
      const groups = periods.map(([key, label, start, end]) => ({ key, label, start, end, data: createBucket() }))
      for (const row of rows) {
        const group = groups.find(({ start, end }) => row.hour >= start && row.hour < end)
        for (const target of [overall, hours[row.hour], group?.data]) {
          if (!target) throw new RangeError('无效的上海小时')
          target.total += row[metric]
          target[row.status] += row[metric]
          target.byType[row.jobType] += row[metric]
          addDetails?.(target, row)
        }
      }
      function stats(data: T, start: number, end: number) {
        return {
          ...data,
          rangeLabel: `${clock(start)} - ${clock(end)}`,
          ratio: rate(data.total, overall.total) ?? 0,
        }
      }
      const hourly = hours.map((data, hour) => ({ hour, label: clock(hour), ...stats(data, hour, hour + 1) }))
      const peak = overall.total ? hourly.reduce((a, b) => (a.total >= b.total ? a : b)) : null
      const top = overall.total ? modelTypes.reduce((a, b) => (overall.byType[a] >= overall.byType[b] ? a : b)) : null
      return {
        overall,
        peak,
        top,
        hourly,
        periods: groups.map(({ key, label, start, end, data }) => ({ key, label, ...stats(data, start, end) })),
      }
    }
    const calls = aggregate('calls', bucket)
    const tokens = aggregate('totalTokens', tokenBucket, (target, row) => {
      const cost = estimateModelCost(row)
      if (cost) {
        target.estimatedCostCny = Number(((target.estimatedCostCny ?? 0) + cost.estimatedCostCny).toFixed(6))
        if (cost.cacheSavedCny !== null) {
          target.cacheSavedCny = Number(((target.cacheSavedCny ?? 0) + cost.cacheSavedCny).toFixed(6))
        }
      }
      target.inputTokens += row.inputTokens
      target.outputTokens += row.outputTokens
      target.reasoningTokens += row.reasoningTokens
      target.cacheHitTokens += row.cacheHitTokens
      target.cacheMissTokens += row.cacheMissTokens
    })
    const { overall, peak, top } = calls
    function withSuccessRate<T extends ReturnType<typeof bucket>>(item: T) {
      return { ...item, successRate: rate(item.succeeded, item.total) }
    }
    return {
      timezone: 'Asia/Shanghai',
      range,
      startAt,
      endAt,
      summary: {
        totalCalls: overall.total,
        succeededCalls: overall.succeeded,
        failedCalls: overall.failed,
        successRate: rate(overall.succeeded, overall.total),
        peakHour: peak?.hour ?? null,
        peakHourLabel: peak?.rangeLabel ?? null,
        peakHourCalls: peak?.total ?? 0,
        topJobType: top,
        topJobTypeCalls: top ? overall.byType[top] : 0,
      },
      hourly: calls.hourly.map(withSuccessRate),
      periods: calls.periods.map(withSuccessRate),
      tokens: {
        summary: {
          ...tokenDetails(tokens.overall),
          totalTokens: tokens.overall.total,
          succeededTokens: tokens.overall.succeeded,
          failedTokens: tokens.overall.failed,
          peakHour: tokens.peak?.hour ?? null,
          peakHourLabel: tokens.peak?.rangeLabel ?? null,
          peakHourTokens: tokens.peak?.total ?? 0,
          topJobType: tokens.top,
          topJobTypeTokens: tokens.top ? tokens.overall.byType[tokens.top] : 0,
        },
        hourly: tokens.hourly.map((item) => ({ ...item, ...tokenDetails(item) })),
        periods: tokens.periods.map((item) => ({ ...item, ...tokenDetails(item) })),
      },
    }
  }
}
export type ModelAnalyticsService = ReturnType<typeof createModelAnalyticsService>
