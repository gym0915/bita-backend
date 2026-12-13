/**
 * [INPUT]: 使用会话鉴权、食记 ID 与食记服务。
 * [OUTPUT]: 注册食记营养重置接口。
 * [POS]: 使用会话账号调用重置业务。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import type { AuthService } from '../services/auth-service.js'
import type { createMealService } from '../services/meal-service.js'

const mealIdSchema = z.uuid('食记 ID 必须是有效的 UUID').transform((id) => id.toLowerCase())

export function createMealRoutes(auth: AuthService, meals: ReturnType<typeof createMealService>) {
  const routes = new Hono<AuthEnv>()
  routes.post('/meals/:id/reset', createAuthMiddleware(auth), async (c) => {
    const id = mealIdSchema.safeParse(c.req.param('id'))
    if (!id.success) throw new AppError('VALIDATION_ERROR', id.error.issues[0]?.message)
    return c.json(await meals.resetNutrition(c.var.auth.userId, id.data))
  })
  return routes
}
