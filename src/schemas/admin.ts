/**
 * [INPUT]: 使用 Zod 校验管理员登录、建号及用户统计与列表查询参数。
 * [OUTPUT]: 提供管理员会话 Cookie 名称、活跃来源枚举、用户统计与列表 DTO 及请求校验规则。
 * [POS]: 运营后台路由、服务、仓储与 CLI 脚本共用的校验契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const ADMIN_SESSION_COOKIE_NAME = 'bita_admin_session'

export const USER_ACTIVITY_SOURCES = ['login', 'refresh', 'api'] as const
export type UserActivitySource = (typeof USER_ACTIVITY_SOURCES)[number]

export const ADMIN_USER_PROVIDER_FILTERS = ['all', 'apple', 'dev_password'] as const
export type AdminUserProviderFilter = (typeof ADMIN_USER_PROVIDER_FILTERS)[number]

export const adminUsernameSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9._-]{3,64}$/, '用户名仅支持 3-64 位字母、数字、点、下划线和短横线')

export const adminPasswordSchema = z.string().min(8).max(128)
export const adminDisplayNameSchema = z.string().trim().min(1).max(64)

export const adminLoginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
})

export const adminCreateUserSchema = z.object({
  username: adminUsernameSchema,
  password: adminPasswordSchema,
  displayName: adminDisplayNameSchema,
})

const positiveIntQuery = (fallback: number, min: number, max: number) =>
  z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    z.coerce.number().int().min(min).max(max).default(fallback),
  )

export const adminUserStatsQuerySchema = z.object({
  days: positiveIntQuery(14, 1, 90),
  provider: z.preprocess(
    (value) => (value === undefined || value === '' ? 'all' : value),
    z.enum(ADMIN_USER_PROVIDER_FILTERS),
  ),
})

export const adminUsersListQuerySchema = z.object({
  page: positiveIntQuery(1, 1, 10000),
  pageSize: positiveIntQuery(20, 1, 100),
  q: z.preprocess((value) => (typeof value === 'string' ? value.trim() : ''), z.string().max(120)),
  provider: z.preprocess(
    (value) => (value === undefined || value === '' ? 'all' : value),
    z.enum(ADMIN_USER_PROVIDER_FILTERS),
  ),
})

export type AdminProfileDto = {
  id: string
  username: string
  displayName: string
  lastLoginAt: string | null
}

export type AdminUserDailyStatsDto = {
  date: string
  newUsers: number
  returningUsers: number
  dau: number
  d1RetainedFromPrevDay: number
}

export type AdminUserStatsResponseDto = {
  timezone: 'Asia/Shanghai'
  summary: {
    totalUsers: number
    todayNewUsers: number
    todayReturningUsers: number
    todayDau: number
    yesterdayNewUsers: number
    yesterdayD1RetainedUsers: number
    yesterdayD1RetentionRate: number
  }
  daily: AdminUserDailyStatsDto[]
}

export type AdminUserListItemDto = {
  id: string
  shortId: string
  displayName: string
  status: string
  provider: string | null
  account: string | null
  email: string | null
  createdAt: string
  registeredDate: string
  lastActiveDate: string | null
  lastSeenAt: string | null
  activeDaysAfterRegister: number
  returnedAfterRegister: boolean
}

export type AdminUsersListResponseDto = {
  page: number
  pageSize: number
  total: number
  items: AdminUserListItemDto[]
}
