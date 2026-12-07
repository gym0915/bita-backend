/**
 * [INPUT]: 使用认证业务校验 Bearer 令牌。
 * [OUTPUT]: 为受保护路由提供已验证的账号和会话。
 * [POS]: Hono 请求与认证业务的边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createMiddleware } from 'hono/factory'
import { AppError } from '../lib/errors.js'
import type { AuthService } from '../services/auth-service.js'

export type AuthEnv = { Variables: { auth: Awaited<ReturnType<AuthService['authenticate']>> } }

export function createAuthMiddleware(auth: AuthService) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const authorization = c.req.header('Authorization')
    if (!authorization) throw new AppError('TOKEN_MISSING')
    const match = /^Bearer ([^\s]+)$/i.exec(authorization)
    if (!match) throw new AppError('TOKEN_INVALID')
    c.set('auth', await auth.authenticate(match[1]))
    await next()
  })
}
