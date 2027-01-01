/**
 * [INPUT]: 使用 Drizzle 数据库连接、全量业务表、额度包与注销任务表、营销归档服务、可选对象存储删除接口及 workerLogger。
 * [OUTPUT]: 提供 runAccountDeletionBatch、退避计算与可停止的周期调度器。
 * [POS]: 清理到期订阅用量。Worker 账号注销异步清理核心。单事务匿名归档活动券计数并显式物理清理额度包、账本与其余业务表（保留零 PII 限领指纹），分批物理删图并收敛账号至 deleted。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, count, eq, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  aiJobs,
  aiUsageLedger,
  appStoreTransactions,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
  promptInvocations,
  pushOutbox,
  recipes,
  refreshSessions,
  sessionTakeovers,
  subscriptionCycleUsage,
  subscriptions,
  syncMutations,
  userDevices,
  userIdentities,
  userQuotaAdjustments,
  users,
  userVouchers,
} from '../db/schema.js'
import { workerLogger } from '../lib/logger.js'
import type { ObjectStorage } from '../lib/object-storage.js'
import { marketingService } from './marketing-service.js'

type Database = ReturnType<typeof createDatabase>['db']
export type AccountDeletionStorage = Pick<ObjectStorage, 'deleteObject'>

export type AccountDeletionBatchOptions = {
  limit?: number
  now?: Date
  signal?: AbortSignal
}

type ClaimedDeletionJob = {
  id: string
  userId: string
  attemptCount: number
  leaseUntil: Date
}

type AccountDeletionErrorCode =
  | 'DATA_CLEANUP_FAILED'
  | 'STORAGE_NOT_CONFIGURED'
  | 'MEDIA_STORAGE_DELETE_FAILED'
  | 'MEDIA_STORAGE_DELETE_INCOMPLETE'
  | 'FINALIZE_FAILED'

const DEFAULT_BATCH_LIMIT = 5
const CLAIM_LEASE_MS = 60_000
const MEDIA_BATCH_SIZE = 50
const STORAGE_DELETE_TIMEOUT_MS = 30_000
const RETRY_BACKOFF_MS = [10_000, 30_000, 120_000, 300_000, 600_000] as const

export const ACCOUNT_DELETION_MAX_ATTEMPTS = 10

class AccountDeletionStageError extends Error {
  constructor(readonly errorCode: AccountDeletionErrorCode) {
    super(errorCode)
  }
}

class AccountDeletionAbortedError extends Error {
  constructor() {
    super('ACCOUNT_DELETION_ABORTED')
  }
}

export function getAccountDeletionRetryDelayMs(attemptCount: number): number {
  const index = Math.min(Math.max(attemptCount - 1, 0), RETRY_BACKOFF_MS.length - 1)
  return RETRY_BACKOFF_MS[index]
}

async function claimPendingJobs(db: Database, limit: number, now: Date): Promise<ClaimedDeletionJob[]> {
  const leaseUntil = new Date(now.getTime() + CLAIM_LEASE_MS)
  return db.transaction(async (tx) => {
    const result = await tx.execute<{
      id: string
      user_id: string
      attempt_count: number
    }>(sql`
      WITH claimed AS (
        SELECT id
        FROM account_deletion_jobs
        WHERE status = 'cleaning_data'
          AND next_attempt_at <= ${now}
        ORDER BY next_attempt_at ASC, requested_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE account_deletion_jobs j
      SET next_attempt_at = ${leaseUntil},
          updated_at = ${now}
      FROM claimed
      WHERE j.id = claimed.id
      RETURNING j.id, j.user_id, j.attempt_count
    `)

    return result.rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      attemptCount: row.attempt_count,
      leaseUntil,
    }))
  })
}

// -----------------------------------------------------------------------------
// 阶段 A：单事务按外键安全顺序清理目标账号的全部业务表数据
// -----------------------------------------------------------------------------
function ownsLease(job: ClaimedDeletionJob) {
  return and(
    eq(accountDeletionJobs.id, job.id),
    eq(accountDeletionJobs.status, 'cleaning_data'),
    eq(accountDeletionJobs.nextAttemptAt, job.leaseUntil),
  )
}

async function renewLease(db: Database, job: ClaimedDeletionJob, now: Date) {
  if (job.leaseUntil.getTime() - now.getTime() > STORAGE_DELETE_TIMEOUT_MS) return
  const leaseUntil = new Date(now.getTime() + CLAIM_LEASE_MS)
  const result = await db
    .update(accountDeletionJobs)
    .set({ nextAttemptAt: leaseUntil, updatedAt: now })
    .where(ownsLease(job))
  if (!result.rowCount) throw new AccountDeletionAbortedError()
  job.leaseUntil = leaseUntil
}

async function cleanupBusinessTables(db: Database, job: ClaimedDeletionJob, now: Date) {
  const { userId } = job
  await db.transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: accountDeletionJobs.id })
      .from(accountDeletionJobs)
      .where(ownsLease(job))
      .for('update')
    if (!owned) throw new AccountDeletionAbortedError()
    await tx.update(meals).set({ currentSnapshotId: null }).where(eq(meals.userId, userId))
    await tx
      .update(mealNutritionAnalyses)
      .set({ previousSnapshotId: null })
      .where(eq(mealNutritionAnalyses.userId, userId))
    await tx.update(aiJobs).set({ parentJobId: null, retryOfJobId: null }).where(eq(aiJobs.userId, userId))

    // 阶段 A-1：先按 campaign_id 匿名归档待删活动券及账本计数（与物理删除同事务，重试天然幂等）。
    await marketingService.archiveDeletedUserCampaignVouchersInTx(tx, userId, now)

    await tx.delete(pushOutbox).where(eq(pushOutbox.userId, userId))
    await tx.delete(promptInvocations).where(eq(promptInvocations.userId, userId))
    await tx.delete(mealEdits).where(eq(mealEdits.userId, userId))
    await tx.delete(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.userId, userId))
    await tx.delete(meals).where(eq(meals.userId, userId))
    await tx.delete(recipes).where(eq(recipes.userId, userId))
    // 阶段 A-2/3：先删用量账本，再显式物理删除额度包（users 软删除不触发 CASCADE），保留 campaign_identity_claims。
    await tx.delete(aiUsageLedger).where(eq(aiUsageLedger.userId, userId))
    await tx.delete(userVouchers).where(eq(userVouchers.userId, userId))
    await tx.delete(userQuotaAdjustments).where(eq(userQuotaAdjustments.userId, userId))
    await tx.delete(appStoreTransactions).where(eq(appStoreTransactions.userId, userId))
    await tx.delete(subscriptions).where(eq(subscriptions.userId, userId))
    await tx.delete(aiJobs).where(eq(aiJobs.userId, userId))
    await tx.delete(syncMutations).where(eq(syncMutations.userId, userId))
    await tx.delete(mediaReferences).where(eq(mediaReferences.userId, userId))
    // user_devices 与 session_takeovers 外键指向 refresh_sessions 且无级联，必须先于 refresh_sessions 删除。
    await tx.delete(userDevices).where(eq(userDevices.userId, userId))
    await tx.delete(sessionTakeovers).where(eq(sessionTakeovers.userId, userId))
    await tx.delete(refreshSessions).where(eq(refreshSessions.userId, userId))
    await tx.delete(userIdentities).where(eq(userIdentities.userId, userId))
  })
}

// -----------------------------------------------------------------------------
// 阶段 B：事务外分批物理删除对象存储文件，幂等回写 storage_deleted_at 后清空媒体表
// -----------------------------------------------------------------------------
async function cleanupMediaAssets(
  db: Database,
  job: ClaimedDeletionJob,
  storage: AccountDeletionStorage | undefined,
  clock: () => Date,
  signal?: AbortSignal,
) {
  const { userId } = job
  const now = clock()
  if (signal?.aborted) throw new AccountDeletionAbortedError()

  await db
    .update(mediaAssets)
    .set({
      status: 'deleted',
      deletedAt: sql`COALESCE(${mediaAssets.deletedAt}, ${now})`,
      updatedAt: now,
    })
    .where(
      and(
        eq(mediaAssets.userId, userId),
        sql`(${mediaAssets.status} <> 'deleted' OR ${mediaAssets.deletedAt} IS NULL)`,
      ),
    )

  for (;;) {
    if (signal?.aborted) throw new AccountDeletionAbortedError()
    const batch = await db
      .select({ id: mediaAssets.id, objectKey: mediaAssets.objectKey })
      .from(mediaAssets)
      .where(and(eq(mediaAssets.userId, userId), isNull(mediaAssets.storageDeletedAt)))
      .orderBy(asc(mediaAssets.id))
      .limit(MEDIA_BATCH_SIZE)

    if (batch.length === 0) break
    if (!storage) throw new AccountDeletionStageError('STORAGE_NOT_CONFIGURED')

    for (const asset of batch) {
      if (signal?.aborted) throw new AccountDeletionAbortedError()
      await renewLease(db, job, clock())
      const timeoutSignal = AbortSignal.timeout(STORAGE_DELETE_TIMEOUT_MS)
      const deleteSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      try {
        await storage.deleteObject(asset.objectKey, deleteSignal)
      } catch {
        if (signal?.aborted) throw new AccountDeletionAbortedError()
        throw new AccountDeletionStageError('MEDIA_STORAGE_DELETE_FAILED')
      }

      await db
        .update(mediaAssets)
        .set({ storageDeletedAt: clock(), updatedAt: clock() })
        .where(and(eq(mediaAssets.id, asset.id), eq(mediaAssets.userId, userId), isNull(mediaAssets.storageDeletedAt)))
    }
  }

  if (signal?.aborted) throw new AccountDeletionAbortedError()
}

// 阶段 C 将最后一次媒体核验、删除和账号状态更新放在同一事务中。
async function finalizeAccountDeletion(db: Database, job: ClaimedDeletionJob, now: Date) {
  const { userId } = job
  return db.transaction(async (tx) => {
    const result = await tx
      .update(accountDeletionJobs)
      .set({
        status: 'completed',
        attemptCount: job.attemptCount + 1,
        completedAt: now,
        lastErrorCode: null,
        updatedAt: now,
      })
      .where(ownsLease(job))
    if (!result.rowCount) throw new AccountDeletionAbortedError()
    const [{ remaining }] = await tx
      .select({ remaining: count() })
      .from(mediaAssets)
      .where(and(eq(mediaAssets.userId, userId), isNull(mediaAssets.storageDeletedAt)))
    if (remaining > 0) throw new AccountDeletionStageError('MEDIA_STORAGE_DELETE_INCOMPLETE')
    const deleted = await tx.delete(mediaAssets).where(eq(mediaAssets.userId, userId))
    await tx.update(users).set({ status: 'deleted', updatedAt: now }).where(eq(users.id, userId))
    return deleted.rowCount
  })
}

async function recordJobFailure(db: Database, job: ClaimedDeletionJob, errorCode: AccountDeletionErrorCode, now: Date) {
  const attemptCount = job.attemptCount + 1
  const failed = attemptCount >= ACCOUNT_DELETION_MAX_ATTEMPTS
  const result = await db
    .update(accountDeletionJobs)
    .set({
      status: failed ? 'failed' : 'cleaning_data',
      attemptCount,
      lastErrorCode: errorCode,
      nextAttemptAt: failed ? now : new Date(now.getTime() + getAccountDeletionRetryDelayMs(attemptCount)),
      updatedAt: now,
    })
    .where(ownsLease(job))
  if (!result.rowCount) return
  const fields = { deletionId: job.id, attemptCount, errorCode }
  if (failed) workerLogger.error({ event: 'account_deletion_failed', ...fields })
  else workerLogger.warn({ event: 'account_deletion_retry_scheduled', ...fields })
}

async function processSingleJob(
  db: Database,
  job: ClaimedDeletionJob,
  storage: AccountDeletionStorage | undefined,
  clock: () => Date,
  signal?: AbortSignal,
) {
  let errorCode: AccountDeletionErrorCode = 'DATA_CLEANUP_FAILED'
  try {
    await cleanupBusinessTables(db, job, clock())
    errorCode = 'MEDIA_STORAGE_DELETE_FAILED'
    await cleanupMediaAssets(db, job, storage, clock, signal)
    errorCode = 'FINALIZE_FAILED'
    const deletedMediaCount = await finalizeAccountDeletion(db, job, clock())
    workerLogger.info({
      event: 'account_deletion_completed',
      deletionId: job.id,
      attemptCount: job.attemptCount + 1,
      deletedMediaCount,
    })
  } catch (error) {
    if (error instanceof AccountDeletionAbortedError || signal?.aborted) return
    await recordJobFailure(db, job, error instanceof AccountDeletionStageError ? error.errorCode : errorCode, clock())
  }
}

export async function runAccountDeletionBatch(
  db: Database,
  storage?: AccountDeletionStorage,
  options: AccountDeletionBatchOptions = {},
): Promise<number> {
  const { limit = DEFAULT_BATCH_LIMIT, signal } = options
  const clock = () => options.now ?? new Date()
  if (signal?.aborted) return 0

  await db.delete(subscriptionCycleUsage).where(sql`${subscriptionCycleUsage.expiresAt} <= ${clock()}`)
  const jobs = await claimPendingJobs(db, limit, clock())
  for (const job of jobs) {
    if (signal?.aborted) break
    await processSingleJob(db, job, storage, clock, signal)
  }
  return jobs.length
}

export function startAccountDeletionWorker(
  processBatch: (signal?: AbortSignal) => Promise<unknown>,
  pollIntervalMs: number,
  onError: () => void = () => {},
) {
  const controller = new AbortController()
  let stopped = false
  let running: Promise<void> | null = null
  let timer: NodeJS.Timeout | undefined

  const scheduleNext = () => {
    if (stopped) return
    timer = setTimeout(() => {
      running = run()
    }, pollIntervalMs)
    timer.unref?.()
  }

  async function run() {
    try {
      await processBatch(controller.signal)
    } catch {
      onError()
    } finally {
      running = null
      scheduleNext()
    }
  }

  scheduleNext()

  return async () => {
    stopped = true
    controller.abort()
    if (timer) clearTimeout(timer)
    if (running) await running
  }
}
