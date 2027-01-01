/**
 * [INPUT]: 使用产品权益版本、账号、订阅和验签交易表，接受数据库连接或任务事务。
 * [OUTPUT]: 提供产品版本读写和 readSubscriptions。
 * [POS]: 为权益服务读取同一快照内的活跃账号和当前环境订阅。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, desc, eq } from 'drizzle-orm'
import { getBillingConfig } from '../config.js'
import type { createDatabase } from '../db/client.js'
import {
  subscriptions,
  appStoreTransactions as transactions,
  users,
  entitlementVersions as versions,
} from '../db/schema.js'
export function readSubscriptions(
  db: Pick<ReturnType<typeof createDatabase>['db'], 'select'>,
  userId: string,
  environment: string,
) {
  return db
    .select({
      appAccountToken: users.appAccountToken,
      subscription: subscriptions,
      purchaseDate: transactions.purchaseDate,
    })
    .from(users)
    .leftJoin(subscriptions, and(eq(subscriptions.userId, users.id), eq(subscriptions.environment, environment)))
    .leftJoin(
      transactions,
      and(
        eq(transactions.transactionId, subscriptions.latestTransactionId),
        eq(transactions.userId, users.id),
        eq(transactions.environment, subscriptions.environment),
      ),
    )
    .where(and(eq(users.id, userId), eq(users.status, 'active')))
    .orderBy(desc(subscriptions.expiresAt), desc(subscriptions.lastSignedDate))
}

export function initialTerms(productId: string) {
  const c = getBillingConfig()
  return {
    trialQuota: 70,
    paidQuota: c.PRO_MONTHLY_AI_QUOTA,
    maxJobs: c.PRO_MAX_ACTIVE_RECIPE_JOBS,
    maxSelection: c.PRO_MAX_RECIPE_SELECTION,
    maxBurst: c.PRO_MAX_MEAL_PHOTO_BURST,
    dailyEdits: c.PRO_DAILY_MEAL_EDIT_SOFT_LIMIT,
    nutritionStatsScope: 'full_history' as const,
    plateSkins: 'all' as const,
    cycle: productId.endsWith('.yearly') ? ('yearly' as const) : ('monthly' as const),
  }
}
export async function freezeProductTerms(
  db: Pick<ReturnType<typeof createDatabase>['db'], 'insert'>,
  environment: string,
  productId: string,
) {
  await db
    .insert(versions)
    .values({ environment, productId, version: 'v1', from: new Date(0), terms: initialTerms(productId) })
    .onConflictDoNothing()
}
export async function readProductTerms(
  db: Parameters<typeof readSubscriptions>[0],
  environment: string,
  productId: string,
) {
  const rows = await db
    .select()
    .from(versions)
    .where(and(eq(versions.environment, environment), eq(versions.productId, productId)))
  return rows.map(({ from, until, version, terms }) => ({ from, until, version, ...terms }))
}
