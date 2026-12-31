/**
 * [INPUT]: 依赖用户活跃仓储、统一日志器及 Asia/Shanghai 自然日时间工具。
 * [OUTPUT]: 提供永不阻塞业务的实时日活写入器、按自然日补齐的留存与回访统计聚合及分页用户列表服务。
 * [POS]: C 端登录/刷新/鉴权埋点与运营后台用户看板共用的业务服务层。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { apiLogger } from '../lib/logger.js'
import { formatShanghaiDateKey, shiftShanghaiDateKey } from '../lib/usage-config.js'
import type { UserActivityRepository } from '../repositories/user-activity-repository.js'
import type {
  AdminUserDailyStatsDto,
  AdminUserProviderFilter,
  AdminUserStatsResponseDto,
  AdminUsersListResponseDto,
  UserActivitySource,
} from '../schemas/admin.js'

export function createUserActivityService(repository: UserActivityRepository, options: { now?: () => Date } = {}) {
  const nowFn = options.now ?? (() => new Date())

  return {
    async recordActivity(userId: string, source: UserActivitySource, at?: Date): Promise<boolean> {
      const timestamp = at ?? nowFn()
      const activeDate = formatShanghaiDateKey(timestamp)
      try {
        await repository.upsertDailyActivity({ userId, activeDate, source, now: timestamp })
        return true
      } catch (error) {
        apiLogger.warn({
          event: 'user_activity_record_failed',
          userId,
          activeDate,
          source,
          errorName: error instanceof Error ? error.name : undefined,
        })
        return false
      }
    },

    async getUserStats(input: { days: number; provider: AdminUserProviderFilter }): Promise<AdminUserStatsResponseDto> {
      const today = formatShanghaiDateKey(nowFn())
      const yesterday = shiftShanghaiDateKey(today, -1)
      const seriesStartDate = shiftShanghaiDateKey(today, -(input.days - 1))
      const queryStartDate = shiftShanghaiDateKey(today, -Math.max(input.days - 1, 1))

      const raw = await repository.queryUserStatsData({
        startDate: queryStartDate,
        endDate: today,
        provider: input.provider,
      })

      const newUsersByDate = new Map(raw.dailyNewUsers.map((row) => [row.date, row.count]))
      const activityByDate = new Map(raw.dailyActivity.map((row) => [row.date, row]))

      const daily: AdminUserDailyStatsDto[] = []
      for (let offset = 0; offset < input.days; offset += 1) {
        const date = shiftShanghaiDateKey(seriesStartDate, offset)
        const act = activityByDate.get(date)
        daily.push({
          date,
          newUsers: newUsersByDate.get(date) ?? 0,
          returningUsers: act?.returningUsers ?? 0,
          dau: act?.dau ?? 0,
          d1RetainedFromPrevDay: act?.d1RetainedFromPrevDay ?? 0,
        })
      }

      const todayActivity = activityByDate.get(today)
      const todayNewUsers = newUsersByDate.get(today) ?? 0
      const todayReturningUsers = todayActivity?.returningUsers ?? 0
      const todayDau = todayActivity?.dau ?? 0
      const yesterdayNewUsers = newUsersByDate.get(yesterday) ?? 0
      const yesterdayD1RetainedUsers = todayActivity?.d1RetainedFromPrevDay ?? 0
      const yesterdayD1RetentionRate =
        yesterdayNewUsers > 0 ? Number((yesterdayD1RetainedUsers / yesterdayNewUsers).toFixed(4)) : 0

      return {
        timezone: 'Asia/Shanghai',
        summary: {
          totalUsers: raw.totalUsers,
          todayNewUsers,
          todayReturningUsers,
          todayDau,
          yesterdayNewUsers,
          yesterdayD1RetainedUsers,
          yesterdayD1RetentionRate,
        },
        daily,
      }
    },

    async listUsers(input: {
      page: number
      pageSize: number
      q: string
      provider: AdminUserProviderFilter
    }): Promise<AdminUsersListResponseDto> {
      const result = await repository.listUsers(input)
      return {
        page: input.page,
        pageSize: input.pageSize,
        total: result.total,
        items: result.items.map((item) => ({
          id: item.id,
          shortId: item.shortId,
          displayName: item.displayName,
          status: item.status,
          provider: item.provider,
          account: item.account,
          email: item.email,
          createdAt: item.createdAt.toISOString(),
          registeredDate: item.registeredDate,
          lastActiveDate: item.lastActiveDate,
          lastSeenAt: item.lastSeenAt?.toISOString() ?? null,
          activeDaysAfterRegister: item.activeDaysAfterRegister,
          returnedAfterRegister: item.activeDaysAfterRegister > 0,
        })),
      }
    },
  }
}

export type UserActivityService = ReturnType<typeof createUserActivityService>
