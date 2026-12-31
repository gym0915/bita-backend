/**
 * [INPUT]: 使用会话鉴权中间件、数据库连接与额度查询服务。
 * [OUTPUT]: 注册 GET /usage 接口，返回当前自然月 AI 额度、活动券、试用态、免费开关与并发进度。
 * [POS]: 挂载于 /api/v1，工厂签名固定为 createUsageRoutes(auth, db)，支持可选超时收口与时钟注入。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { createDatabase } from '../db/client.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import type { AuthService } from '../services/auth-service.js'
import { getUsageSnapshot } from '../services/usage-service.js'

type Database = ReturnType<typeof createDatabase>['db']

export function createUsageRoutes(
  auth: AuthService,
  db: Database,
  options?: {
    now?: () => Date
    expireUserJobs?: (userId: string) => Promise<unknown>
  },
) {
  const routes = new Hono<AuthEnv>()
  const requireAuth = createAuthMiddleware(auth)

  routes.get('/usage', requireAuth, async (c) => {
    const userId = c.var.auth.userId
    await options?.expireUserJobs?.(userId)
    const snapshot = await getUsageSnapshot(db, userId, options?.now?.())
    return c.json(snapshot)
  })

  return routes
}
