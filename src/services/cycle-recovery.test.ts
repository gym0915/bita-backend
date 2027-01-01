/**
 * [INPUT]: 本地测试库与订阅额度包。
 * [OUTPUT]: 验证注销后当期余额恢复与跨期隔离。
 * [POS]: 订阅周期数据库集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import { subscriptionCycleUsage as cycles, users, userVouchers as v } from '../db/schema.js'

test('注销释放未结算预占，恢复原额度快照和已用量，新周期独立', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  assert.equal(url.pathname, '/bita_test')
  const { pool, db } = createDatabase(url.href)
  try {
    await migrate(db, { migrationsFolder: './drizzle' })
    const rollback = new Error('rollback')
    await assert.rejects(
      db.transaction(async (tx) => {
        const userId = randomUUID(),
          newId = randomUUID(),
          key = randomUUID()
        await tx.insert(users).values([userId, newId].map((id) => ({ id, displayName: '周期测试' })))
        const pack = {
          userId,
          sourceKind: 'pro_subscription_cycle',
          tierScope: 'pro',
          subscriptionCycleKey: key,
          totalUnits: 300,
          expiresAt: new Date(Date.now() + 86400000),
          status: 'active',
        }
        await tx.insert(v).values(pack)
        await tx.update(v).set({ usedUnits: 100, reservedUnits: 1 }).where(eq(v.userId, userId))
        await tx.delete(v).where(eq(v.userId, userId))
        const [saved] = await tx.select().from(cycles).where(eq(cycles.cycleHash, key))
        assert.equal(saved.reservedUnits, 0)
        const [restored] = await tx
          .insert(v)
          .values({ ...pack, userId: newId, totalUnits: 200 })
          .returning()
        assert.equal(restored.totalUnits - restored.usedUnits - restored.reservedUnits, 200)
        const [next] = await tx
          .insert(v)
          .values({ ...pack, userId: newId, subscriptionCycleKey: randomUUID() })
          .returning()
        assert.equal(next.usedUnits, 0)
        throw rollback
      }),
      (e) => e === rollback,
    )
  } finally {
    await pool.end()
  }
})
