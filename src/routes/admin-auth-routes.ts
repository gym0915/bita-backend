/**
 * [INPUT]: 使用 hono/cookie、管理员请求契约、管理员鉴权中间件和管理员认证服务。
 * [OUTPUT]: 注册 POST /auth/login、POST /auth/logout 和 GET /auth/me 运营后台认证接口。
 * [POS]: 挂载于 /api/admin/v1 入口，负责 HttpOnly Cookie 写入、清除与当前管理员资料返回。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { AppError } from '../lib/errors.js'
import { type AdminAuthEnv, createAdminAuthMiddleware } from '../middleware/admin-auth-middleware.js'
import { ADMIN_SESSION_COOKIE_NAME, adminLoginSchema } from '../schemas/admin.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'

export function createAdminAuthRoutes(
  adminAuth: AdminAuthService,
  options: { cookieSecure: boolean; sessionTtlSeconds?: number },
) {
  const routes = new Hono<AdminAuthEnv>()
  const requireAdminAuth = createAdminAuthMiddleware(adminAuth)
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'Lax' as const,
    path: '/',
    secure: options.cookieSecure,
  }

  routes.post('/auth/login', async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const parsed = adminLoginSchema.safeParse(body)
    if (!parsed.success) throw new AppError('VALIDATION_ERROR')

    const result = await adminAuth.login(parsed.data)
    setCookie(c, ADMIN_SESSION_COOKIE_NAME, result.sessionToken, {
      ...cookieOptions,
      maxAge: options.sessionTtlSeconds ?? adminAuth.sessionTtlSeconds,
    })
    return c.json({ admin: result.admin })
  })

  routes.post('/auth/logout', async (c) => {
    const token = getCookie(c, ADMIN_SESSION_COOKIE_NAME)
    await adminAuth.logout(token)
    deleteCookie(c, ADMIN_SESSION_COOKIE_NAME, cookieOptions)
    return c.json({ ok: true })
  })

  routes.get('/auth/me', requireAdminAuth, (c) => {
    const { id, username, displayName, lastLoginAt } = c.var.admin
    return c.json({ admin: { id, username, displayName, lastLoginAt } })
  })

  return routes
}
