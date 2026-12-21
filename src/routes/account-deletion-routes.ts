/**
 * [INPUT]: 使用会话鉴权中间件、账号注销校验契约与账号注销服务。
 * [OUTPUT]: 注册 DELETE /me 与 GET /account-deletions/:id 路由。
 * [POS]: API v1 账号注销与进度查询的 HTTP 边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import { accountDeletionIdParamSchema, deleteAccountBodySchema } from '../schemas/account-deletion.js'
import type { AccountDeletionService } from '../services/account-deletion-service.js'
import type { AuthService } from '../services/auth-service.js'

export function createAccountDeletionRoutes(auth: AuthService, accountDeletion: AccountDeletionService) {
  const routes = new Hono<AuthEnv>()

  routes.delete('/me', createAuthMiddleware(auth), async (c) => {
    const rawText = await c.req.text()
    let rawBody: unknown = {}
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText)
      } catch {
        throw new AppError('VALIDATION_ERROR')
      }
    }
    const parsed = deleteAccountBodySchema.safeParse(rawBody)
    if (!parsed.success) throw new AppError('VALIDATION_ERROR')
    const result = await accountDeletion.requestDeletion(c.var.auth.userId, parsed.data)
    return c.json(result, 202)
  })

  routes.get('/account-deletions/:id', async (c) => {
    const parsedId = accountDeletionIdParamSchema.safeParse(c.req.param('id'))
    if (!parsedId.success) throw new AppError('VALIDATION_ERROR', parsedId.error.issues[0]?.message)
    const statusToken = c.req.header('X-Deletion-Status-Token')
    return c.json(await accountDeletion.getDeletionStatus(parsedId.data, statusToken))
  })

  return routes
}
