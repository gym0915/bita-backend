/**
 * [INPUT]: 使用 Drizzle、prompt_invocations 和模型统计筛选条件。
 * [OUTPUT]: 按上海小时、任务类型和状态统计调用次数和总 Token 消耗。
 * [POS]: 为运营统计服务提供指定时间窗口的聚合数据。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, count, eq, gte, inArray, lt, sql } from 'drizzle-orm'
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
    return db
      .select({
        hour,
        jobType: sql<ModelType>`${calls.jobType}`,
        status: calls.status,
        calls: count(),
        totalTokens: sql<number>`coalesce(sum(${calls.totalTokens}), 0)`.mapWith(Number),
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
      .groupBy(hour, calls.jobType, calls.status)
  }
}
export type ModelAnalyticsRepository = ReturnType<typeof createModelAnalyticsRepository>
