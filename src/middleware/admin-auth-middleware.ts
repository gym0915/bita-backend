/**
 * [INPUT]: 使用 hono/cookie 读取管理员会话 Cookie，调用管理员认证服务核验会话。
 * [OUTPUT]: 为运营后台受保护路由注入已校验的管理员上下文。
 * [POS]: Hono 运营后台接口与管理员认证服务的边界中间件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { ADMIN_SESSION_COOKIE_NAME } from '../schemas/admin.js'
import type { AdminAuthService, AuthenticatedAdmin } from '../services/admin-auth-service.js'

export type AdminAuthEnv = { Variables: { admin: AuthenticatedAdmin } }

export function createAdminAuthMiddleware(adminAuth: AdminAuthService) {
  return createMiddleware<AdminAuthEnv>(async (c, next) => {
    const token = getCookie(c, ADMIN_SESSION_COOKIE_NAME)
    c.set('admin', await adminAuth.authenticate(token))
    await next()
  })
}
