/**
 * [INPUT]: 使用会话鉴权中间件、计费服务。
 * [OUTPUT]: 导出 createTransactionRoutes，注册 POST /billing/apple/transactions 路由。
 * [POS]: API v1 客户端 StoreKit 2 交易同步和显式恢复 HTTP 边界，落库后返回最新权益快照且日志脱敏。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { z } from 'zod'
import type { createDatabase } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import type { AuthService } from '../services/auth-service.js'
import { syncTransaction } from '../services/billing-service.js'

const syncAppleTransactionSchema = z.object({
  restore: z.boolean().optional(),
  signedTransactionInfo: z.string().trim().min(1, 'signedTransactionInfo 不能为空'),
  signedRenewalInfo: z.string().trim().min(1, 'signedRenewalInfo 不能为空').optional(),
})

export function createTransactionRoutes(auth: AuthService, db: ReturnType<typeof createDatabase>['db']) {
  const routes = new Hono<AuthEnv>()

  routes.post('/billing/apple/transactions', createAuthMiddleware(auth), async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = syncAppleTransactionSchema.safeParse(body)
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', parsed.error.issues[0]?.message)
    }

    return c.json(await syncTransaction(db, c.var.auth.userId, parsed.data))
  })
  return routes
}
