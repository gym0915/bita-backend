/**
 * [INPUT]: 使用 Drizzle 连接、pushOutbox 表与推送载荷类型。
 * [OUTPUT]: 提供事务内防重入箱、FOR UPDATE SKIP LOCKED 批量认领（含 ai_jobs.trace_id）及状态回写方法。
 * [POS]: 推送发件箱数据访问层。被 worker-job-repository 和 push-dispatcher-service 调用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { eq, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { pushOutbox } from '../db/schema.js'
import type { PushEventType, PushPayload, PushTargetEntityType } from '../schemas/devices.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export type EnqueuePushInput = {
  userId: string
  jobId: string
  eventType: PushEventType
  targetEntityType: PushTargetEntityType
  targetEntityId: string
  payload: PushPayload
}

export async function enqueuePushOutbox(tx: Transaction | Database, input: EnqueuePushInput) {
  await tx
    .insert(pushOutbox)
    .values({
      userId: input.userId,
      jobId: input.jobId,
      eventType: input.eventType,
      targetEntityType: input.targetEntityType,
      targetEntityId: input.targetEntityId,
      payloadJson: input.payload,
      status: 'pending',
    })
    .onConflictDoNothing({ target: [pushOutbox.jobId, pushOutbox.eventType] })
}

export function createPushOutboxRepository(db: Database) {
  return {
    enqueuePush(tx: Transaction | Database, input: EnqueuePushInput) {
      return enqueuePushOutbox(tx, input)
    },
    claimPendingBatch(limit = 20, leaseMs = 60_000, now = new Date()) {
      const leaseUntil = new Date(now.getTime() + leaseMs)
      return db.transaction(async (tx) => {
        const result = await tx.execute<{
          id: string
          user_id: string
          job_id: string
          trace_id: string | null
          event_type: PushEventType
          target_entity_type: PushTargetEntityType
          target_entity_id: string
          payload_json: PushPayload
          attempt_count: number
          max_attempts: number
        }>(sql`
          WITH claimed AS (
            SELECT id
            FROM push_outbox
            WHERE status = 'pending'
              AND next_attempt_at <= ${now}
            ORDER BY next_attempt_at ASC
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE push_outbox p
          SET next_attempt_at = ${leaseUntil},
              updated_at = ${now}
          FROM claimed
          WHERE p.id = claimed.id
          RETURNING
            p.id,
            p.user_id,
            p.job_id,
            (SELECT j.trace_id FROM ai_jobs j WHERE j.id = p.job_id) AS trace_id,
            p.event_type,
            p.target_entity_type,
            p.target_entity_id,
            p.payload_json,
            p.attempt_count,
            p.max_attempts
        `)

        return result.rows.map((row) => ({
          id: row.id,
          userId: row.user_id,
          jobId: row.job_id,
          traceId: row.trace_id,
          eventType: row.event_type,
          targetEntityType: row.target_entity_type,
          targetEntityId: row.target_entity_id,
          payloadJson: row.payload_json,
          attemptCount: row.attempt_count,
          maxAttempts: row.max_attempts,
        }))
      })
    },
    async markSent(id: string, attemptCount: number, now = new Date()) {
      await db
        .update(pushOutbox)
        .set({
          status: 'sent',
          attemptCount,
          lastErrorCode: null,
          sentAt: now,
          updatedAt: now,
        })
        .where(eq(pushOutbox.id, id))
    },
    async markSkipped(id: string, attemptCount: number, errorCode: string | null, now = new Date()) {
      await db
        .update(pushOutbox)
        .set({
          status: 'skipped',
          attemptCount,
          lastErrorCode: errorCode,
          updatedAt: now,
        })
        .where(eq(pushOutbox.id, id))
    },
    async markRetry(id: string, attemptCount: number, errorCode: string, nextAttemptAt: Date, now = new Date()) {
      await db
        .update(pushOutbox)
        .set({
          status: 'pending',
          attemptCount,
          lastErrorCode: errorCode,
          nextAttemptAt,
          updatedAt: now,
        })
        .where(eq(pushOutbox.id, id))
    },
    async markFailed(id: string, attemptCount: number, errorCode: string, now = new Date()) {
      await db
        .update(pushOutbox)
        .set({
          status: 'failed',
          attemptCount,
          lastErrorCode: errorCode,
          updatedAt: now,
        })
        .where(eq(pushOutbox.id, id))
    },
  }
}

export type PushOutboxRepository = ReturnType<typeof createPushOutboxRepository>
