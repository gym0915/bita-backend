/**
 * [INPUT]: 使用 Drizzle 事务、账号表和 AppError。
 * [OUTPUT]: 提供 lockUserForSync。
 * [POS]: 同步、任务、媒体与设备写入先锁账号，再校验活跃状态。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, isNull } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { users } from '../db/schema.js'

import { AppError } from '../lib/errors.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export async function lockUserForSync(tx: Transaction, userId: string) {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, 'active'), isNull(users.deletedAt)))
    .for('update')
  if (!user) throw new AppError('SESSION_REVOKED')
  return user.id
}
