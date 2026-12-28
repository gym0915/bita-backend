/**
 * [INPUT]: 使用任务、食记、营养、编辑、媒体表及同步账号锁与发号器。
 * [OUTPUT]: 保存初始营养、摆盘、可选洞洞墙摆放参数和编辑结果。按账号幂等保存手动编辑。
 * [POS]: 任务仓储与食记服务共用互斥规则。编辑落库复核当前快照，重置归档后续版本。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { isDeepStrictEqual } from 'node:util'
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiJobs, mealEdits, mealNutritionAnalyses, meals, mediaReferences } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import { DEFAULT_MEAL_TIMEZONE, formatLocalDateInTimezone, type PlatingRecognition } from '../schemas/meal.js'
import {
  applyManualEdits,
  computeMealNutritionTotals,
  type ManualEditMealNutrition,
  MEAL_NUTRITION_FORMAT_VERSION,
  type MealEditResponsePayload,
  type MealNutritionSnapshot,
  mealNutritionSnapshotSchema,
} from '../schemas/meal-nutrition.js'
import { allocateNextSyncSeq, loadMealImages, loadMealNutritionAnalyses, lockUserForSync } from './sync-repository.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type Meal = typeof meals.$inferSelect
type MealInput = Pick<
  Meal,
  'id' | 'userId' | 'mealDate' | 'sourceKind' | 'recognitionInputRole' | 'platingJson' | 'pendingStickerBoundsJson'
> &
  Partial<
    Pick<Meal, 'mealLocalDate' | 'mealTimezone' | 'photoTakenAt' | 'title' | 'initialInputJson' | 'wallPlacementJson'>
  >
type MealIdentity = { userId: string; mealId: string }
type InitialNutritionInput = MealIdentity & {
  replaceSnapshotId?: string
  snapshot: MealNutritionSnapshot
} & Partial<Pick<typeof mealNutritionAnalyses.$inferInsert, 'sourceJobId' | 'provider' | 'modelName' | 'promptVersion'>>
type InitialRecognitionFields = Pick<Meal, 'currentSnapshotId' | 'title' | 'edible' | 'initialSummary'>

function ownedMeal(userId: string, mealId: string) {
  return and(eq(meals.userId, userId), eq(meals.id, mealId))
}

function activeOwnedMeal({ userId, mealId }: MealIdentity) {
  return and(ownedMeal(userId, mealId), isNull(meals.deletedAt))
}

function activeMealSnapshots({ userId, mealId }: MealIdentity) {
  return and(
    eq(mealNutritionAnalyses.userId, userId),
    eq(mealNutritionAnalyses.mealId, mealId),
    isNull(mealNutritionAnalyses.deletedAt),
  )
}

export async function assertNoActiveMealEditInTransaction(tx: Transaction, { userId, mealId }: MealIdentity) {
  const [job] = await tx
    .select({ id: aiJobs.id })
    .from(aiJobs)
    .where(
      and(
        eq(aiJobs.userId, userId),
        eq(aiJobs.jobType, 'meal_edit'),
        eq(aiJobs.targetEntityType, 'meal'),
        eq(aiJobs.targetEntityId, mealId),
        inArray(aiJobs.status, ['queued', 'processing']),
      ),
    )
    .limit(1)
  if (job) throw new AppError('MEAL_EDIT_IN_PROGRESS')
}

function runningEdit(userId: string, jobId: string) {
  return and(
    eq(mealEdits.userId, userId),
    eq(mealEdits.sourceJobId, jobId),
    eq(mealEdits.status, 'running'),
    isNull(mealEdits.deletedAt),
  )
}

function mealWithoutSnapshot({ userId, mealId }: MealIdentity) {
  return and(ownedMeal(userId, mealId), isNull(meals.deletedAt), isNull(meals.currentSnapshotId))
}

async function saveInitialRecognition(tx: Transaction, identity: MealIdentity, fields: InitialRecognitionFields) {
  const syncSeq = await allocateNextSyncSeq(tx, identity.userId)
  const [meal] = await tx
    .update(meals)
    .set({
      ...fields,
      imageRecognitionStatus: 'succeeded',
      syncSeq,
      revision: sql`${meals.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(mealWithoutSnapshot(identity))
    .returning()
  if (!meal) throw new Error('食记无法保存初始识别结果')
  return meal
}

export function createMealRepository(db: Database) {
  return {
    upsertMealInTransaction(tx: Transaction, input: MealInput) {
      const {
        id,
        userId,
        mealDate,
        sourceKind,
        title,
        recognitionInputRole,
        platingJson,
        pendingStickerBoundsJson,
        wallPlacementJson,
        mealLocalDate,
        mealTimezone,
        photoTakenAt,
        initialInputJson,
      } = input
      const fields = {
        mealDate,
        sourceKind,
        title,
        recognitionInputRole,
        platingJson,
        pendingStickerBoundsJson,
        ...(wallPlacementJson === undefined ? {} : { wallPlacementJson }),
        mealLocalDate,
        mealTimezone,
        photoTakenAt,
        initialInputJson,
      }
      const timezone = mealTimezone ?? DEFAULT_MEAL_TIMEZONE
      // 调用方先锁账号。主键冲突时，保存点回滚本次发号。
      return tx.transaction(async (savepoint) => {
        const syncSeq = await allocateNextSyncSeq(savepoint, userId)
        const [meal] = await savepoint
          .insert(meals)
          .values({
            ...fields,
            id,
            userId,
            syncSeq,
            mealLocalDate: mealLocalDate ?? formatLocalDateInTimezone(mealDate, timezone),
            mealTimezone: timezone,
          })
          .onConflictDoUpdate({
            target: meals.id,
            set: { ...fields, syncSeq, revision: sql`${meals.revision} + 1`, updatedAt: sql`now()` },
            setWhere: and(eq(meals.userId, userId), isNull(meals.deletedAt)),
          })
          .returning()
        if (!meal) throw new Error('当前账号的食记不可写入')
        return meal
      })
    },

    // 调用方持有账号锁。保存点将快照、营养指针和发号一起回滚。
    saveInitialNutritionSnapshotInTransaction(tx: Transaction, input: InitialNutritionInput) {
      const { userId, mealId, snapshot, sourceJobId, provider, modelName, promptVersion } = input
      const identity = { userId, mealId }
      return tx.transaction(async (savepoint) => {
        if (input.replaceSnapshotId) {
          await assertNoActiveMealEditInTransaction(savepoint, identity)
          const [previous] = await savepoint
            .update(meals)
            .set({ currentSnapshotId: null })
            .where(
              and(
                activeOwnedMeal(identity),
                eq(meals.edible, false),
                eq(meals.currentSnapshotId, input.replaceSnapshotId),
              ),
            )
            .returning({ id: meals.id })
          if (!previous) throw new AppError('MEAL_SNAPSHOT_CONFLICT')
          await savepoint
            .update(mealNutritionAnalyses)
            .set({ deletedAt: sql`now()` })
            .where(activeMealSnapshots(identity))
          await savepoint
            .update(mealEdits)
            .set({ deletedAt: sql`now()` })
            .where(and(eq(mealEdits.mealId, mealId), eq(mealEdits.userId, userId), isNull(mealEdits.deletedAt)))
        }
        const [target] = await savepoint.select({ id: meals.id }).from(meals).where(mealWithoutSnapshot(identity))
        if (!target) throw new Error('食记无法保存初始识别结果')
        const snapshotJson = mealNutritionSnapshotSchema.parse(snapshot)
        const [snapshotRow] = await savepoint
          .insert(mealNutritionAnalyses)
          .values({
            ...identity,
            version: 1,
            sourceJobId,
            formatVersion: MEAL_NUTRITION_FORMAT_VERSION,
            provider,
            modelName,
            promptVersion,
            snapshotJson,
            ...computeMealNutritionTotals(snapshotJson),
          })
          .returning()
        const meal = await saveInitialRecognition(savepoint, identity, {
          currentSnapshotId: snapshotRow.id,
          title: snapshotJson.name,
          edible: !snapshotJson.exclusionReason,
          initialSummary: snapshotJson.imageSummary ?? null,
        })
        return { meal, snapshot: snapshotRow }
      })
    },

    // 调用方持有账号锁。不可食用结果只写食记。
    saveInedibleRecognitionInTransaction(
      tx: Transaction,
      { userId, mealId, title }: MealIdentity & { title: string | null },
    ) {
      return tx.transaction((savepoint) =>
        saveInitialRecognition(
          savepoint,
          { userId, mealId },
          {
            currentSnapshotId: null,
            title,
            edible: false,
            initialSummary: null,
          },
        ),
      )
    },

    async mergePlatingRecognitionInTransaction(
      tx: Transaction,
      {
        userId,
        mealId,
        imageAssetId,
        foregroundRole,
        recognition,
      }: MealIdentity & {
        imageAssetId: string
        foregroundRole: 'foreground' | 'plating_foreground' | null
        recognition: PlatingRecognition
      },
    ) {
      const activeMeal = and(ownedMeal(userId, mealId), isNull(meals.deletedAt))
      const [meal] = await tx.select({ plating: meals.platingJson }).from(meals).where(activeMeal)
      if (
        !meal ||
        meal.plating?.disabled ||
        (meal.plating?.foregroundAssetId && meal.plating.foregroundAssetId !== imageAssetId)
      )
        return

      const role = meal.plating?.foregroundRole ?? foregroundRole
      const bindings = await tx
        .select({ assetId: mediaReferences.mediaAssetId })
        .from(mediaReferences)
        .where(
          and(
            eq(mediaReferences.userId, userId),
            eq(mediaReferences.entityType, 'meal'),
            eq(mediaReferences.entityId, mealId),
            role ? eq(mediaReferences.role, role) : inArray(mediaReferences.role, ['foreground', 'plating_foreground']),
          ),
        )
      if (bindings.length && !bindings.some(({ assetId }) => assetId === imageAssetId)) return

      const syncSeq = await allocateNextSyncSeq(tx, userId)
      await tx
        .update(meals)
        .set({
          platingJson: {
            disabled: false,
            vesselId: null,
            placement: null,
            foregroundRole: null,
            foregroundAssetId: null,
            ...meal.plating,
            recognition,
          },
          syncSeq,
          revision: sql`${meals.revision} + 1`,
          updatedAt: sql`now()`,
        })
        .where(activeMeal)
    },

    async markInitialRecognitionFailedInTransaction(tx: Transaction, identity: MealIdentity) {
      const analyzing = and(mealWithoutSnapshot(identity), eq(meals.imageRecognitionStatus, 'analyzing'))
      const [meal] = await tx.select({ id: meals.id }).from(meals).where(analyzing)
      if (!meal) return

      const syncSeq = await allocateNextSyncSeq(tx, identity.userId)
      await tx
        .update(meals)
        .set({
          imageRecognitionStatus: 'failed',
          syncSeq,
          revision: sql`${meals.revision} + 1`,
          updatedAt: sql`now()`,
        })
        .where(analyzing)
    },

    async findMealEditContext(identity: MealIdentity & { jobId: string; baseSnapshotId: string }) {
      const { userId, mealId, jobId, baseSnapshotId } = identity
      const [context] = await db
        .select({ edit: mealEdits, snapshot: mealNutritionAnalyses.snapshotJson })
        .from(mealEdits)
        .innerJoin(meals, and(eq(meals.id, mealEdits.mealId), activeOwnedMeal(identity)))
        .innerJoin(
          mealNutritionAnalyses,
          and(eq(mealNutritionAnalyses.id, mealEdits.baseSnapshotId), activeMealSnapshots(identity)),
        )
        .where(
          and(runningEdit(userId, jobId), eq(mealEdits.mealId, mealId), eq(mealEdits.baseSnapshotId, baseSnapshotId)),
        )
      return context
    },

    async applyMealEditResultInTransaction(
      tx: Transaction,
      input: MealIdentity & {
        jobId: string
        editId: string
        baseSnapshotId: string
        snapshot: MealNutritionSnapshot | null
        response: MealEditResponsePayload
        provider: string | null
        modelName: string | null
        promptVersion: string | null
      },
    ) {
      const { userId, mealId, jobId, editId, baseSnapshotId, snapshot, response, provider, modelName, promptVersion } =
        input
      const activeMeal = activeOwnedMeal(input)
      const [meal] = await tx.select({ currentSnapshotId: meals.currentSnapshotId }).from(meals).where(activeMeal)
      if (!meal || meal.currentSnapshotId !== baseSnapshotId) throw new AppError('MEAL_SNAPSHOT_CONFLICT')

      const [base] = await tx
        .select({ version: mealNutritionAnalyses.version, formatVersion: mealNutritionAnalyses.formatVersion })
        .from(mealNutritionAnalyses)
        .where(and(activeMealSnapshots(input), eq(mealNutritionAnalyses.id, baseSnapshotId)))
      const editFilter = and(
        runningEdit(userId, jobId),
        eq(mealEdits.id, editId),
        eq(mealEdits.mealId, mealId),
        eq(mealEdits.baseSnapshotId, baseSnapshotId),
      )
      const [edit] = await tx
        .select({ id: mealEdits.id, instructionText: mealEdits.instructionText })
        .from(mealEdits)
        .where(editFilter)
      if (!base || !edit) throw new AppError('MEAL_SNAPSHOT_CONFLICT')

      let resultSnapshotId: string | null = null
      if (snapshot) {
        const [saved] = await tx
          .insert(mealNutritionAnalyses)
          .values({
            mealId,
            userId,
            previousSnapshotId: baseSnapshotId,
            sourceJobId: jobId,
            version: base.version + 1,
            formatVersion: base.formatVersion,
            snapshotJson: snapshot,
            provider,
            modelName,
            promptVersion,
            ...computeMealNutritionTotals(snapshot),
          })
          .returning({ id: mealNutritionAnalyses.id })
        resultSnapshotId = saved.id
      }

      const syncSeq = await allocateNextSyncSeq(tx, userId)
      await tx
        .update(meals)
        .set({
          syncSeq,
          updatedAt: sql`now()`,
          ...(snapshot
            ? {
                currentSnapshotId: resultSnapshotId,
                edible: true,
                title: snapshot.name,
                revision: sql`${meals.revision} + 1`,
              }
            : {}),
        })
        .where(activeMeal)
      const editStatus = snapshot ? 'succeeded' : 'unchanged'
      await tx
        .update(mealEdits)
        .set({ status: editStatus, resultSnapshotId, responseJson: response, updatedAt: sql`now()` })
        .where(editFilter)
      return {
        mealId,
        editId,
        editStatus,
        instructionText: edit.instructionText,
        baseSnapshotId,
        resultSnapshotId,
        response,
      }
    },

    async markMealEditFailedInTransaction(
      tx: Transaction,
      {
        userId,
        jobId,
        errorCode,
      }: {
        userId: string
        jobId: string
        errorCode: string
      },
    ) {
      await tx
        .update(mealEdits)
        .set({ status: 'failed', errorCode, updatedAt: sql`now()` })
        .where(runningEdit(userId, jobId))
    },

    applyManualMealEdit(input: MealIdentity & ManualEditMealNutrition) {
      return db.transaction(async (tx) => {
        const { userId, mealId, clientRequestId, baseSnapshotId, edits } = input
        await lockUserForSync(tx, userId)
        const [prior] = await tx
          .select()
          .from(mealNutritionAnalyses)
          .where(
            and(eq(mealNutritionAnalyses.userId, userId), eq(mealNutritionAnalyses.clientRequestId, clientRequestId)),
          )
        if (prior && (prior.mealId !== mealId || prior.previousSnapshotId !== baseSnapshotId)) {
          throw new AppError('IDEMPOTENCY_CONFLICT')
        }
        const fields = { revision: meals.revision, syncSeq: meals.syncSeq }
        const [meal] = await tx
          .select({ ...fields, currentSnapshotId: meals.currentSnapshotId })
          .from(meals)
          .where(activeOwnedMeal(input))
        if (!meal) throw new AppError('MEAL_NOT_FOUND')
        const current = { mealId, revision: meal.revision, syncSeq: meal.syncSeq }
        if (prior) return { ...current, unchanged: false, analysis: prior }
        await assertNoActiveMealEditInTransaction(tx, input)
        if (!meal.currentSnapshotId) throw new AppError('MEAL_NO_NUTRITION_SNAPSHOT')
        if (meal.currentSnapshotId !== baseSnapshotId) throw new AppError('MEAL_SNAPSHOT_CONFLICT')
        const [base] = await tx
          .select()
          .from(mealNutritionAnalyses)
          .where(and(activeMealSnapshots(input), eq(mealNutritionAnalyses.id, baseSnapshotId)))
        if (!base) throw new AppError('MEAL_SNAPSHOT_CONFLICT')
        const snapshotJson = applyManualEdits(base.snapshotJson, edits)
        if (isDeepStrictEqual(snapshotJson, base.snapshotJson)) return { ...current, unchanged: true, analysis: base }
        const [analysis] = await tx
          .insert(mealNutritionAnalyses)
          .values({
            userId,
            mealId,
            clientRequestId,
            previousSnapshotId: baseSnapshotId,
            version: base.version + 1,
            formatVersion: MEAL_NUTRITION_FORMAT_VERSION,
            provider: 'manual',
            snapshotJson,
            ...computeMealNutritionTotals(snapshotJson),
          })
          .returning()
        const syncSeq = await allocateNextSyncSeq(tx, userId)
        const [updated] = await tx
          .update(meals)
          .set({
            currentSnapshotId: analysis.id,
            revision: meal.revision + 1,
            syncSeq,
            updatedAt: sql`now()`,
          })
          .where(activeOwnedMeal(input))
          .returning(fields)
        return { mealId, ...updated, unchanged: false, analysis }
      })
    },

    resetMealNutrition(identity: MealIdentity) {
      return db.transaction(async (tx) => {
        await lockUserForSync(tx, identity.userId)
        const activeMeal = activeOwnedMeal(identity)
        const [meal] = await tx.select().from(meals).where(activeMeal)
        if (!meal) throw new AppError('MEAL_NOT_FOUND')
        await assertNoActiveMealEditInTransaction(tx, identity)

        const activeSnapshots = activeMealSnapshots(identity)
        const [initial] = await tx
          .select()
          .from(mealNutritionAnalyses)
          .where(and(activeSnapshots, eq(mealNutritionAnalyses.version, 1)))
        if (!initial) throw new AppError('MEAL_INITIAL_SNAPSHOT_MISSING')

        const archivedSnapshots = await tx
          .update(mealNutritionAnalyses)
          .set({ deletedAt: sql`now()` })
          .where(and(activeSnapshots, gt(mealNutritionAnalyses.version, 1)))
        const archivedEdits = await tx
          .update(mealEdits)
          .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
          .where(
            and(
              eq(mealEdits.mealId, identity.mealId),
              eq(mealEdits.userId, identity.userId),
              isNull(mealEdits.deletedAt),
            ),
          )
        if (
          meal.currentSnapshotId === initial.id &&
          meal.title === initial.snapshotJson.name &&
          !archivedSnapshots.rowCount &&
          !archivedEdits.rowCount
        )
          return meal

        const syncSeq = await allocateNextSyncSeq(tx, identity.userId)
        const [reset] = await tx
          .update(meals)
          .set({
            currentSnapshotId: initial.id,
            edible: !initial.snapshotJson.exclusionReason,
            title: initial.snapshotJson.name,
            syncSeq,
            revision: sql`${meals.revision} + 1`,
            updatedAt: sql`now()`,
          })
          .where(activeMeal)
          .returning()
        return reset
      })
    },

    async softDeleteMealInTransaction(tx: Transaction, { userId, mealId }: { userId: string; mealId: string }) {
      await lockUserForSync(tx, userId)
      const [existing] = await tx.select().from(meals).where(ownedMeal(userId, mealId))
      if (!existing) return null
      if (existing.deletedAt) return existing

      const syncSeq = await allocateNextSyncSeq(tx, userId)
      const [meal] = await tx
        .update(meals)
        .set({
          syncSeq,
          revision: sql`${meals.revision} + 1`,
          deletedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(ownedMeal(userId, mealId))
        .returning()
      return meal
    },

    async findMealByIdForUser(userId: string, mealId: string) {
      const rows = await db
        .select({ meal: meals, reference: mediaReferences })
        .from(meals)
        .leftJoin(
          mediaReferences,
          and(
            eq(mediaReferences.userId, meals.userId),
            eq(mediaReferences.entityType, 'meal'),
            eq(mediaReferences.entityId, meals.id),
          ),
        )
        .where(ownedMeal(userId, mealId))
        .orderBy(asc(mediaReferences.role))
      const first = rows[0]
      if (!first) return null
      return { meal: first.meal, references: rows.flatMap(({ reference }) => (reference ? [reference] : [])) }
    },

    findMealNutritionContextForUser(userId: string, mealId: string) {
      return db.transaction(
        async (tx) => {
          const [meal] = await tx
            .select()
            .from(meals)
            .where(and(ownedMeal(userId, mealId), isNull(meals.deletedAt)))
          if (!meal) return null
          const images = await loadMealImages(tx, userId, [meal.id])
          const nutritionAnalyses = await loadMealNutritionAnalyses(tx, userId, [meal.id])
          const edits = await tx
            .select()
            .from(mealEdits)
            .where(and(eq(mealEdits.userId, userId), eq(mealEdits.mealId, meal.id), isNull(mealEdits.deletedAt)))
            .orderBy(asc(mealEdits.createdAt), asc(mealEdits.id))
          return {
            meal,
            images: images.get(meal.id) ?? [],
            nutritionAnalyses: nutritionAnalyses.get(meal.id) ?? [],
            edits,
          }
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      )
    },
  }
}
