/**
 * [INPUT]: 依赖 Hono 内置 bodyLimit 中间件与统一错误响应构造器。
 * [OUTPUT]: 提供 HTTP 请求体体积上限常量表、路径上限解析及 API 统一请求体限额中间件。
 * [POS]: 挂载于 /api/v1/* 入口层，在 JSON 反序列化之前拦截超大请求体，防止小内存容器 OOM。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { errorResponse } from './error-handler.js'

// =============================================================================
// 请求体体积上限常量
// =============================================================================

export const HTTP_BODY_LIMITS = {
  defaultBytes: 64 * 1024,
  jobsBytes: 256 * 1024,
  syncBytes: 5 * 1024 * 1024,
} as const

export type HttpBodyLimits = {
  defaultBytes: number
  jobsBytes: number
  syncBytes: number
}

// =============================================================================
// 路径级限额解析与中间件
// =============================================================================

export function resolveBodyLimitBytes(path: string, limits: HttpBodyLimits = HTTP_BODY_LIMITS): number {
  if (path.startsWith('/api/v1/sync/') || path === '/api/v1/sync') return limits.syncBytes
  if (path.startsWith('/api/v1/jobs/') || path === '/api/v1/jobs') return limits.jobsBytes
  return limits.defaultBytes
}

function createSingleLimitHandler(maxSize: number): MiddlewareHandler {
  return bodyLimit({
    maxSize,
    onError: (c) => errorResponse(c, 'PAYLOAD_TOO_LARGE'),
  })
}

export function createApiBodyLimitMiddleware(limits: HttpBodyLimits = HTTP_BODY_LIMITS): MiddlewareHandler {
  const defaultHandler = createSingleLimitHandler(limits.defaultBytes)
  const jobsHandler = createSingleLimitHandler(limits.jobsBytes)
  const syncHandler = createSingleLimitHandler(limits.syncBytes)

  return async (c, next) => {
    const rawContentLength = c.req.header('Content-Length')
    if (rawContentLength !== undefined && !/^\d+$/.test(rawContentLength.trim())) {
      return errorResponse(c, 'VALIDATION_ERROR')
    }

    const limitBytes = resolveBodyLimitBytes(c.req.path, limits)
    if (limitBytes === limits.syncBytes) return syncHandler(c, next)
    if (limitBytes === limits.jobsBytes) return jobsHandler(c, next)
    return defaultHandler(c, next)
  }
}
