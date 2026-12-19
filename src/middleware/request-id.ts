/**
 * [INPUT]: 读取请求头 X-Request-Id 并校验合法字符集，防止日志注入。
 * [OUTPUT]: 生成或透传 requestId，写入 Hono Context、响应头 X-Request-Id 与异步日志上下文。
 * [POS]: HTTP 全链路追踪入口中间件，确保每条 API 日志与后续异步任务共用同一追踪标识。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { createMiddleware } from 'hono/factory'
import { runWithLogContext } from '../lib/logger.js'

const VALID_REQUEST_ID = /^[a-zA-Z0-9_-]{8,64}$/

export type RequestIdEnv = {
  Variables: {
    requestId: string
  }
}

export function resolveRequestId(rawHeader: string | undefined): string {
  const trimmed = rawHeader?.trim()
  if (trimmed && VALID_REQUEST_ID.test(trimmed)) return trimmed
  return randomUUID()
}

export function createRequestIdMiddleware() {
  return createMiddleware<RequestIdEnv>(async (c, next) => {
    const requestId = resolveRequestId(c.req.header('X-Request-Id'))
    c.set('requestId', requestId)
    c.header('X-Request-Id', requestId)
    await runWithLogContext({ requestId }, () => next())
  })
}
