/**
 * [INPUT]: 使用账号锁、任务、目标实体、编辑记录、媒体表和入队回调。
 * [OUTPUT]: 提交任务和查询账号内任务及食谱占位盘图 ID。对话修改同事务写任务、编辑记录与队列。
 * [POS]: 持账号锁核对幂等、基准快照、同食记互斥、并发槽位与配额。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, count, desc, eq, getTableColumns, inArray, isNull, ne, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { createDatabase } from '../db/client.js'
import type { enqueueAiJob, enqueueRecipeGenerateJob } from '../db/queue.js'
import { aiJobs, mealEdits, meals, mediaAssets, recipes } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import type { listJobsQuerySchema, MealJobInput } from '../schemas/jobs.js'
import { assertNoActiveMealEditInTransaction } from './meal-repository.js'
import { lockUserForSync } from './sync-account-lock.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type JobRow = typeof aiJobs.$inferSelect
export type EnqueueRecipeJob = (
  tx: Transaction,
  payload: Parameters<typeof enqueueRecipeGenerateJob>[2],
) => Promise<unknown>
export type EnqueueAiJob = (tx: Transaction, payload: Parameters<typeof enqueueAiJob>[2]) => Promise<unknown>

const { inputPayload, userId: jobOwner, ...summaryColumns } = getTableColumns(aiJobs)
const activeStatuses = ['queued', 'processing'] as const

type Submission = {
  userId: string
  clientRequestId: string
  retryOfJobId?: string
  maxAttempts: number
} & (MealJobInput | { jobType: 'recipe_generate'; payload: { sourceText: string; plateSeedId?: string | null } })

type SubmissionChecks = {
  checkExisting(job: JobRow): void
  checkRetry(job: JobRow | undefined): void
  resolveMaxActiveJobs(userId: string): Promise<number>
  checkQuota(): Promise<void>
}

async function findOwnedJob(db: Pick<Database, 'select'>, userId: string, id: string) {
  const [job] = await db
    .select()
    .from(aiJobs)
    .where(and(eq(aiJobs.id, id), eq(aiJobs.userId, userId)))
  return job
}

async function validateTarget(tx: Transaction, input: Submission & MealJobInput) {
  const { userId, jobType, payload } = input
  const targetEntityType = jobType === 'plating_recognition' ? payload.targetType : 'meal'
  const targetEntityId = jobType === 'plating_recognition' ? payload.targetId : payload.mealId
  const entity = targetEntityType === 'meal' ? meals : recipes
  const [target] = await tx
    .select({ id: entity.id })
    .from(entity)
    .where(and(eq(entity.id, targetEntityId), eq(entity.userId, userId), isNull(entity.deletedAt)))
  if (!target) throw new AppError(targetEntityType === 'meal' ? 'MEAL_NOT_FOUND' : 'RECIPE_NOT_FOUND')

  if (jobType !== 'plating_recognition') {
    const [meal] = await tx
      .select({ sourceKind: meals.sourceKind, currentSnapshotId: meals.currentSnapshotId })
      .from(meals)
      .where(eq(meals.id, targetEntityId))
    if (jobType === 'meal_edit') {
      if (!meal.currentSnapshotId) throw new AppError('MEAL_NO_NUTRITION_SNAPSHOT')
      if (meal.currentSnapshotId !== payload.baseSnapshotId) throw new AppError('MEAL_SNAPSHOT_CONFLICT')
      await assertNoActiveMealEditInTransaction(tx, { userId, mealId: targetEntityId })
    } else {
      if (jobType === 'recipe_nutrition' && meal.sourceKind !== 'recipe') throw new AppError('MEAL_SOURCE_MISMATCH')
      if (meal.currentSnapshotId) throw new AppError('MEAL_ALREADY_ANALYZED')
    }
  }

  if (jobType === 'meal_image_analysis' || jobType === 'plating_recognition') {
    const [asset] = await tx
      .select({ status: mediaAssets.status })
      .from(mediaAssets)
      .where(
        and(eq(mediaAssets.id, payload.imageAssetId), eq(mediaAssets.userId, userId), isNull(mediaAssets.deletedAt)),
      )
    if (!asset) throw new AppError('MEDIA_NOT_FOUND')
    if (asset.status !== 'ready') throw new AppError('MEDIA_NOT_READY')
  }
  return { targetEntityType, targetEntityId } as const
}

export function createJobRepository(db: Database, enqueueRecipe: EnqueueRecipeJob, enqueueAi?: EnqueueAiJob) {
  return {
    submit(input: Submission, checks: SubmissionChecks) {
      const { userId, jobType, clientRequestId, payload, retryOfJobId, maxAttempts } = input
      const isRecipeGenerate = jobType === 'recipe_generate'
      return db.transaction(
        async (tx) => {
          const findExisting = async () => {
            const [job] = await tx
              .select()
              .from(aiJobs)
              .where(
                and(
                  eq(aiJobs.userId, userId),
                  eq(aiJobs.jobType, jobType),
                  eq(aiJobs.clientRequestId, clientRequestId),
                ),
              )
            return job
          }
          const reuse = async (job: JobRow) => {
            checks.checkExisting(job)
            if (jobType !== 'meal_edit') return { created: false, job }
            const [edit] = await tx
              .select({ id: mealEdits.id })
              .from(mealEdits)
              .where(and(eq(mealEdits.userId, userId), eq(mealEdits.sourceJobId, job.id)))
            if (!edit) throw new Error('修改任务缺少编辑记录')
            return { created: false, job, editId: edit.id }
          }
          if (jobType !== 'meal_edit') {
            const existing = await findExisting()
            if (existing) return reuse(existing)
          }

          await lockUserForSync(tx, userId)
          const concurrentJob = await findExisting()
          if (concurrentJob) return reuse(concurrentJob)
          if (retryOfJobId) checks.checkRetry(await findOwnedJob(tx, userId, retryOfJobId))

          const target = isRecipeGenerate ? {} : await validateTarget(tx, input)
          const maxActiveJobs = await checks.resolveMaxActiveJobs(userId)
          const [{ activeCount }] = await tx
            .select({ activeCount: count() })
            .from(aiJobs)
            .where(
              and(
                eq(aiJobs.userId, userId),
                isRecipeGenerate ? eq(aiJobs.jobType, 'recipe_generate') : ne(aiJobs.jobType, 'recipe_generate'),
                inArray(aiJobs.status, activeStatuses),
              ),
            )
          if (activeCount >= maxActiveJobs)
            throw new AppError(
              'TOO_MANY_ACTIVE_JOBS',
              isRecipeGenerate ? undefined : '当前处理中的任务数量已达上限，请等待完成后再试',
            )
          await checks.checkQuota()

          if (jobType === 'meal_image_analysis' || jobType === 'recipe_nutrition') {
            await tx
              .update(meals)
              .set({
                imageRecognitionStatus: 'analyzing',
                updatedAt: sql`now()`,
                initialInputJson:
                  jobType === 'recipe_nutrition'
                    ? sql`coalesce(${meals.initialInputJson}, ${JSON.stringify(payload.mealSnapshot)}::jsonb)`
                    : undefined,
              })
              .where(eq(meals.id, payload.mealId))
          }

          const [job] = await tx
            .insert(aiJobs)
            .values({
              userId,
              jobType,
              clientRequestId,
              retryOfJobId,
              maxAttempts,
              inputPayload: payload,
              ...target,
            })
            .returning()
          let editId: string | undefined
          if (jobType === 'meal_edit') {
            const { mealId, baseSnapshotId, message, followUp } = payload
            const [edit] = await tx
              .insert(mealEdits)
              .values({
                userId,
                mealId,
                baseSnapshotId,
                sourceJobId: job.id,
                instructionText: message,
                followUpContextJson: followUp,
                status: 'running',
              })
              .returning({ id: mealEdits.id })
            editId = edit.id
          }
          const queuePayload = { jobId: job.id, retryLimit: maxAttempts - 1 }
          if (isRecipeGenerate) await enqueueRecipe(tx, queuePayload)
          else {
            if (!enqueueAi) throw new Error('AI 任务入队未配置')
            await enqueueAi(tx, { ...queuePayload, queueName: jobType })
          }
          return { created: true, job, editId }
        },
        { isolationLevel: 'read committed' },
      )
    },
    findOwnedJob(userId: string, id: string) {
      return findOwnedJob(db, userId, id)
    },
    async findActiveRecipe(userId: string, id: string) {
      const [recipe] = await db
        .select({
          id: recipes.id,
          title: recipes.title,
          plateSeedId: recipes.plateSeedId,
          content: recipes.contentJson,
          revision: recipes.revision,
          createdAt: recipes.createdAt,
          updatedAt: recipes.updatedAt,
        })
        .from(recipes)
        .where(and(eq(recipes.id, id), eq(recipes.userId, userId), isNull(recipes.deletedAt)))
      return recipe
    },
    listJobs(
      userId: string,
      { status, type, targetEntityType, targetEntityId, limit }: z.infer<typeof listJobsQuerySchema>,
    ) {
      return db
        .select(summaryColumns)
        .from(aiJobs)
        .where(
          and(
            eq(aiJobs.userId, userId),
            status && inArray(aiJobs.status, status),
            type && inArray(aiJobs.jobType, type),
            targetEntityType && eq(aiJobs.targetEntityType, targetEntityType),
            targetEntityId ? eq(aiJobs.targetEntityId, targetEntityId) : undefined,
          ),
        )
        .orderBy(desc(aiJobs.createdAt), desc(aiJobs.id))
        .limit(limit)
    },
  }
}
