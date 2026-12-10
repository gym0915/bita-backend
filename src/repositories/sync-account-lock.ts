/**
 * [INPUT]: 使用 Drizzle 事务和账号表。
 * [OUTPUT]: 提供 lockUserForSync。
 * [POS]: 同步与媒体事务先锁账号，再修改实体与资产。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { eq } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { users } from '../db/schema.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export async function lockUserForSync(tx: Transaction, userId: string) {
  const [user] = await tx.select({ id: users.id }).from(users)
    .where(eq(users.id, userId)).for('update')
  if (!user) throw new Error('同步账号不存在')
  return user.id
}
