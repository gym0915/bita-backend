/**
 * [INPUT]: 使用 Drizzle、prompt_invocations 和模型统计筛选条件。
 * [OUTPUT]: 按模型、峰谷、缓存明细可用性、上海小时、任务类型和状态统计调用次数、Token 明细和缓存用量。
 * [POS]: 为运营统计服务提供指定时间窗口的聚合数据。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, count, eq, gte, inArray, lt, type SQLWrapper, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { promptInvocations as calls } from '../db/schema.js'
import type { ModelQuery, ModelType } from '../schemas/model-analytics.js'

export function createModelAnalyticsRepository(db: ReturnType<typeof createDatabase>['db']) {
  return async ({
    startAt,
    endAt,
    status,
    jobTypes,
  }: Omit<ModelQuery, 'range'> & { startAt: string; endAt: string }) => {
    const hour = sql<number>`extract(hour from ${calls.createdAt} at time zone 'Asia/Shanghai')::int`
    const isPeak = sql<boolean>`extract(isodow from ${calls.createdAt} at time zone 'Asia/Shanghai') between 1 and 5
      and ${hour} in (9,10,11,14,15,16,17)`
    const hasCacheUsage = sql`coalesce(${calls.cacheHitTokens}, 0) + coalesce(${calls.cacheMissTokens}, 0) > 0`
    const sumTokens = (column: SQLWrapper) => sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number)
    return db
      .select({
        hour,
        model: calls.model,
        isPeak,
        jobType: sql<ModelType>`${calls.jobType}`,
        status: calls.status,
        calls: count(),
        totalTokens: sumTokens(calls.totalTokens),
        inputTokens: sumTokens(calls.inputTokens),
        outputTokens: sumTokens(calls.outputTokens),
        reasoningTokens: sumTokens(calls.reasoningTokens),
        cacheHitTokens: sumTokens(calls.cacheHitTokens),
        cacheMissTokens: sumTokens(calls.cacheMissTokens),
      })
      .from(calls)
      .where(
        and(
          gte(calls.createdAt, new Date(startAt)),
          lt(calls.createdAt, new Date(endAt)),
          inArray(calls.jobType, jobTypes),
          status === 'all' ? undefined : eq(calls.status, status),
        ),
      )
      .groupBy(hour, calls.model, isPeak, hasCacheUsage, calls.jobType, calls.status)
  }
}
export type ModelAnalyticsRepository = ReturnType<typeof createModelAnalyticsRepository>
