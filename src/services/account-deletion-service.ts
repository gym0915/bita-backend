/**
 * [INPUT]: 使用 Apple 验签与撤销客户端、账号注销仓储、加密摘要与脱敏日志器。
 * [OUTPUT]: 提供发起账号注销与短期进度凭证查询业务能力。
 * [POS]: 账号注销业务层。先在事务外完成身份校验与 Apple 撤销，再落单事务不可逆隔离并输出脱敏审计日志。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { timingSafeEqual } from 'node:crypto'
import type { getConfig } from '../config.js'
import { createOpaqueToken, digestOpaqueToken } from '../lib/crypto.js'
import { AppError } from '../lib/errors.js'
import { apiLogger } from '../lib/logger.js'
import type { AccountDeletionRepository } from '../repositories/account-deletion-repository.js'
import {
  ACCOUNT_DELETION_STATUS_TOKEN_TTL_SECONDS,
  type AppleRevokeStatus,
  appleReauthSchema,
  type DeleteAccountInput,
} from '../schemas/account-deletion.js'
import { opaqueTokenSchema } from '../schemas/auth.js'
import { type AppleConfig, createAppleVerifier } from './apple-auth-verifier.js'
import { type AppleRevokeClientConfig, createAppleRevokeClient } from './apple-revoke-client.js'

export type AccountDeletionConfig = Pick<ReturnType<typeof getConfig>, 'devAuthEnabled'> &
  AppleConfig &
  AppleRevokeClientConfig

export function createAccountDeletionService(repository: AccountDeletionRepository, config: AccountDeletionConfig) {
  const verifyApple = createAppleVerifier(config)
  const appleRevokeClient = createAppleRevokeClient(config)

  return {
    async requestDeletion(userId: string, input: DeleteAccountInput) {
      const identity = await repository.findUserIdentity(userId)
      if (!identity) throw new AppError('SESSION_REVOKED')

      let provider: 'apple' | 'dev_password'
      let appleRevokeStatus: AppleRevokeStatus

      if (identity.provider === 'apple') {
        provider = 'apple'
        const reauth = appleReauthSchema.safeParse(input.appleReauth)
        if (!reauth.success) throw new AppError('ACCOUNT_REAUTH_REQUIRED')
        const verified = await verifyApple(reauth.data.identityToken, reauth.data.rawNonce)
        if (verified.sub !== identity.providerSubject) throw new AppError('ACCOUNT_REAUTH_MISMATCH')
        appleRevokeStatus = await appleRevokeClient.revokeByAuthorizationCode(reauth.data.authorizationCode)
      } else if (identity.provider === 'dev_password') {
        provider = 'dev_password'
        if (!config.devAuthEnabled) throw new AppError('NOT_FOUND')
        if (input.confirm !== true) throw new AppError('VALIDATION_ERROR')
        appleRevokeStatus = 'not_applicable'
      } else {
        throw new AppError('SESSION_REVOKED')
      }

      const statusToken = createOpaqueToken()
      const statusTokenHash = digestOpaqueToken(statusToken)
      const job = await repository.createDeletionJob({
        userId,
        provider,
        appleRevokeStatus,
        statusTokenHash,
        statusTokenTtlSeconds: ACCOUNT_DELETION_STATUS_TOKEN_TTL_SECONDS,
      })
      if (!job) throw new AppError('SESSION_REVOKED')

      apiLogger.info({
        event: 'account_deletion_requested',
        deletionId: job.id,
        provider,
        appleRevokeStatus: job.appleRevokeStatus,
      })

      return {
        deletion: {
          id: job.id,
          status: job.status,
          appleRevokeStatus: job.appleRevokeStatus,
          requestedAt: job.requestedAt.toISOString(),
        },
        statusToken,
        statusTokenExpiresIn: ACCOUNT_DELETION_STATUS_TOKEN_TTL_SECONDS,
      }
    },

    async getDeletionStatus(deletionId: string, statusToken: string | undefined) {
      if (!statusToken || !opaqueTokenSchema.safeParse(statusToken).success) {
        throw new AppError('DELETION_STATUS_TOKEN_INVALID')
      }

      const job = await repository.findDeletionJobById(deletionId)
      if (!job) throw new AppError('DELETION_STATUS_TOKEN_INVALID')

      const expected = Buffer.from(digestOpaqueToken(statusToken))
      const actual = Buffer.from(job.statusTokenHash)
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        throw new AppError('DELETION_STATUS_TOKEN_INVALID')
      }
      if (job.statusTokenExpiresAt.getTime() <= Date.now()) {
        throw new AppError('DELETION_STATUS_TOKEN_INVALID')
      }

      return {
        deletion: {
          id: job.id,
          status: job.status,
          appleRevokeStatus: job.appleRevokeStatus,
          requestedAt: job.requestedAt.toISOString(),
          completedAt: job.status === 'completed' && job.completedAt ? job.completedAt.toISOString() : null,
        },
      }
    },
  }
}

export type AccountDeletionService = ReturnType<typeof createAccountDeletionService>
