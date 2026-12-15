/**
 * [INPUT]: 使用会话鉴权、同步请求契约和同步服务。
 * [OUTPUT]: 注册增量推送、增量拉取、首屏引导和历史回填接口。
 * [POS]: 先鉴权，再校验批次和查询参数。仅使用会话提供的账号 ID。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import {
  syncBootstrapQuerySchema,
  syncMealBackfillQuerySchema,
  syncPullQuerySchema,
  syncPushRequestSchema,
  syncRecipeBackfillQuerySchema,
} from '../schemas/sync.js'
import type { AuthService } from '../services/auth-service.js'
import type { createSyncService } from '../services/sync-service.js'

function validate<T>(schema: ZodType<T>, input: unknown) {
  const result = schema.safeParse(input, { error: () => '同步请求参数无效' })
  if (!result.success) throw new AppError('VALIDATION_ERROR', result.error.issues[0]?.message)
  return result.data
}

export function createSyncRoutes(auth: AuthService, sync: ReturnType<typeof createSyncService>) {
  const routes = new Hono<AuthEnv>()
  const requireAuth = createAuthMiddleware(auth)

  routes.post('/sync/push', requireAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(syncPushRequestSchema, body)
    return c.json(await sync.push(c.var.auth.userId, input))
  })
  routes.get('/sync/pull', requireAuth, async (c) => {
    const options = validate(syncPullQuerySchema, c.req.query())
    return c.json(await sync.pull(c.var.auth.userId, options))
  })
  routes.get('/sync/bootstrap', requireAuth, async (c) => {
    const options = validate(syncBootstrapQuerySchema, c.req.query())
    return c.json(await sync.bootstrap(c.var.auth.userId, options))
  })
  routes.get('/sync/backfill/meals', requireAuth, async (c) => {
    const options = validate(syncMealBackfillQuerySchema, c.req.query())
    return c.json(await sync.backfillMeals(c.var.auth.userId, options))
  })
  routes.get('/sync/backfill/recipes', requireAuth, async (c) => {
    const options = validate(syncRecipeBackfillQuerySchema, c.req.query())
    return c.json(await sync.backfillRecipes(c.var.auth.userId, options))
  })
  return routes
}
