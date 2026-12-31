/**
 * [INPUT]: 使用 Drizzle 连接、账号注销任务、额度包与账号相关业务表，复用设备全量停用函数。
 * [OUTPUT]: 提供身份查询、仅统计免费月度包消耗的注销防刷结转、单事务不可逆注销隔离入队与注销任务进度查询。
 * [POS]: 账号注销业务层访问 PostgreSQL 的唯一入口，与异步清理 Worker 通过 account_deletion_jobs 衔接。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  aiJobs,
  aiUsageLedger,
  pushOutbox,
  quotaIdentityFingerprints,
  refreshSessions,
  sessionTakeovers,
  userIdentities,
  userQuotaAdjustments,
  users,
  userVouchers,
} from '../db/schema.js'
import { computeQuotaIdentityHash, resolveQuotaFingerprintSecret } from '../lib/quota-fingerprint.js'
import { formatShanghaiPeriodKey } from '../lib/usage-config.js'
import type { AppleRevokeStatus } from '../schemas/account-deletion.js'
import { disableAllUserDevices } from './device-repository.js'

type Database = ReturnType<typeof createDatabase>['db']

export type AccountDeletionRepositoryOptions = {
  quotaFingerprintSecret?: string
  jwtSecret?: string
  now?: () => Date
}

export function createAccountDeletionRepository(db: Database, options: AccountDeletionRepositoryOptions = {}) {
  const nowFn = options.now ?? (() => new Date())
  const fingerprintSecret =
    options.quotaFingerprintSecret || options.jwtSecret
      ? resolveQuotaFingerprintSecret({
          quotaFingerprintSecret: options.quotaFingerprintSecret,
          jwtSecret: options.jwtSecret,
        })
      : undefined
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

        const now = nowFn()
        const statusTokenExpiresAt = new Date(now.getTime() + input.statusTokenTtlSeconds * 1000)

        if (fingerprintSecret) {
          const identities = await tx
            .select({
              provider: userIdentities.provider,
              providerSubject: userIdentities.providerSubject,
            })
            .from(userIdentities)
            .where(eq(userIdentities.userId, input.userId))

          if (identities.length > 0) {
            const periodKey = formatShanghaiPeriodKey(now)
            const [ledgerRow] = await tx
              .select({
                used: sql<number>`coalesce(sum(${aiUsageLedger.units}), 0)::int`,
              })
              .from(aiUsageLedger)
              .innerJoin(userVouchers, eq(aiUsageLedger.voucherId, userVouchers.id))
              .where(
                and(
                  eq(aiUsageLedger.userId, input.userId),
                  eq(aiUsageLedger.periodKey, periodKey),
                  eq(aiUsageLedger.tier, 'free'),
                  inArray(aiUsageLedger.status, ['reserved', 'settled']),
                  eq(userVouchers.userId, input.userId),
                  eq(userVouchers.sourceKind, 'monthly_reset'),
                  eq(userVouchers.tierScope, 'free'),
                  eq(userVouchers.periodKey, periodKey),
                ),
              )
            const [carryoverRow] = await tx
              .select({
                carried: sql<number>`coalesce(sum(${userQuotaAdjustments.units}), 0)::int`,
              })
              .from(userQuotaAdjustments)
              .where(
                and(
                  eq(userQuotaAdjustments.userId, input.userId),
                  eq(userQuotaAdjustments.kind, 'carryover_free_usage'),
                  eq(userQuotaAdjustments.periodKey, periodKey),
                ),
              )
            const totalFreeUsed = Number(ledgerRow?.used ?? 0) + Number(carryoverRow?.carried ?? 0)

            for (const identity of identities) {
              const identityHash = computeQuotaIdentityHash(
                identity.provider,
                identity.providerSubject,
                fingerprintSecret,
              )
              await tx
                .insert(quotaIdentityFingerprints)
                .values({
                  identityHash,
                  firstMonthBonusClaimed: true,
                  lastPeriodKey: periodKey,
                  lastPeriodFreeUsed: totalFreeUsed,
                  deletionCount: 1,
                  createdAt: now,
                  updatedAt: now,
                })
                .onConflictDoUpdate({
                  target: quotaIdentityFingerprints.identityHash,
                  set: {
                    firstMonthBonusClaimed: true,
                    lastPeriodFreeUsed: sql`CASE WHEN ${quotaIdentityFingerprints.lastPeriodKey} = ${periodKey} THEN GREATEST(${quotaIdentityFingerprints.lastPeriodFreeUsed}, ${totalFreeUsed}) ELSE ${totalFreeUsed} END`,
                    lastPeriodKey: periodKey,
                    deletionCount: sql`${quotaIdentityFingerprints.deletionCount} + 1`,
                    updatedAt: now,
                  },
                })
            }
          }
        }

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
