/**
 * [INPUT]: 使用食记与媒体引用表，以及食谱同步仓储的账号锁和发号器。
 * [OUTPUT]: 提供食记写入、软删除和引用快照查询。
 * [POS]: 事务内推进食记版本。食记与食谱共用账号内同步序号。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { meals, mediaReferences } from '../db/schema.js'
import { allocateNextSyncSeq, lockUserForSync } from './sync-repository.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type Meal = typeof meals.$inferSelect
type MealInput = Pick<Meal, 'id' | 'userId' | 'mealDate' | 'sourceKind' | 'title' | 'recognitionInputRole' | 'platingJson' | 'pendingStickerBoundsJson'>

function ownedMeal(userId: string, mealId: string) {
  return and(eq(meals.userId, userId), eq(meals.id, mealId))
}

export function createMealRepository(db: Database) {
  return {
    upsertMealInTransaction(tx: Transaction, input: MealInput) {
      const { id, userId, mealDate, sourceKind, title, recognitionInputRole, platingJson, pendingStickerBoundsJson } = input
      const fields = { mealDate, sourceKind, title, recognitionInputRole, platingJson, pendingStickerBoundsJson }
      // 调用方先锁账号。主键冲突时，保存点回滚本次发号。
      return tx.transaction(async (savepoint) => {
        const syncSeq = await allocateNextSyncSeq(savepoint, userId)
        const [meal] = await savepoint.insert(meals).values({ id, userId, ...fields, syncSeq })
          .onConflictDoUpdate({
            target: meals.id,
            set: { ...fields, syncSeq, revision: sql`${meals.revision} + 1`, updatedAt: sql`now()` },
            setWhere: and(eq(meals.userId, userId), isNull(meals.deletedAt)),
          }).returning()
        if (!meal) throw new Error('当前账号的食记不可写入')
        return meal
      })
    },

    async softDeleteMealInTransaction(tx: Transaction, { userId, mealId }: { userId: string; mealId: string }) {
      await lockUserForSync(tx, userId)
      const [existing] = await tx.select().from(meals).where(ownedMeal(userId, mealId))
      if (!existing) return null
      if (existing.deletedAt) return existing

      const syncSeq = await allocateNextSyncSeq(tx, userId)
      const [meal] = await tx.update(meals).set({
        syncSeq, revision: sql`${meals.revision} + 1`, deletedAt: sql`now()`, updatedAt: sql`now()`,
      }).where(ownedMeal(userId, mealId)).returning()
      return meal
    },

    async findMealByIdForUser(userId: string, mealId: string) {
      const rows = await db.select({ meal: meals, reference: mediaReferences }).from(meals)
        .leftJoin(mediaReferences, and(
          eq(mediaReferences.userId, meals.userId), eq(mediaReferences.entityType, 'meal'), eq(mediaReferences.entityId, meals.id),
        )).where(ownedMeal(userId, mealId)).orderBy(asc(mediaReferences.role))
      const first = rows[0]
      if (!first) return null
      return { meal: first.meal, references: rows.flatMap(({ reference }) => reference ? [reference] : []) }
    },
  }
}
