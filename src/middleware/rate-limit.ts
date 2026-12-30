/**
 * [INPUT]: 依赖 @hono/node-server/conninfo 提取对端地址、统一日志器与错误响应构造器。
 * [OUTPUT]: 提供内存有界固定窗口限流器、防伪造客户端 IP 提取及 /api/v1 敏感接口限流中间件。
 * [POS]: 挂载于 /api/v1/* 与 /api/admin/v1/* 入口层，保护未认证登录/注销查询及高成本媒体/AI 路由免受暴力刷接口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context, MiddlewareHandler } from 'hono'
import { apiLogger, getLogContext } from '../lib/logger.js'
import { errorResponse } from './error-handler.js'

// =============================================================================
// 限流阈值常量与类型定义
// =============================================================================

export type RateLimitRule = {
  windowMs: number
  max: number
}

export const HTTP_RATE_LIMITS = {
  auth: { windowMs: 60_000, max: 30 },
  accountDeletion: { windowMs: 60_000, max: 10 },
  deletionStatus: { windowMs: 60_000, max: 60 },
  mediaUploads: { windowMs: 60_000, max: 120 },
  jobs: { windowMs: 60_000, max: 60 },
} as const satisfies Record<string, RateLimitRule>

export type HttpRateLimitBucket = keyof typeof HTTP_RATE_LIMITS
export type HttpRateLimits = Record<HttpRateLimitBucket, RateLimitRule>

const DEFAULT_MAX_ENTRIES = 10_000

// =============================================================================
// 内存有界固定窗口限流器
// =============================================================================

export type RateLimitDecision = {
  allowed: boolean
  remaining: number
  retryAfterSeconds: number
}

export function createRateLimiter({
  windowMs,
  max,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = Date.now,
}: {
  windowMs: number
  max: number
  maxEntries?: number
  now?: () => number
}) {
  const entries = new Map<string, { count: number; resetAt: number }>()

  function evictIfFull(currentTime: number) {
    if (entries.size < maxEntries) return
    for (const [key, entry] of entries) {
      if (entry.resetAt <= currentTime) entries.delete(key)
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined) break
      entries.delete(oldestKey)
    }
  }

  return {
    consume(key: string): RateLimitDecision {
      const currentTime = now()
      const existing = entries.get(key)
      if (!existing || existing.resetAt <= currentTime) {
        if (existing) entries.delete(key)
        evictIfFull(currentTime)
        entries.set(key, { count: 1, resetAt: currentTime + windowMs })
        return {
          allowed: true,
          remaining: Math.max(0, max - 1),
          retryAfterSeconds: 0,
        }
      }

      if (existing.count >= max) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - currentTime) / 1000)),
        }
      }

      existing.count += 1
      return {
        allowed: true,
        remaining: Math.max(0, max - existing.count),
        retryAfterSeconds: 0,
      }
    },
    size() {
      return entries.size
    },
  }
}

// =============================================================================
// 防伪造客户端 IP 提取与路由分桶
// =============================================================================

function isLoopbackAddress(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function readPeerAddress(c: Context): string | undefined {
  try {
    const address = getConnInfo(c).remote.address?.trim()
    return address || undefined
  } catch {
    return undefined
  }
}

export function extractClientIp(c: Context, options: { trustProxy?: boolean; peerAddress?: string } = {}): string {
  const trustProxy = options.trustProxy ?? true
  const peer = options.peerAddress ?? readPeerAddress(c)
  const canTrustProxyHeaders = trustProxy && (peer === undefined || isLoopbackAddress(peer))

  if (canTrustProxyHeaders) {
    const realIp = c.req.header('X-Real-IP')?.trim()
    if (realIp) return realIp

    const forwardedFor = c.req.header('X-Forwarded-For')
    if (forwardedFor) {
      // 取最右侧由本机反向代理追加的真实客户端跳点，防止客户端伪造最左侧头
      const parts = forwardedFor
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
      const rightmost = parts.at(-1)
      if (rightmost) return rightmost
    }
  }

  return peer ?? 'unknown'
}

export function resolveRateLimitBucket(method: string, path: string): HttpRateLimitBucket | null {
  if (
    method === 'POST' &&
    ((path.startsWith('/api/v1/auth/') && path !== '/api/v1/auth/logout') || path === '/api/admin/v1/auth/login')
  ) {
    return 'auth'
  }
  if (method === 'DELETE' && path === '/api/v1/me') {
    return 'accountDeletion'
  }
  if (method === 'GET' && path.startsWith('/api/v1/account-deletions/')) {
    return 'deletionStatus'
  }
  if (method === 'POST' && path === '/api/v1/media/uploads') {
    return 'mediaUploads'
  }
  if (method === 'POST' && path.startsWith('/api/v1/jobs/')) {
    return 'jobs'
  }
  return null
}

export function createApiRateLimitMiddleware({
  enabled = true,
  trustProxy = true,
  limits = HTTP_RATE_LIMITS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = Date.now,
}: {
  enabled?: boolean
  trustProxy?: boolean
  limits?: Partial<HttpRateLimits>
  maxEntries?: number
  now?: () => number
} = {}): MiddlewareHandler {
  if (!enabled) return async (_c, next) => next()

  const merged: HttpRateLimits = { ...HTTP_RATE_LIMITS, ...limits }
  const limiters: Record<HttpRateLimitBucket, ReturnType<typeof createRateLimiter>> = {
    auth: createRateLimiter({ ...merged.auth, maxEntries, now }),
    accountDeletion: createRateLimiter({ ...merged.accountDeletion, maxEntries, now }),
    deletionStatus: createRateLimiter({ ...merged.deletionStatus, maxEntries, now }),
    mediaUploads: createRateLimiter({ ...merged.mediaUploads, maxEntries, now }),
    jobs: createRateLimiter({ ...merged.jobs, maxEntries, now }),
  }

  return async (c, next) => {
    const bucket = resolveRateLimitBucket(c.req.method, c.req.path)
    if (!bucket) return next()

    const clientIp = extractClientIp(c, { trustProxy })
    const decision = limiters[bucket].consume(clientIp)
    if (!decision.allowed) {
      c.header('Retry-After', String(decision.retryAfterSeconds))
      const requestId =
        (c as unknown as { get(key: string): unknown }).get('requestId')?.toString() ?? getLogContext()?.requestId
      apiLogger.warn({
        event: 'http_rate_limited',
        requestId,
        bucket,
        method: c.req.method,
        retryAfterSeconds: decision.retryAfterSeconds,
      })
      return errorResponse(c, 'RATE_LIMITED')
    }

    return next()
  }
}
