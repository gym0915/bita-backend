/**
 * [INPUT]: 使用 Zod 请求规则、认证中间件和认证业务。
 * [OUTPUT]: 注册 Apple 与开发登录、接管、刷新、退出和当前账号接口。
 * [POS]: API v1 认证路由入口，开发登录和旧接管别名受配置开关控制。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { type Context, Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import { appleLoginSchema, devLoginSchema, opaqueTokenSchema, refreshSchema, takeoverSchema } from '../schemas/auth.js'
import type { AuthService } from '../services/auth-service.js'

async function readBody<T>(c: Context, schema: ZodType<T>) {
  const body: unknown = await c.req.json().catch(() => undefined)
  const result = schema.safeParse(body)
  if (!result.success) throw new AppError('VALIDATION_ERROR')
  return result.data
}

export function createAuthRoutes(auth: AuthService, devAuthEnabled: boolean) {
  const routes = new Hono<AuthEnv>()
  const requireAuth = createAuthMiddleware(auth)
  async function takeover(c: Context<AuthEnv>) {
    const input = await readBody(c, takeoverSchema)
    if (!opaqueTokenSchema.safeParse(input.takeoverToken).success) throw new AppError('TAKEOVER_TOKEN_INVALID')
    return c.json(await auth.confirmTakeover(input))
  }
  routes.post('/auth/takeover', takeover)
  routes.post('/auth/apple', async (c) => {
    if (!auth.appleEnabled) throw new AppError('APPLE_AUTH_UNAVAILABLE')
    const result = await auth.appleLogin(await readBody(c, appleLoginSchema))
    return c.json(result, 'code' in result ? 409 : 200)
  })
  if (devAuthEnabled) {
    routes.post('/auth/dev-login', async (c) => {
      const input = await readBody(c, devLoginSchema)
      const result = await auth.devLogin(input)
      return c.json(result, 'code' in result ? 409 : 200)
    })
    routes.post('/auth/dev-login/takeover', takeover)
  }
  routes.post('/auth/refresh', async (c) => {
    const { refreshToken } = await readBody(c, refreshSchema)
    if (!opaqueTokenSchema.safeParse(refreshToken).success) throw new AppError('INVALID_REFRESH_TOKEN')
    return c.json(await auth.refresh(refreshToken))
  })
  routes.post('/auth/logout', requireAuth, async (c) => {
    const { userId, sessionId } = c.var.auth
    return c.json(await auth.logout(userId, sessionId))
  })
  routes.get('/me', requireAuth, (c) => c.json(c.var.auth))
  return routes
}
