/**
 * [INPUT]: 接收业务错误码、可选提示和安全业务详情。
 * [OUTPUT]: 提供认证、任务和媒体错误的默认提示与 HTTP 状态码。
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
  JOB_NOT_FOUND: { status: 404, message: '任务不存在' },
  JOB_RETRY_NOT_ALLOWED: { status: 409, message: '仅失败状态的任务支持重试' },
  IDEMPOTENCY_CONFLICT: { status: 409, message: 'clientRequestId 已被其他内容使用' },
  TOO_MANY_ACTIVE_JOBS: { status: 429, message: '同时整理中的食谱数量已达上限，请等待完成后再试' },
  MEDIA_NOT_FOUND: { status: 404, message: '媒体资产不存在' },
  MEDIA_DELETED: { status: 409, message: '媒体资产已删除' },
  MEDIA_OBJECT_MISSING: { status: 409, message: '媒体文件尚未上传到对象存储' },
  MEDIA_VERIFICATION_FAILED: { status: 422, message: '媒体文件核验失败' },
  MEDIA_IN_USE: { status: 409, message: '媒体资产仍被引用，无法删除' },
  NOT_FOUND: { status: 404, message: '接口不存在' },
  INTERNAL_ERROR: { status: 500, message: '服务暂不可用' },
} as const

export class AppError extends Error {
  constructor(readonly code: keyof typeof errors, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? errors[code].message)
  }
}
