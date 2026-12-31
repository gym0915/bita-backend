/**
 * [INPUT]: 使用上海日期工具、模型统计查询和仓储分组计数。
 * [OUTPUT]: 提供调用次数和 Token 消耗摘要、全天小时分布和用餐时段分布。
 * [POS]: 为运营统计路由计算自然日窗口、补零和排名。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { formatShanghaiDateKey, shiftShanghaiDateKey } from '../lib/usage-config.js'
import type { ModelAnalyticsRepository } from '../repositories/model-analytics-repository.js'
import { type ModelQuery, type ModelType, modelTypes } from '../schemas/model-analytics.js'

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

export function createModelAnalyticsService(query: ModelAnalyticsRepository, now = () => new Date()) {
  return async ({ range, status, jobTypes }: ModelQuery) => {
    const today = formatShanghaiDateKey(now())
    const midnight = (offset: number) => `${shiftShanghaiDateKey(today, offset)}T00:00:00+08:00`
    const startAt = midnight({ today: 0, yesterday: -1, '7d': -6, '30d': -29 }[range])
    const endAt = midnight(range === 'yesterday' ? 0 : 1)
    const rows = await query({ startAt, endAt, status, jobTypes })
    function aggregate(metric: 'calls' | 'totalTokens') {
      const overall = bucket()
      const hours = Array.from({ length: 24 }, bucket)
      const groups = periods.map(([key, label, start, end]) => ({ key, label, start, end, data: bucket() }))
      for (const row of rows) {
        const group = groups.find(({ start, end }) => row.hour >= start && row.hour < end)
        for (const target of [overall, hours[row.hour], group?.data]) {
          if (!target) throw new RangeError('无效的上海小时')
          target.total += row[metric]
          target[row.status] += row[metric]
          target.byType[row.jobType] += row[metric]
        }
      }
      function stats(data: ReturnType<typeof bucket>, start: number, end: number) {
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
    const calls = aggregate('calls')
    const tokens = aggregate('totalTokens')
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
          totalTokens: tokens.overall.total,
          succeededTokens: tokens.overall.succeeded,
          failedTokens: tokens.overall.failed,
          peakHour: tokens.peak?.hour ?? null,
          peakHourLabel: tokens.peak?.rangeLabel ?? null,
          peakHourTokens: tokens.peak?.total ?? 0,
          topJobType: tokens.top,
          topJobTypeTokens: tokens.top ? tokens.overall.byType[tokens.top] : 0,
        },
        hourly: tokens.hourly,
        periods: tokens.periods,
      },
    }
  }
}
export type ModelAnalyticsService = ReturnType<typeof createModelAnalyticsService>
