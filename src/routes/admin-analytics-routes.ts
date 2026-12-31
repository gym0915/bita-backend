/**
 * [INPUT]: 使用管理员会话中间件、模型统计查询契约和统计服务。
 * [OUTPUT]: 注册 GET /analytics/model-invocations。
 * [POS]: 运营后台模型统计的 HTTP 入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { AppError } from '../lib/errors.js'
import { type AdminAuthEnv, createAdminAuthMiddleware } from '../middleware/admin-auth-middleware.js'
import { modelQuery } from '../schemas/model-analytics.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'
import type { ModelAnalyticsService } from '../services/model-analytics-service.js'

export function createAdminAnalyticsRoutes(auth: AdminAuthService, analytics: ModelAnalyticsService) {
  const routes = new Hono<AdminAuthEnv>()
  const requireAdminAuth = createAdminAuthMiddleware(auth)
  routes.get('/analytics/model-invocations', requireAdminAuth, async (c) => {
    const query = modelQuery.safeParse(c.req.query())
    if (!query.success) throw new AppError('VALIDATION_ERROR')
    return c.json(await analytics(query.data))
  })
  return routes
}
