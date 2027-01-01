/**
 * [INPUT]: 使用任务、食谱、媒体和调用表，以及食记仓储、额度结算/释放服务与同步发号器。
 * [OUTPUT]: 领取任务、菜名及 traceId、更新整理进度、读取编辑基准并按状态和尝试次数提交终态，同事务结算或释放额度并入箱推送。
 * [POS]: 按尝试次数隔离消费者并拦截已超时终态覆盖。在账号锁内提交失败、实体、编辑记录与额度账本终态。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiJobs, meals, mediaAssets, promptInvocations, recipes } from '../db/schema.js'
import { AppError, errors } from '../lib/errors.js'
import { workerLogger } from '../lib/logger.js'
import {
  type AiJobType,
  createRecipeGenerateJobSchema,
  JOB_TYPES,
  type MealAiJobType,
  type RecipeProgressStage,
} from '../schemas/jobs.js'
import type { PlatingRecognition } from '../schemas/meal.js'
import type { MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import { RECIPE_SCHEMA_VERSION, type RecipeContent } from '../schemas/recipe.js'
import { releaseJobUsage, settleJobUsage } from '../services/usage-service.js'
import { createMealRepository } from './meal-repository.js'
import { enqueuePushOutbox } from './push-outbox-repository.js'
import { allocateNextSyncSeq, lockUserForSync } from './sync-repository.js'

type Database = ReturnType<typeof createDatabase>['db']
type ClaimResult =
  | {
      kind: 'claimed'
      userId: string
      traceId: string | null
      simpleRecipe?: boolean
      sourceText: string | null
      plateSeedId: string | null
      title: string | null
      attemptCount: number
      maxAttempts: number
    }
  | { kind: 'not_found' }
  | { kind: 'already_terminal' }

type Attempt = { jobId: string; userId: string; attemptNumber: number; jobType: MealAiJobType }
type InitialRecognition = {
  replaceSnapshotId?: string
  imageSummary?: string
  exclusionReason?: MealNutritionSnapshot['exclusionReason']
  mealId: string
  name: string
  snapshot: MealNutritionSnapshot | null
  provider: string
  modelName: string
  promptVersion: string
}
type MealJobOutput =
  | {
      jobType: 'meal_edit'
      value: Omit<
        Parameters<ReturnType<typeof createMealRepository>['applyMealEditResultInTransaction']>[1],
        'userId' | 'jobId'
      >
    }
  | { jobType: 'meal_image_analysis' | 'recipe_nutrition'; value: InitialRecognition }
  | {
      jobType: 'plating_recognition'
      value: { targetType: 'meal' | 'recipe'; targetId: string; imageAssetId: string; recognition: PlatingRecognition }
      foregroundRole: 'foreground' | 'plating_foreground' | null
    }

function currentAttempt(attempt: Attempt) {
  return and(
    eq(aiJobs.id, attempt.jobId),
    eq(aiJobs.userId, attempt.userId),
    eq(aiJobs.jobType, attempt.jobType),
    eq(aiJobs.status, 'processing'),
    eq(aiJobs.attemptCount, attempt.attemptNumber),
  )
}

const [recipeGenerate] = JOB_TYPES

function recipeJob(jobId: string) {
  return and(eq(aiJobs.id, jobId), eq(aiJobs.jobType, recipeGenerate))
}

export function createWorkerJobRepository(db: Database) {
  const mealRepository = createMealRepository(db)

  async function claimAiJob(jobId: string, expectedJobType: AiJobType, attemptNumber?: number) {
    const [job] = await db
      .update(aiJobs)
      .set({
        status: 'processing',
        startedAt: sql`now()`,
        progressStage: expectedJobType === 'recipe_generate' ? 'queued' : undefined,
        attemptCount: attemptNumber ?? sql`${aiJobs.attemptCount} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(aiJobs.id, jobId),
          eq(aiJobs.jobType, expectedJobType),
          inArray(aiJobs.status, ['queued', 'processing']),
          attemptNumber === undefined
            ? undefined
            : and(lt(aiJobs.attemptCount, attemptNumber), sql`${aiJobs.maxAttempts} >= ${attemptNumber}`),
        ),
      )
      .returning({
        userId: aiJobs.userId,
        traceId: aiJobs.traceId,
        inputPayload: aiJobs.inputPayload,
        attemptCount: aiJobs.attemptCount,
        maxAttempts: aiJobs.maxAttempts,
        targetEntityType: aiJobs.targetEntityType,
        targetEntityId: aiJobs.targetEntityId,
      })
    return job
  }

  return {
    async claimJob(jobId: string): Promise<ClaimResult> {
      const job = await claimAiJob(jobId, recipeGenerate)

      if (!job) {
        const [existing] = await db
          .select({ id: aiJobs.id, status: aiJobs.status })
          .from(aiJobs)
          .where(recipeJob(jobId))
        return { kind: existing ? 'already_terminal' : 'not_found' }
      }

      const { inputPayload, userId, traceId, attemptCount, maxAttempts } = job
      const sourceText =
        typeof inputPayload === 'object' &&
        inputPayload !== null &&
        'sourceText' in inputPayload &&
        typeof inputPayload.sourceText === 'string'
          ? inputPayload.sourceText
          : null
      const plateSeed = createRecipeGenerateJobSchema.shape.plateSeedId.safeParse(
        typeof inputPayload === 'object' && inputPayload !== null && 'plateSeedId' in inputPayload
          ? inputPayload.plateSeedId
          : null,
      )
      const plateSeedId = plateSeed.success ? (plateSeed.data ?? null) : null
      const title =
        typeof inputPayload === 'object' &&
        inputPayload !== null &&
        'title' in inputPayload &&
        typeof inputPayload.title === 'string'
          ? inputPayload.title
          : null
      const simpleRecipe =
        inputPayload &&
        typeof inputPayload === 'object' &&
        'simpleRecipe' in inputPayload &&
        inputPayload.simpleRecipe === true
      return {
        kind: 'claimed',
        userId,
        traceId,
        attemptCount,
        maxAttempts,
        sourceText,
        plateSeedId,
        title,
        ...(simpleRecipe ? { simpleRecipe: true } : {}),
      }
    },

    async updateProgressStage(jobId: string, stage: RecipeProgressStage, attemptCount: number) {
      await db
        .update(aiJobs)
        .set({ progressStage: stage })
        .where(and(recipeJob(jobId), eq(aiJobs.status, 'processing'), eq(aiJobs.attemptCount, attemptCount)))
    },

    claimAiJob,
    findMealEditContext: mealRepository.findMealEditContext,

    async findReadyImage(userId: string, assetId: string) {
      const [asset] = await db
        .select()
        .from(mediaAssets)
        .where(
          and(
            eq(mediaAssets.id, assetId),
            eq(mediaAssets.userId, userId),
            isNull(mediaAssets.deletedAt),
            eq(mediaAssets.status, 'ready'),
          ),
        )
      return asset
    },

    async recordInvocation(
      input: Omit<typeof promptInvocations.$inferInsert, 'id' | 'jobType' | 'createdAt'> & { jobType?: AiJobType },
    ) {
      await db
        .insert(promptInvocations)
        .values({ ...input, jobType: input.jobType ?? recipeGenerate })
        .onConflictDoNothing({
          target: [promptInvocations.jobId, promptInvocations.attemptNumber],
        })
    },

    async completeMealJob(attempt: Attempt, output: MealJobOutput) {
      const pendingPushLogs: Array<{
        traceId: string | null
        eventType: 'meal_analysis_succeeded'
        targetEntityType: 'meal'
        targetEntityId: string
      }> = []
      const conflict = await db.transaction(async (tx) => {
        await lockUserForSync(tx, attempt.userId)
        const active = currentAttempt(attempt)
        const [job] = await tx
          .select({ id: aiJobs.id, traceId: aiJobs.traceId })
          .from(aiJobs)
          .where(active)
          .for('update')
        if (!job) return

        const { userId, jobId } = attempt
        let resultPayload: Record<string, unknown>
        let mealForPush: { id: string; mealLocalDate: string; title: string | null } | null = null
        if (output.jobType === 'meal_edit') {
          try {
            resultPayload = await mealRepository.applyMealEditResultInTransaction(tx, {
              ...output.value,
              userId,
              jobId,
            })
          } catch (error) {
            if (!(error instanceof AppError) || error.code !== 'MEAL_SNAPSHOT_CONFLICT') throw error
            const errorCode = error.code
            await tx
              .update(aiJobs)
              .set({
                status: 'failed',
                errorCode,
                errorMessage: errors[errorCode].message,
                completedAt: sql`now()`,
                updatedAt: sql`now()`,
              })
              .where(active)
            await mealRepository.markMealEditFailedInTransaction(tx, { userId, jobId, errorCode })
            await releaseJobUsage(tx, [jobId], 'job_failed')
            return errorCode
          }
        } else if (output.jobType === 'plating_recognition') {
          const plating = output.value
          if (plating.targetType === 'meal') {
            await mealRepository.mergePlatingRecognitionInTransaction(tx, {
              userId,
              mealId: plating.targetId,
              imageAssetId: plating.imageAssetId,
              foregroundRole: output.foregroundRole,
              recognition: plating.recognition,
            })
          }
          resultPayload = plating
        } else {
          const { mealId, name: title, snapshot, provider, modelName, promptVersion } = output.value
          const [meal] = await tx
            .select()
            .from(meals)
            .where(and(eq(meals.id, mealId), eq(meals.userId, userId), isNull(meals.deletedAt)))
          const replacement = output.value.replaceSnapshotId
          const conflict = !meal
            ? 'MEAL_NOT_FOUND'
            : replacement
              ? meal.edible === false && meal.currentSnapshotId === replacement
                ? null
                : 'MEAL_SNAPSHOT_CONFLICT'
              : meal.currentSnapshotId || meal.imageRecognitionStatus === 'succeeded'
                ? 'MEAL_ALREADY_ANALYZED'
                : output.jobType === 'recipe_nutrition' && meal.sourceKind !== 'recipe'
                  ? 'MEAL_SOURCE_MISMATCH'
                  : null
          if (conflict) {
            await tx
              .update(aiJobs)
              .set({
                status: 'failed',
                errorCode: conflict,
                errorMessage: errors[conflict].message,
                completedAt: sql`now()`,
                updatedAt: sql`now()`,
              })
              .where(active)
            if (conflict === 'MEAL_SOURCE_MISMATCH') {
              await mealRepository.markInitialRecognitionFailedInTransaction(tx, { userId, mealId })
            }
            await releaseJobUsage(tx, [jobId], 'job_failed')
            return conflict
          }

          // Empty recognition still needs a revision for concurrent voice edits.
          const result = await mealRepository.saveInitialNutritionSnapshotInTransaction(tx, {
            userId,
            mealId,
            replaceSnapshotId: replacement,
            snapshot: snapshot ?? {
              name: title,
              foods: [],
              imageSummary: output.value.imageSummary,
              exclusionReason: output.value.exclusionReason ?? 'uncertain',
            },
            sourceJobId: jobId,
            provider,
            modelName,
            promptVersion,
          })
          const snapshotId = result.snapshot.id
          resultPayload = {
            mealId,
            snapshotId,
            title,
            ...(output.jobType === 'meal_image_analysis' ? { edible: snapshot !== null } : {}),
          }
          if (output.jobType === 'meal_image_analysis' || output.jobType === 'recipe_nutrition') {
            mealForPush = { id: meal.id, mealLocalDate: meal.mealLocalDate, title: title ?? meal.title ?? null }
          }
        }
        await tx
          .update(aiJobs)
          .set({
            status: 'succeeded',
            resultPayload,
            errorCode: null,
            errorMessage: null,
            completedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(active)
        await settleJobUsage(tx, jobId)
        if (mealForPush) {
          const mealTitle = mealForPush.title?.trim()
          await enqueuePushOutbox(tx, {
            userId,
            jobId,
            eventType: 'meal_analysis_succeeded',
            targetEntityType: 'meal',
            targetEntityId: mealForPush.id,
            payload: {
              title: '食不食',
              body: mealTitle ? `${mealTitle}分析完毕，点击查看` : '食记分析已完成，点击查看',
              route: {
                entityType: 'meal',
                entityId: mealForPush.id,
                mealLocalDate: mealForPush.mealLocalDate,
                jobId,
              },
            },
          })
          pendingPushLogs.push({
            traceId: job.traceId,
            eventType: 'meal_analysis_succeeded',
            targetEntityType: 'meal',
            targetEntityId: mealForPush.id,
          })
        }
        return undefined
      })
      for (const item of pendingPushLogs) {
        workerLogger.info({
          event: 'push_outbox_enqueued',
          requestId: item.traceId ?? undefined,
          jobId: attempt.jobId,
          eventType: item.eventType,
          targetEntityType: item.targetEntityType,
          targetEntityId: item.targetEntityId,
        })
      }
      return conflict
    },

    markMealJobFailed(attempt: Attempt, { errorCode, errorMessage }: { errorCode: string; errorMessage: string }) {
      return db.transaction(async (tx) => {
        await lockUserForSync(tx, attempt.userId)
        const [job] = await tx
          .update(aiJobs)
          .set({
            status: 'failed',
            errorCode,
            errorMessage,
            completedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(currentAttempt(attempt))
          .returning({
            type: aiJobs.targetEntityType,
            id: aiJobs.targetEntityId,
          })
        if (!job) return
        await releaseJobUsage(tx, [attempt.jobId], 'job_failed')
        if (attempt.jobType === 'meal_edit') {
          await mealRepository.markMealEditFailedInTransaction(tx, { ...attempt, errorCode })
          return
        }
        if (attempt.jobType === 'plating_recognition' || job.type !== 'meal' || !job.id) return

        const [otherAnalysis] = await tx
          .select({ id: aiJobs.id })
          .from(aiJobs)
          .where(
            and(
              ne(aiJobs.id, attempt.jobId),
              eq(aiJobs.userId, attempt.userId),
              eq(aiJobs.targetEntityType, 'meal'),
              eq(aiJobs.targetEntityId, job.id),
              inArray(aiJobs.jobType, ['meal_image_analysis', 'recipe_nutrition']),
              inArray(aiJobs.status, ['queued', 'processing']),
            ),
          )
          .limit(1)
        if (!otherAnalysis) {
          await mealRepository.markInitialRecognitionFailedInTransaction(tx, { userId: attempt.userId, mealId: job.id })
        }
      })
    },

    async completeJob({
      jobId,
      userId,
      attemptCount,
      sourceText,
      plateSeedId,
      content,
    }: {
      jobId: string
      userId: string
      attemptCount?: number
      sourceText: string
      plateSeedId?: string | null
      content: RecipeContent
    }) {
      const pendingPushLogs: Array<{
        traceId: string | null
        eventType: 'recipe_generate_succeeded'
        targetEntityType: 'recipe'
        targetEntityId: string
      }> = []
      const recipeId = await db.transaction(
        async (tx) => {
          const ownerId = await lockUserForSync(tx, userId)
          const [existing] = await tx
            .select({ id: recipes.id, userId: recipes.userId })
            .from(recipes)
            .where(eq(recipes.sourceJobId, jobId))
          const ownedJob = and(recipeJob(jobId), eq(aiJobs.userId, ownerId))
          const [job] = await tx
            .select({
              id: aiJobs.id,
              status: aiJobs.status,
              attemptCount: aiJobs.attemptCount,
              traceId: aiJobs.traceId,
            })
            .from(aiJobs)
            .where(ownedJob)
            .for('update')
          if (!job || (existing && existing.userId !== ownerId)) throw new Error('当前账号的来源任务或食谱无效')
          if (
            job.status === 'succeeded' &&
            existing &&
            (attemptCount === undefined || job.attemptCount === attemptCount)
          )
            return existing.id
          if (job.status !== 'processing' || (attemptCount !== undefined && job.attemptCount !== attemptCount)) {
            return null
          }

          let recipeId = existing?.id
          if (!recipeId) {
            const syncSeq = await allocateNextSyncSeq(tx, ownerId)
            const [inserted] = await tx
              .insert(recipes)
              .values({
                userId: ownerId,
                sourceJobId: jobId,
                title: content.name,
                sourceText,
                schemaVersion: RECIPE_SCHEMA_VERSION,
                contentJson: content,
                syncSeq,
                plateSeedId: plateSeedId ?? null,
              })
              .returning({ id: recipes.id })
            recipeId = inserted.id
          }

          await tx
            .update(aiJobs)
            .set({
              status: 'succeeded',
              resultRecipeId: recipeId,
              errorCode: null,
              errorMessage: null,
              completedAt: sql`now()`,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                ownedJob,
                eq(aiJobs.status, 'processing'),
                attemptCount === undefined ? undefined : eq(aiJobs.attemptCount, attemptCount),
              ),
            )
          await settleJobUsage(tx, jobId)

          const recipeTitle = content.name.trim()
          await enqueuePushOutbox(tx, {
            userId: ownerId,
            jobId,
            eventType: 'recipe_generate_succeeded',
            targetEntityType: 'recipe',
            targetEntityId: recipeId,
            payload: {
              title: '食不食',
              body: recipeTitle ? `${recipeTitle}已整理好，点击查看` : '食谱已整理好，点击查看',
              route: {
                entityType: 'recipe',
                entityId: recipeId,
                jobId,
              },
            },
          })
          pendingPushLogs.push({
            traceId: job.traceId,
            eventType: 'recipe_generate_succeeded',
            targetEntityType: 'recipe',
            targetEntityId: recipeId,
          })
          return recipeId
        },
        { isolationLevel: 'read committed' },
      )
      for (const item of pendingPushLogs) {
        workerLogger.info({
          event: 'push_outbox_enqueued',
          requestId: item.traceId ?? undefined,
          jobId,
          eventType: item.eventType,
          targetEntityType: item.targetEntityType,
          targetEntityId: item.targetEntityId,
        })
      }
      return recipeId
    },

    async markJobFailed({
      jobId,
      attemptCount,
      errorCode,
      errorMessage,
    }: {
      jobId: string
      attemptCount?: number
      errorCode: string
      errorMessage: string
    }) {
      await db.transaction(async (tx) => {
        const [job] = await tx.select({ userId: aiJobs.userId }).from(aiJobs).where(recipeJob(jobId))
        if (!job) return
        await lockUserForSync(tx, job.userId)
        const [updated] = await tx
          .update(aiJobs)
          .set({
            status: 'failed',
            errorCode,
            errorMessage,
            completedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              recipeJob(jobId),
              eq(aiJobs.status, 'processing'),
              attemptCount === undefined ? undefined : eq(aiJobs.attemptCount, attemptCount),
            ),
          )
          .returning({ id: aiJobs.id })
        if (updated) {
          await releaseJobUsage(tx, [updated.id], 'job_failed')
        }
      })
    },
  }
}
