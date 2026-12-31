/**
 * [INPUT]: 使用 Drizzle 连接、users/user_identities/user_daily_activity 表与上海日期工具。
 * [OUTPUT]: 提供用户每日活跃幂等写入、自然日聚合统计查询和分页用户列表查询仓储接口。
 * [POS]: C 端活跃埋点与运营后台用户统计共用的 PostgreSQL 数据访问层。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { userDailyActivity } from '../db/schema.js'
import { shiftShanghaiDateKey } from '../lib/usage-config.js'
import type { AdminUserProviderFilter, UserActivitySource } from '../schemas/admin.js'

type Database = ReturnType<typeof createDatabase>['db']

export type DailyNewUsersRow = {
  date: string
  count: number
}

export type DailyActivityAggregateRow = {
  date: string
  dau: number
  returningUsers: number
  d1RetainedFromPrevDay: number
}

export type UserStatsRawData = {
  totalUsers: number
  dailyNewUsers: DailyNewUsersRow[]
  dailyActivity: DailyActivityAggregateRow[]
}

export type AdminUserListRow = {
  id: string
  shortId: string
  displayName: string
  status: string
  provider: string | null
  account: string | null
  email: string | null
  createdAt: Date
  registeredDate: string
  lastActiveDate: string | null
  lastSeenAt: Date | null
  activeDaysAfterRegister: number
}

export interface UserActivityRepository {
  upsertDailyActivity(input: {
    userId: string
    activeDate: string
    source: UserActivitySource
    now: Date
  }): Promise<void>
  queryUserStatsData(input: {
    startDate: string
    endDate: string
    provider: AdminUserProviderFilter
  }): Promise<UserStatsRawData>
  listUsers(input: {
    page: number
    pageSize: number
    q: string
    provider: AdminUserProviderFilter
  }): Promise<{ total: number; items: AdminUserListRow[] }>
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&')
}

function buildProviderFilterSql(provider: AdminUserProviderFilter) {
  if (provider === 'all') return sql`TRUE`
  return sql`EXISTS (SELECT 1 FROM user_identities ui_filter WHERE ui_filter.user_id = u.id AND ui_filter.provider = ${provider})`
}

export function createUserActivityRepository(db: Database): UserActivityRepository {
  return {
    async upsertDailyActivity({ userId, activeDate, source, now }) {
      await db
        .insert(userDailyActivity)
        .values({
          userId,
          activeDate,
          firstSeenAt: now,
          lastSeenAt: now,
          lastSource: source,
        })
        .onConflictDoUpdate({
          target: [userDailyActivity.userId, userDailyActivity.activeDate],
          set: {
            lastSeenAt: now,
            lastSource: sql`excluded.last_source`,
          },
        })
    },

    async queryUserStatsData({ startDate, endDate, provider }) {
      const providerClause = buildProviderFilterSql(provider)
      const rangeStart = new Date(`${startDate}T00:00:00+08:00`)
      const rangeEndExclusive = new Date(`${shiftShanghaiDateKey(endDate, 1)}T00:00:00+08:00`)

      const [totalResult, newUsersResult, activityResult] = await Promise.all([
        db.execute<{ total: number }>(sql`
          SELECT COUNT(*)::int AS total
          FROM users u
          WHERE ${providerClause}
        `),
        db.execute<{ date: string; count: number }>(sql`
          SELECT
            to_char(u.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS date,
            COUNT(*)::int AS count
          FROM users u
          WHERE u.created_at >= ${rangeStart}
            AND u.created_at < ${rangeEndExclusive}
            AND ${providerClause}
          GROUP BY 1
          ORDER BY 1 ASC
        `),
        db.execute<{
          date: string
          dau: number
          returning_users: number
          d1_retained_from_prev_day: number
        }>(sql`
          SELECT
            uda.active_date AS date,
            COUNT(DISTINCT uda.user_id)::int AS dau,
            COUNT(DISTINCT CASE
              WHEN uda.active_date::date > (u.created_at AT TIME ZONE 'Asia/Shanghai')::date
              THEN uda.user_id
            END)::int AS returning_users,
            COUNT(DISTINCT CASE
              WHEN (u.created_at AT TIME ZONE 'Asia/Shanghai')::date = (uda.active_date::date - 1)
              THEN uda.user_id
            END)::int AS d1_retained_from_prev_day
          FROM user_daily_activity uda
          INNER JOIN users u ON u.id = uda.user_id
          WHERE uda.active_date >= ${startDate}
            AND uda.active_date <= ${endDate}
            AND ${providerClause}
          GROUP BY uda.active_date
          ORDER BY uda.active_date ASC
        `),
      ])

      return {
        totalUsers: Number(totalResult.rows[0]?.total ?? 0),
        dailyNewUsers: newUsersResult.rows.map((row) => ({
          date: row.date,
          count: Number(row.count),
        })),
        dailyActivity: activityResult.rows.map((row) => ({
          date: row.date,
          dau: Number(row.dau),
          returningUsers: Number(row.returning_users),
          d1RetainedFromPrevDay: Number(row.d1_retained_from_prev_day),
        })),
      }
    },

    async listUsers({ page, pageSize, q, provider }) {
      const providerClause = buildProviderFilterSql(provider)
      const searchPattern = q ? `%${escapeIlikePattern(q)}%` : null
      const searchClause = searchPattern
        ? sql`(
            u.short_id = ${q}
            OR u.display_name ILIKE ${searchPattern} ESCAPE '\\'
            OR COALESCE(ui.email, '') ILIKE ${searchPattern} ESCAPE '\\'
            OR COALESCE(ui.provider_subject, '') ILIKE ${searchPattern} ESCAPE '\\'
            OR u.id::text ILIKE ${searchPattern} ESCAPE '\\'
          )`
        : sql`TRUE`

      const offset = (page - 1) * pageSize

      const [countResult, itemsResult] = await Promise.all([
        db.execute<{ total: number }>(sql`
          SELECT COUNT(*)::int AS total
          FROM users u
          LEFT JOIN LATERAL (
            SELECT provider, provider_subject, email
            FROM user_identities
            WHERE user_id = u.id
            ORDER BY created_at ASC
            LIMIT 1
          ) ui ON true
          WHERE ${providerClause}
            AND ${searchClause}
        `),
        db.execute<{
          id: string
          short_id: string
          display_name: string
          status: string
          provider: string | null
          account: string | null
          email: string | null
          created_at: Date | string
          registered_date: string
          last_active_date: string | null
          last_seen_at: Date | string | null
          active_days_after_register: number
        }>(sql`
          SELECT
            u.id,
            u.short_id,
            u.display_name,
            u.status,
            ui.provider,
            CASE WHEN ui.provider = 'dev_password' THEN ui.provider_subject ELSE NULL END AS account,
            ui.email,
            u.created_at,
            to_char(u.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS registered_date,
            act.last_active_date,
            act.last_seen_at,
            COALESCE(act.active_days_after_register, 0)::int AS active_days_after_register
          FROM users u
          LEFT JOIN LATERAL (
            SELECT provider, provider_subject, email
            FROM user_identities
            WHERE user_id = u.id
            ORDER BY created_at ASC
            LIMIT 1
          ) ui ON true
          LEFT JOIN LATERAL (
            SELECT
              MAX(uda.active_date) AS last_active_date,
              MAX(uda.last_seen_at) AS last_seen_at,
              COUNT(*) FILTER (
                WHERE uda.active_date::date > (u.created_at AT TIME ZONE 'Asia/Shanghai')::date
              )::int AS active_days_after_register
            FROM user_daily_activity uda
            WHERE uda.user_id = u.id
          ) act ON true
          WHERE ${providerClause}
            AND ${searchClause}
          ORDER BY u.created_at DESC, u.id DESC
          LIMIT ${pageSize}
          OFFSET ${offset}
        `),
      ])

      return {
        total: Number(countResult.rows[0]?.total ?? 0),
        items: itemsResult.rows.map((row) => ({
          id: row.id,
          shortId: row.short_id,
          displayName: row.display_name,
          status: row.status,
          provider: row.provider,
          account: row.account,
          email: row.email,
          createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
          registeredDate: row.registered_date,
          lastActiveDate: row.last_active_date,
          lastSeenAt:
            row.last_seen_at === null
              ? null
              : row.last_seen_at instanceof Date
                ? row.last_seen_at
                : new Date(row.last_seen_at),
          activeDaysAfterRegister: Number(row.active_days_after_register),
        })),
      }
    },
  }
}
