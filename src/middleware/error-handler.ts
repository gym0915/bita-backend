/**
 * [INPUT]: 使用业务错误码及预设提示。
 * [OUTPUT]: 返回统一 JSON 错误响应。
 * [POS]: 拦截 HTTP 异常，避免将请求和数据库细节写入输出。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { Context, ErrorHandler } from 'hono'
import { AppError, errors } from '../lib/errors.js'

export function errorResponse(c: Context, code: keyof typeof errors, message: string = errors[code].message) {
  return c.json({ code, message }, errors[code].status)
}

export const handleError: ErrorHandler = (error, c) => {
  if (error instanceof AppError) return errorResponse(c, error.code, error.message)
  console.error('请求处理失败')
  return errorResponse(c, 'INTERNAL_ERROR')
}
