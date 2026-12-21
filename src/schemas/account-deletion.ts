/**
 * [INPUT]: 复用 Apple 登录 nonce 规则，使用 Zod 校验账号注销与进度查询输入。
 * [OUTPUT]: 导出注销任务状态、Apple 撤销状态常量及 DELETE /me 与 GET /account-deletions/:id 请求契约。
 * [POS]: 供账号注销路由、业务服务与测试共用的请求与状态契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { appleLoginSchema } from './auth.js'

export const ACCOUNT_DELETION_STATUSES = ['cleaning_data', 'completed', 'failed'] as const
export type AccountDeletionStatus = (typeof ACCOUNT_DELETION_STATUSES)[number]

export const APPLE_REVOKE_STATUSES = ['not_applicable', 'succeeded', 'skipped_mock'] as const
export type AppleRevokeStatus = (typeof APPLE_REVOKE_STATUSES)[number]

export const ACCOUNT_DELETION_STATUS_TOKEN_TTL_SECONDS = 900

export const appleReauthSchema = z.object({
  identityToken: z.string().trim().min(1),
  rawNonce: appleLoginSchema.shape.rawNonce,
  authorizationCode: z.string().trim().min(1),
})

export const deleteAccountBodySchema = z.object({
  appleReauth: z.unknown().optional(),
  confirm: z.unknown().optional(),
})

export const accountDeletionIdParamSchema = z.uuid('注销任务 ID 必须是有效的 UUID').transform((id) => id.toLowerCase())

export type AppleReauthInput = z.infer<typeof appleReauthSchema>
export type DeleteAccountInput = z.infer<typeof deleteAccountBodySchema>
