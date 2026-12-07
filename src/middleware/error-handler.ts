/**
 * [INPUT]: 使用业务错误码和固定提示。
 * [OUTPUT]: 返回统一 JSON 错误响应。
 * [POS]: 拦截 HTTP 异常，避免将请求和数据库细节写入输出。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { Context, ErrorHandler } from 'hono'
import { AppError, errors } from '../lib/errors.js'

export function errorResponse(c: Context, code: keyof typeof errors) {
  const { status, message } = errors[code]
  return c.json({ code, message }, status)
}

export const handleError: ErrorHandler = (error, c) => {
  if (error instanceof AppError) return errorResponse(c, error.code)
  console.error('请求处理失败')
  return errorResponse(c, 'INTERNAL_ERROR')
}
