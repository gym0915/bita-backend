/**
 * [INPUT]: 接收业务错误码、可选提示和安全业务详情。
 * [OUTPUT]: 提供订阅、额度、Apple 登录、账号注销与进度查询、运营后台、摆盘素材、任务、食记快照冲突、重置和媒体的错误码与 HTTP 状态码。
 * [POS]: 业务层与 HTTP 错误处理共用的错误契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export const errors = {
  VALIDATION_ERROR: { status: 400, message: '请求参数无效' },
  INVALID_CREDENTIALS: { status: 401, message: '账号或密码错误' },
  APPLE_TOKEN_INVALID: { status: 401, message: 'Apple 登录凭证无效，请重试' },
  APPLE_NONCE_MISMATCH: { status: 401, message: '登录校验未通过，请重试' },
  APPLE_AUTH_UNAVAILABLE: { status: 503, message: 'Apple 登录服务暂时不可用，请稍后重试' },
  ACCOUNT_REAUTH_REQUIRED: { status: 400, message: '请先完成 Apple 身份验证后再注销账号' },
  ACCOUNT_REAUTH_MISMATCH: { status: 403, message: '验证的 Apple 账号与当前登录账号不一致' },
  APPLE_REAUTH_EXPIRED: { status: 401, message: 'Apple 身份验证已过期，请重新验证后再注销' },
  APPLE_REVOKE_FAILED: { status: 502, message: 'Apple 授权撤销失败，请稍后重试' },
  DELETION_STATUS_TOKEN_INVALID: { status: 401, message: '注销状态查询凭证无效或已过期' },
  ACCOUNT_DELETED: { status: 401, message: '该账号已注销' },
  TOKEN_MISSING: { status: 401, message: '缺少 Access Token' },
  TOKEN_INVALID: { status: 401, message: 'Access Token 无效' },
  TOKEN_EXPIRED: { status: 401, message: 'Access Token 已过期' },
  SESSION_REVOKED: { status: 401, message: '会话已失效' },
  INVALID_REFRESH_TOKEN: { status: 401, message: 'Refresh Token 无效或已过期' },
  TAKEOVER_TOKEN_INVALID: { status: 401, message: '接管凭证无效或已过期' },
  TAKEOVER_CONFLICT: { status: 409, message: '登录状态已变化，请重新登录' },
  JOB_NOT_FOUND: { status: 404, message: '任务不存在' },
  TRIAGE_ALREADY_CONFIRMED: { status: 409, message: '分诊任务已经确认' },
  TRIAGE_NOT_READY: { status: 409, message: '分诊任务不能确认' },
  JOB_RETRY_NOT_ALLOWED: { status: 409, message: '仅失败状态的任务支持重试' },
  IDEMPOTENCY_CONFLICT: { status: 409, message: 'clientRequestId 已被其他内容使用' },
  TOO_MANY_ACTIVE_JOBS: { status: 429, message: '同时整理中的食谱数量已达上限，请等待完成后再试' },
  MEAL_NO_NUTRITION_SNAPSHOT: { status: 409, message: '该食记尚未生成营养分析，暂不支持对话修改' },
  MEAL_SNAPSHOT_CONFLICT: { status: 409, message: '食记营养快照已更新，请刷新后重试' },
  MEAL_EDIT_IN_PROGRESS: { status: 409, message: '该食记正在处理上一条修改指令，请稍候' },
  MEAL_INITIAL_SNAPSHOT_MISSING: { status: 409, message: '该食记缺少初始营养快照，无法重置' },
  MEAL_NOT_FOUND: { status: 404, message: '食记不存在' },
  RECIPE_NOT_FOUND: { status: 404, message: '食谱不存在' },
  MEDIA_NOT_READY: { status: 409, message: '媒体文件尚未完成核验' },
  MEAL_ALREADY_ANALYZED: { status: 409, message: '该食记已完成营养分析' },
  MEAL_SOURCE_MISMATCH: { status: 409, message: '食记来源类型不支持该分析任务' },
  MEDIA_NOT_FOUND: { status: 404, message: '媒体资产不存在' },
  MEDIA_DELETED: { status: 409, message: '媒体资产已删除' },
  MEDIA_OBJECT_MISSING: { status: 409, message: '媒体文件尚未上传到对象存储' },
  MEDIA_VERIFICATION_FAILED: { status: 422, message: '媒体文件核验失败' },
  MEDIA_IN_USE: { status: 409, message: '媒体资产仍被引用，无法删除' },
  DEVICE_NOT_FOUND: { status: 404, message: '设备登记不存在' },
  FREE_AI_DISABLED: { status: 402, message: '当前 AI 功能仅限 Pro 会员使用，升级即可开启 7 天免费试用' },
  QUOTA_EXCEEDED: { status: 402, message: '本月 AI 额度已用完' },
  PRO_MEAL_EDIT_DAILY_LIMIT: { status: 429, message: '今日语音调整已达合理使用上限，明日 0 点恢复' },
  FREE_CONCURRENCY_LIMIT: { status: 429, message: '免费账号同时整理的食谱已达上限' },
  SUBSCRIBER_CONCURRENCY_LIMIT: { status: 429, message: '会员同时整理的食谱已达上限' },
  AI_DAILY_BUDGET_EXCEEDED: { status: 503, message: '今日 AI 服务已达上限，请明日再试' },
  BILLING_UNAVAILABLE: { status: 503, message: '订阅服务暂时不可用，请稍后重试' },
  INVALID_NOTIFICATION_PAYLOAD: { status: 400, message: 'Apple 通知载荷无效' },
  INVALID_TRANSACTION_PAYLOAD: { status: 400, message: '交易凭证无效或校验未通过' },
  TRANSACTION_ACCOUNT_MISMATCH: { status: 403, message: '交易归属与当前账号不匹配' },
  TRANSACTION_OWNED_BY_ANOTHER_ACCOUNT: { status: 409, message: '该订阅已绑定到其他账号' },
  ADMIN_UNAUTHORIZED: { status: 401, message: '管理员未登录或会话已失效' },
  ADMIN_DISABLED: { status: 403, message: '管理员账号已停用' },
  ADMIN_USERNAME_TAKEN: { status: 409, message: '管理员用户名已存在' },
  PLATING_ASSET_NOT_FOUND: { status: 404, message: '摆盘素材不存在' },
  PLATING_ASSET_CODE_CONFLICT: { status: 409, message: '摆盘素材编码已存在' },
  PUBLIC_ASSETS_UNAVAILABLE: { status: 503, message: '公共素材存储未配置' },
  PAYLOAD_TOO_LARGE: { status: 413, message: '请求体过大' },
  RATE_LIMITED: { status: 429, message: '请求过于频繁，请稍后再试' },
  NOT_FOUND: { status: 404, message: '接口不存在' },
  INTERNAL_ERROR: { status: 500, message: '服务暂不可用' },
} as const

export class AppError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    message?: string,
    readonly details?: Record<string, unknown>,
    readonly payload?: Record<string, unknown>,
  ) {
    super(message ?? errors[code].message)
  }
}
