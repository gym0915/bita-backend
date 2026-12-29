/**
 * [INPUT]: 使用业务错误码、预设提示、安全业务详情、顶层附加字段与统一日志器。
 * [OUTPUT]: 返回统一 JSON 错误，按需附带顶层字段或业务详情；未知异常输出脱敏结构化错误日志。
 * [POS]: 拦截 HTTP 异常，避免将请求和数据库细节写入输出。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { Context, ErrorHandler } from 'hono'
import { AppError, errors } from '../lib/errors.js'
import { apiLogger, getLogContext } from '../lib/logger.js'

export function errorResponse(
  c: Context,
  code: keyof typeof errors,
  message: string = errors[code].message,
  details?: Record<string, unknown>,
  payload?: Record<string, unknown>,
) {
  return c.json(
    {
      ...(payload ?? {}),
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
    errors[code].status,
  )
}

export const handleError: ErrorHandler = (error, c) => {
  if (error instanceof AppError) return errorResponse(c, error.code, error.message, error.details, error.payload)
  const requestId =
    (c as unknown as { get(key: string): unknown }).get('requestId')?.toString() ?? getLogContext()?.requestId
  apiLogger.error({
    event: 'http_unhandled_error',
    requestId,
    errorCode: 'INTERNAL_ERROR',
    errorName: error instanceof Error ? error.name : undefined,
  })
  return errorResponse(c, 'INTERNAL_ERROR')
}
