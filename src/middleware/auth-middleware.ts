/**
 * [INPUT]: 使用认证业务校验 Bearer 令牌与上海自然日计算工具。
 * [OUTPUT]: 为受保护路由提供已验证的账号和会话，并以进程内轻量 Map 当日去重异步上报 API 活跃。
 * [POS]: Hono 请求与认证业务的边界。同一 AuthService 实例的多个路由共享同一去重表。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createMiddleware } from 'hono/factory'
import { AppError } from '../lib/errors.js'
import { formatShanghaiDateKey } from '../lib/usage-config.js'
import type { AuthService } from '../services/auth-service.js'

export type AuthEnv = { Variables: { auth: Awaited<ReturnType<AuthService['authenticate']>> } }

const DEFAULT_MAX_TRACKED_USERS = 50_000
const sharedSeenDatesByAuth = new WeakMap<object, Map<string, string>>()

function getSharedSeenDates(auth: AuthService): Map<string, string> {
  let map = sharedSeenDatesByAuth.get(auth)
  if (!map) {
    map = new Map<string, string>()
    sharedSeenDatesByAuth.set(auth, map)
  }
  return map
}

export function createAuthMiddleware(
  auth: AuthService,
  options: {
    seenActivityDates?: Map<string, string>
    now?: () => Date
    maxTrackedUsers?: number
  } = {},
) {
  const seenDates = options.seenActivityDates ?? getSharedSeenDates(auth)
  const nowFn = options.now ?? (() => new Date())
  const maxTrackedUsers = options.maxTrackedUsers ?? DEFAULT_MAX_TRACKED_USERS

  return createMiddleware<AuthEnv>(async (c, next) => {
    const authorization = c.req.header('Authorization')
    if (!authorization) throw new AppError('TOKEN_MISSING')
    const match = /^Bearer ([^\s]+)$/i.exec(authorization)
    if (!match) throw new AppError('TOKEN_INVALID')
    const session = await auth.authenticate(match[1])
    c.set('auth', session)

    if (typeof auth.recordApiActivity === 'function') {
      const activeDate = formatShanghaiDateKey(nowFn())
      if (seenDates.get(session.userId) !== activeDate) {
        if (seenDates.size >= maxTrackedUsers) seenDates.clear()
        seenDates.set(session.userId, activeDate)
        void Promise.resolve(auth.recordApiActivity(session.userId))
          .then((recorded) => {
            if (recorded === false && seenDates.get(session.userId) === activeDate) {
              seenDates.delete(session.userId)
            }
          })
          .catch(() => {
            if (seenDates.get(session.userId) === activeDate) {
              seenDates.delete(session.userId)
            }
          })
      }
    }

    await next()
  })
}
