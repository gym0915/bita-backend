/**
 * [INPUT]: 接收业务错误码。
 * [OUTPUT]: 提供固定错误提示和对应的 HTTP 状态码。
 * [POS]: 业务层与 HTTP 错误处理共用的错误契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export const errors = {
  VALIDATION_ERROR: { status: 400, message: '请求参数无效' },
  INVALID_CREDENTIALS: { status: 401, message: '账号或密码错误' },
  TOKEN_MISSING: { status: 401, message: '缺少 Access Token' },
  TOKEN_INVALID: { status: 401, message: 'Access Token 无效' },
  TOKEN_EXPIRED: { status: 401, message: 'Access Token 已过期' },
  SESSION_REVOKED: { status: 401, message: '会话已失效' },
  INVALID_REFRESH_TOKEN: { status: 401, message: 'Refresh Token 无效或已过期' },
  TAKEOVER_TOKEN_INVALID: { status: 401, message: '接管凭证无效或已过期' },
  TAKEOVER_CONFLICT: { status: 409, message: '登录状态已变化，请重新登录' },
  NOT_FOUND: { status: 404, message: '接口不存在' },
  INTERNAL_ERROR: { status: 500, message: '服务暂不可用' },
} as const

export class AppError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code].message)
  }
}
