/**
 * [INPUT]: 使用管理员鉴权中间件、用户统计与列表查询契约及用户活跃服务。
 * [OUTPUT]: 注册 GET /users/stats 和 GET /users 运营后台用户看板接口。
 * [POS]: 挂载于 /api/admin/v1 入口，提供实时自然日统计与分页用户查询。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AdminAuthEnv, createAdminAuthMiddleware } from '../middleware/admin-auth-middleware.js'
import { adminUserStatsQuerySchema, adminUsersListQuerySchema } from '../schemas/admin.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'
import type { UserActivityService } from '../services/user-activity-service.js'

function validate<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new AppError('VALIDATION_ERROR')
  return result.data
}

export function createAdminUserRoutes(adminAuth: AdminAuthService, userActivity: UserActivityService) {
  const routes = new Hono<AdminAuthEnv>()
  const requireAdminAuth = createAdminAuthMiddleware(adminAuth)

  routes.get('/users/stats', requireAdminAuth, async (c) => {
    const query = validate(adminUserStatsQuerySchema, {
      days: c.req.query('days'),
      provider: c.req.query('provider'),
    })
    return c.json(await userActivity.getUserStats(query))
  })

  routes.get('/users', requireAdminAuth, async (c) => {
    const query = validate(adminUsersListQuerySchema, {
      page: c.req.query('page'),
      pageSize: c.req.query('pageSize'),
      q: c.req.query('q'),
      provider: c.req.query('provider'),
    })
    return c.json(await userActivity.listUsers(query))
  })

  return routes
}
