/**
 * [INPUT]: 使用账号和订阅表，接受数据库连接或任务事务。
 * [OUTPUT]: 提供 readSubscriptions。
 * [POS]: 为权益服务读取同一快照内的活跃账号和当前环境订阅。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, desc, eq } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { subscriptions, users } from '../db/schema.js'
export function readSubscriptions(
  db: Pick<ReturnType<typeof createDatabase>['db'], 'select'>,
  userId: string,
  environment: string,
) {
  return db
    .select({ appAccountToken: users.appAccountToken, subscription: subscriptions })
    .from(users)
    .leftJoin(subscriptions, and(eq(subscriptions.userId, users.id), eq(subscriptions.environment, environment)))
    .where(and(eq(users.id, userId), eq(users.status, 'active')))
    .orderBy(desc(subscriptions.expiresAt), desc(subscriptions.lastSignedDate))
}
