/**
 * [INPUT]: 使用订阅表和 Drizzle 查询。
 * [OUTPUT]: 提供 readOwner、readByUser 和 readDue。
 * [POS]: 为手动和定时对账读取归属、账号订阅与到期批次。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, desc, eq, gt, inArray, lte } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { subscriptions } from '../db/schema.js'

type Database = ReturnType<typeof createDatabase>['db']
export function readOwner(db: Database, originalTransactionId: string) {
  return db
    .select({ userId: subscriptions.userId })
    .from(subscriptions)
    .where(eq(subscriptions.originalTransactionId, originalTransactionId))
    .limit(1)
}
export function readByUser(db: Database, userId: string, environment: string) {
  return db
    .select({
      id: subscriptions.id,
      originalTransactionId: subscriptions.originalTransactionId,
      userId: subscriptions.userId,
    })
    .from(subscriptions)
    .where(and(eq(subscriptions.userId, userId), eq(subscriptions.environment, environment)))
    .orderBy(desc(subscriptions.expiresAt), asc(subscriptions.id))
}
export function readDue(
  db: Database,
  environment: string,
  statuses: readonly string[],
  horizon: Date,
  afterId: string | undefined,
  batchSize: number,
) {
  return db
    .select({
      id: subscriptions.id,
      userId: subscriptions.userId,
      originalTransactionId: subscriptions.originalTransactionId,
    })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.environment, environment),
        inArray(subscriptions.status, [...statuses]),
        lte(subscriptions.expiresAt, horizon),
        ...(afterId ? [gt(subscriptions.id, afterId)] : []),
      ),
    )
    .orderBy(asc(subscriptions.id))
    .limit(batchSize)
}
