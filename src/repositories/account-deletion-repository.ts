/**
 * [INPUT]: 使用 Drizzle 连接、账号注销任务与账号相关业务表，复用设备全量停用函数。
 * [OUTPUT]: 提供身份查询、单事务不可逆注销隔离入队与注销任务进度查询。
 * [POS]: 账号注销业务层访问 PostgreSQL 的唯一入口，与异步清理 Worker 通过 account_deletion_jobs 衔接。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  aiJobs,
  pushOutbox,
  refreshSessions,
  sessionTakeovers,
  userIdentities,
  users,
} from '../db/schema.js'
import type { AppleRevokeStatus } from '../schemas/account-deletion.js'
import { disableAllUserDevices } from './device-repository.js'

type Database = ReturnType<typeof createDatabase>['db']

export function createAccountDeletionRepository(db: Database) {
  return {
    async findUserIdentity(userId: string) {
      const [identity] = await db
        .select({
          provider: userIdentities.provider,
          providerSubject: userIdentities.providerSubject,
        })
        .from(userIdentities)
        .where(eq(userIdentities.userId, userId))
        .limit(1)
      return identity
    },

    createDeletionJob(input: {
      userId: string
      provider: 'apple' | 'dev_password'
      appleRevokeStatus: AppleRevokeStatus
      statusTokenHash: string
      statusTokenTtlSeconds: number
    }) {
      return db.transaction(async (tx) => {
        const [user] = await tx.select().from(users).where(eq(users.id, input.userId)).for('update')
        if (user?.status !== 'active' || user.deletedAt !== null) {
          return null
        }

        const now = new Date()
        const statusTokenExpiresAt = new Date(now.getTime() + input.statusTokenTtlSeconds * 1000)

        await tx
          .update(users)
          .set({
            status: 'deleting',
            deletedAt: now,
            displayName: '已注销用户',
            sessionVersion: sql`${users.sessionVersion} + 1`,
            updatedAt: now,
          })
          .where(eq(users.id, input.userId))

        await tx
          .update(refreshSessions)
          .set({
            revokedAt: now,
            revokedReason: 'account_deleted',
          })
          .where(and(eq(refreshSessions.userId, input.userId), isNull(refreshSessions.revokedAt)))

        await tx.delete(sessionTakeovers).where(eq(sessionTakeovers.userId, input.userId))

        await disableAllUserDevices(tx, input.userId, 'account_deleted', now)

        await tx
          .update(pushOutbox)
          .set({
            status: 'skipped',
            lastErrorCode: 'account_deleted',
            updatedAt: now,
          })
          .where(and(eq(pushOutbox.userId, input.userId), eq(pushOutbox.status, 'pending')))

        await tx.delete(userIdentities).where(eq(userIdentities.userId, input.userId))

        await tx
          .update(aiJobs)
          .set({
            status: 'failed',
            errorCode: 'ACCOUNT_DELETED',
            completedAt: now,
            updatedAt: now,
          })
          .where(and(eq(aiJobs.userId, input.userId), inArray(aiJobs.status, ['queued', 'processing'])))

        const [job] = await tx
          .insert(accountDeletionJobs)
          .values({
            userId: input.userId,
            provider: input.provider,
            status: 'cleaning_data',
            appleRevokeStatus: input.appleRevokeStatus,
            statusTokenHash: input.statusTokenHash,
            statusTokenExpiresAt,
            attemptCount: 0,
            nextAttemptAt: now,
            requestedAt: now,
            updatedAt: now,
          })
          .returning({
            id: accountDeletionJobs.id,
            status: accountDeletionJobs.status,
            appleRevokeStatus: accountDeletionJobs.appleRevokeStatus,
            requestedAt: accountDeletionJobs.requestedAt,
          })

        return job ?? null
      })
    },

    async findDeletionJobById(id: string) {
      const [job] = await db
        .select({
          id: accountDeletionJobs.id,
          status: accountDeletionJobs.status,
          appleRevokeStatus: accountDeletionJobs.appleRevokeStatus,
          statusTokenHash: accountDeletionJobs.statusTokenHash,
          statusTokenExpiresAt: accountDeletionJobs.statusTokenExpiresAt,
          requestedAt: accountDeletionJobs.requestedAt,
          completedAt: accountDeletionJobs.completedAt,
        })
        .from(accountDeletionJobs)
        .where(eq(accountDeletionJobs.id, id))
        .limit(1)
      return job
    },
  }
}

export type AccountDeletionRepository = ReturnType<typeof createAccountDeletionRepository>
