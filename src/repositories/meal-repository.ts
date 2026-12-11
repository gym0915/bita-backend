/**
 * [INPUT]: 使用食记、营养、编辑、媒体表和同步仓储的账号锁与发号器。
 * [OUTPUT]: 提供食记写入、软删除、初始识别落库和营养上下文查询。
 * [POS]: 在同一事务推进营养指针和食记版本。食记与食谱共用账号内同步序号。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { mealEdits, mealNutritionAnalyses, meals, mediaReferences } from '../db/schema.js'
import { DEFAULT_MEAL_TIMEZONE, formatLocalDateInTimezone } from '../schemas/meal.js'
import { computeMealNutritionTotals, mealNutritionSnapshotSchema, type MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import { allocateNextSyncSeq, loadMealImages, loadMealNutritionAnalyses, lockUserForSync } from './sync-repository.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type Meal = typeof meals.$inferSelect
type MealInput = Pick<Meal, 'id' | 'userId' | 'mealDate' | 'sourceKind' | 'recognitionInputRole' | 'platingJson' | 'pendingStickerBoundsJson'>
  & Partial<Pick<Meal, 'mealLocalDate' | 'mealTimezone' | 'photoTakenAt' | 'title' | 'initialInputJson'>>
type MealIdentity = { userId: string; mealId: string }
type InitialNutritionInput = MealIdentity & {
  snapshot: MealNutritionSnapshot
} & Partial<Pick<typeof mealNutritionAnalyses.$inferInsert, 'sourceJobId' | 'formatVersion' | 'provider' | 'modelName' | 'promptVersion'>>
type InitialRecognitionFields = Pick<Meal, 'currentSnapshotId' | 'title' | 'edible' | 'initialSummary'>

function ownedMeal(userId: string, mealId: string) {
  return and(eq(meals.userId, userId), eq(meals.id, mealId))
}

function mealWithoutSnapshot({ userId, mealId }: MealIdentity) {
  return and(ownedMeal(userId, mealId), isNull(meals.deletedAt), isNull(meals.currentSnapshotId))
}

async function saveInitialRecognition(tx: Transaction, identity: MealIdentity, fields: InitialRecognitionFields) {
  const syncSeq = await allocateNextSyncSeq(tx, identity.userId)
  const [meal] = await tx.update(meals).set({
    ...fields, imageRecognitionStatus: 'succeeded', syncSeq,
    revision: sql`${meals.revision} + 1`, updatedAt: sql`now()`,
  }).where(mealWithoutSnapshot(identity)).returning()
  if (!meal) throw new Error('食记无法保存初始识别结果')
  return meal
}

export function createMealRepository(db: Database) {
  return {
    upsertMealInTransaction(tx: Transaction, input: MealInput) {
      const {
        id, userId, mealDate, sourceKind, title, recognitionInputRole, platingJson, pendingStickerBoundsJson,
        mealLocalDate, mealTimezone, photoTakenAt, initialInputJson,
      } = input
      const fields = {
        mealDate, sourceKind, title, recognitionInputRole, platingJson, pendingStickerBoundsJson,
        mealLocalDate, mealTimezone, photoTakenAt, initialInputJson,
      }
      const timezone = mealTimezone ?? DEFAULT_MEAL_TIMEZONE
      // 调用方先锁账号。主键冲突时，保存点回滚本次发号。
      return tx.transaction(async (savepoint) => {
        const syncSeq = await allocateNextSyncSeq(savepoint, userId)
        const [meal] = await savepoint.insert(meals).values({
          ...fields, id, userId, syncSeq,
          mealLocalDate: mealLocalDate ?? formatLocalDateInTimezone(mealDate, timezone),
          mealTimezone: timezone,
        })
          .onConflictDoUpdate({
            target: meals.id,
            set: { ...fields, syncSeq, revision: sql`${meals.revision} + 1`, updatedAt: sql`now()` },
            setWhere: and(eq(meals.userId, userId), isNull(meals.deletedAt)),
          }).returning()
        if (!meal) throw new Error('当前账号的食记不可写入')
        return meal
      })
    },

    // 调用方持有账号锁。保存点将快照、营养指针和发号一起回滚。
    saveInitialNutritionSnapshotInTransaction(tx: Transaction, input: InitialNutritionInput) {
      const { userId, mealId, snapshot, sourceJobId, formatVersion, provider, modelName, promptVersion } = input
      const identity = { userId, mealId }
      return tx.transaction(async (savepoint) => {
        const [target] = await savepoint.select({ id: meals.id }).from(meals).where(mealWithoutSnapshot(identity))
        if (!target) throw new Error('食记无法保存初始识别结果')
        const snapshotJson = mealNutritionSnapshotSchema.parse(snapshot)
        const [snapshotRow] = await savepoint.insert(mealNutritionAnalyses).values({
          ...identity, version: 1, sourceJobId, formatVersion, provider, modelName, promptVersion, snapshotJson,
          ...computeMealNutritionTotals(snapshotJson),
        }).returning()
        const meal = await saveInitialRecognition(savepoint, identity, {
          currentSnapshotId: snapshotRow.id, title: snapshotJson.name, edible: true, initialSummary: snapshotJson.summary,
        })
        return { meal, snapshot: snapshotRow }
      })
    },

    // 调用方持有账号锁。不可食用结果只写食记。
    saveInedibleRecognitionInTransaction(
      tx: Transaction,
      { userId, mealId, title, summary }: MealIdentity & { title: string | null; summary: string | null },
    ) {
      return tx.transaction((savepoint) => saveInitialRecognition(savepoint, { userId, mealId }, {
        currentSnapshotId: null, title, edible: false, initialSummary: summary,
      }))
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

    findMealNutritionContextForUser(userId: string, mealId: string) {
      return db.transaction(async (tx) => {
        const [meal] = await tx.select().from(meals).where(and(ownedMeal(userId, mealId), isNull(meals.deletedAt)))
        if (!meal) return null
        const images = await loadMealImages(tx, userId, [meal.id])
        const nutritionAnalyses = await loadMealNutritionAnalyses(tx, userId, [meal.id])
        const edits = await tx.select().from(mealEdits).where(and(
          eq(mealEdits.userId, userId), eq(mealEdits.mealId, meal.id), isNull(mealEdits.deletedAt),
        )).orderBy(asc(mealEdits.createdAt), asc(mealEdits.id))
        return { meal, images: images.get(meal.id) ?? [], nutritionAnalyses: nutritionAnalyses.get(meal.id) ?? [], edits }
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
    },
  }
}
