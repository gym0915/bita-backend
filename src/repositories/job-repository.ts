/**
 * [INPUT]: 使用账号锁、任务、目标实体、编辑记录、食记与媒体表、额度预占/释放服务和入队回调。
 * [OUTPUT]: 提交任务并同事务预占额度、查询账号内任务、确认分诊并批量预占派发子任务，按阈值原子收口超时任务并释放额度。
 * [POS]: 复用失败入谱任务的原文、菜名和占位盘图。持账号锁串行化幂等、免费开关、差异化并发、额度预占与超时收口联动。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, getTableColumns, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { createDatabase } from '../db/client.js'
import type { enqueueAiJob, enqueueRecipeGenerateJob } from '../db/queue.js'
import { aiJobs, mealEdits, meals, mediaAssets, recipes } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import {
  type AiJobType,
  type confirmTriageSchema,
  type listJobsQuerySchema,
  type MealJobInput,
  triageResultSchema,
} from '../schemas/jobs.js'
import {
  evaluateJobPolicyContext,
  prepareUsageReservation,
  recordUsageReservation,
  releaseJobUsage,
  resolveRecipeConcurrencyPolicy,
  throwRecipeConcurrencyLimit,
} from '../services/usage-service.js'
import { assertNoActiveMealEditInTransaction, createMealRepository } from './meal-repository.js'
import { lockUserForSync } from './sync-account-lock.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type JobRow = typeof aiJobs.$inferSelect
export type EnqueueRecipeJob = (
  tx: Transaction,
  payload: Parameters<typeof enqueueRecipeGenerateJob>[2],
) => Promise<unknown>
export type EnqueueAiJob = (tx: Transaction, payload: Parameters<typeof enqueueAiJob>[2]) => Promise<unknown>

const { userId: jobOwner, ...summaryColumns } = getTableColumns(aiJobs)
const activeStatuses = ['queued', 'processing'] as const

export const JOB_TIMEOUT_ERRORS = {
  queued: { code: 'JOB_QUEUE_TIMEOUT', message: '服务繁忙，请稍后重试', event: 'job_queue_timed_out' },
  processing: { code: 'JOB_PROCESSING_TIMEOUT', message: '处理超时，请稍后重试', event: 'job_processing_timed_out' },
} as const

export type JobTimeoutKind = keyof typeof JOB_TIMEOUT_ERRORS
export type JobTimeoutThresholds = {
  queueTimeoutMs: number
  processingStaleMs: number
}
export type ExpiredJobRecord = {
  jobId: string
  jobType: AiJobType
  kind: JobTimeoutKind
  errorCode: (typeof JOB_TIMEOUT_ERRORS)[JobTimeoutKind]['code']
}

type Submission = {
  userId: string
  clientRequestId: string
  traceId?: string | null
  retryOfJobId?: string
  maxAttempts: number
} & (
  | MealJobInput
  | { jobType: 'recipe_generate'; payload: { sourceText?: string; plateSeedId?: string | null } }
  | { jobType: 'recipe_triage'; payload: { sourceText: string; plateSeedId?: string | null } }
)

type SubmissionChecks = {
  checkExisting(job: JobRow, payload: Submission['payload']): void
  checkRetry(job: JobRow | undefined): void
  resolveMaxActiveJobs?: (userId: string) => Promise<number>
  maxActiveMealJobs?: number
  checkQuota?: () => Promise<void>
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
      .select({ edible: meals.edible, sourceKind: meals.sourceKind, currentSnapshotId: meals.currentSnapshotId })
      .from(meals)
      .where(eq(meals.id, targetEntityId))
    if (jobType === 'meal_edit') {
      if (!meal.currentSnapshotId) throw new AppError('MEAL_NO_NUTRITION_SNAPSHOT')
      if (meal.currentSnapshotId !== payload.baseSnapshotId) throw new AppError('MEAL_SNAPSHOT_CONFLICT')
      await assertNoActiveMealEditInTransaction(tx, { userId, mealId: targetEntityId })
    } else {
      if (jobType === 'recipe_nutrition' && meal.sourceKind !== 'recipe') throw new AppError('MEAL_SOURCE_MISMATCH')
      if (jobType === 'meal_image_analysis' && payload.replaceSnapshotId) {
        if (meal.edible !== false || meal.currentSnapshotId !== payload.replaceSnapshotId)
          throw new AppError('MEAL_SNAPSHOT_CONFLICT')
        await assertNoActiveMealEditInTransaction(tx, { userId, mealId: targetEntityId })
      } else if (meal.currentSnapshotId) throw new AppError('MEAL_ALREADY_ANALYZED')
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
  const mealRepository = createMealRepository(db)

  function computeCutoffs(now: Date, thresholds: JobTimeoutThresholds) {
    return {
      queueCutoff: new Date(now.getTime() - thresholds.queueTimeoutMs),
      processingCutoff: new Date(now.getTime() - thresholds.processingStaleMs),
    }
  }

  async function expireUserTimedOutJobsInTransaction(
    userId: string,
    thresholds: JobTimeoutThresholds,
    now: Date,
  ): Promise<ExpiredJobRecord[]> {
    const { queueCutoff, processingCutoff } = computeCutoffs(now, thresholds)
    return db.transaction(
      async (tx) => {
        await lockUserForSync(tx, userId)
        const returningColumns = {
          id: aiJobs.id,
          jobType: aiJobs.jobType,
          targetEntityType: aiJobs.targetEntityType,
          targetEntityId: aiJobs.targetEntityId,
        }
        const expiredQueued = await tx
          .update(aiJobs)
          .set({
            status: 'failed',
            errorCode: JOB_TIMEOUT_ERRORS.queued.code,
            errorMessage: JOB_TIMEOUT_ERRORS.queued.message,
            completedAt: now,
            updatedAt: now,
          })
          .where(and(eq(aiJobs.userId, userId), eq(aiJobs.status, 'queued'), lt(aiJobs.createdAt, queueCutoff)))
          .returning(returningColumns)

        const expiredProcessing = await tx
          .update(aiJobs)
          .set({
            status: 'failed',
            errorCode: JOB_TIMEOUT_ERRORS.processing.code,
            errorMessage: JOB_TIMEOUT_ERRORS.processing.message,
            completedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(aiJobs.userId, userId),
              eq(aiJobs.status, 'processing'),
              lt(sql`coalesce(${aiJobs.startedAt}, ${aiJobs.updatedAt}, ${aiJobs.createdAt})`, processingCutoff),
            ),
          )
          .returning(returningColumns)

        const expiredRows = [
          ...expiredQueued.map((row) => ({
            ...row,
            kind: 'queued' as const,
            errorCode: JOB_TIMEOUT_ERRORS.queued.code,
          })),
          ...expiredProcessing.map((row) => ({
            ...row,
            kind: 'processing' as const,
            errorCode: JOB_TIMEOUT_ERRORS.processing.code,
          })),
        ]
        if (expiredRows.length === 0) return []

        if (expiredQueued.length > 0) {
          await releaseJobUsage(
            tx,
            expiredQueued.map((row) => row.id),
            'queue_timeout',
            now,
          )
        }
        if (expiredProcessing.length > 0) {
          await releaseJobUsage(
            tx,
            expiredProcessing.map((row) => row.id),
            'zombie_recovered',
            now,
          )
        }

        const affectedInitialAnalysisMealIds = new Set<string>()
        for (const row of expiredRows) {
          if (row.jobType === 'meal_edit') {
            await mealRepository.markMealEditFailedInTransaction(tx, {
              userId,
              jobId: row.id,
              errorCode: row.errorCode,
            })
          } else if (
            (row.jobType === 'meal_image_analysis' || row.jobType === 'recipe_nutrition') &&
            row.targetEntityType === 'meal' &&
            row.targetEntityId
          ) {
            affectedInitialAnalysisMealIds.add(row.targetEntityId)
          }
        }

        for (const mealId of affectedInitialAnalysisMealIds) {
          const [otherAnalysis] = await tx
            .select({ id: aiJobs.id })
            .from(aiJobs)
            .where(
              and(
                eq(aiJobs.userId, userId),
                eq(aiJobs.targetEntityType, 'meal'),
                eq(aiJobs.targetEntityId, mealId),
                inArray(aiJobs.jobType, ['meal_image_analysis', 'recipe_nutrition']),
                inArray(aiJobs.status, activeStatuses),
              ),
            )
            .limit(1)
          if (!otherAnalysis) {
            await mealRepository.markInitialRecognitionFailedInTransaction(tx, { userId, mealId })
          }
        }

        return expiredRows.map(({ id, jobType, kind, errorCode }) => ({ jobId: id, jobType, kind, errorCode }))
      },
      { isolationLevel: 'read committed' },
    )
  }

  return {
    submit(input: Submission, checks: SubmissionChecks) {
      const { userId, jobType, clientRequestId, retryOfJobId, maxAttempts } = input
      let payload = input.payload
      const isRecipeGenerate = jobType === 'recipe_generate' || jobType === 'recipe_triage'
      return db.transaction(
        async (tx) => {
          if (jobType === 'recipe_generate' && input.payload.sourceText === undefined) {
            const original = retryOfJobId ? await findOwnedJob(tx, userId, retryOfJobId) : undefined
            checks.checkRetry(original)
            const originalPayload = original?.inputPayload as {
              sourceText?: unknown
              plateSeedId?: unknown
              title?: unknown
            } | null
            if (typeof originalPayload?.sourceText !== 'string' || !originalPayload.sourceText.trim())
              throw new AppError('JOB_RETRY_NOT_ALLOWED')
            payload = {
              sourceText: originalPayload.sourceText,
              ...(typeof originalPayload.title === 'string' ? { title: originalPayload.title } : {}),
              plateSeedId:
                input.payload.plateSeedId === undefined
                  ? typeof originalPayload.plateSeedId === 'string'
                    ? originalPayload.plateSeedId
                    : null
                  : input.payload.plateSeedId,
            }
          }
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
            checks.checkExisting(job, payload)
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

          const target =
            input.jobType === 'recipe_generate' || input.jobType === 'recipe_triage'
              ? {}
              : await validateTarget(tx, input)
          const targetMealId =
            input.jobType === 'meal_image_analysis' ||
            input.jobType === 'recipe_nutrition' ||
            input.jobType === 'meal_edit'
              ? input.payload.mealId
              : input.jobType === 'plating_recognition' && input.payload.targetType === 'meal'
                ? input.payload.targetId
                : null

          // 1. 免费版 AI 总开关与全局每日预算护栏校验
          const policyContext = await evaluateJobPolicyContext(tx, { userId, jobType })

          // 2. 差异化入谱并发 / 食记并发校验
          const [{ activeCount }] = await tx
            .select({ activeCount: count() })
            .from(aiJobs)
            .where(
              and(
                eq(aiJobs.userId, userId),
                isRecipeGenerate
                  ? inArray(aiJobs.jobType, ['recipe_generate', 'recipe_triage'])
                  : notInArray(aiJobs.jobType, ['recipe_generate', 'recipe_triage']),
                inArray(aiJobs.status, activeStatuses),
              ),
            )
          if (isRecipeGenerate) {
            const maxActiveJobs = checks.resolveMaxActiveJobs
              ? await checks.resolveMaxActiveJobs(userId)
              : policyContext.entitlements.limits.maxActiveRecipeJobs
            if (activeCount >= maxActiveJobs) {
              throwRecipeConcurrencyLimit(policyContext.entitlements.tier)
            }
          } else {
            const maxActiveMealJobs = checks.maxActiveMealJobs ?? 10
            if (activeCount >= maxActiveMealJobs) {
              throw new AppError('TOO_MANY_ACTIVE_JOBS', '当前处理中的任务数量已达上限，请等待完成后再试')
            }
          }

          // 3. 软上限与月度额度校验
          if (checks.checkQuota) await checks.checkQuota()
          const reservation = await prepareUsageReservation(tx, {
            context: policyContext,
            userId,
            jobType,
            targetMealId,
          })

          if (jobType === 'meal_image_analysis' || jobType === 'recipe_nutrition') {
            await tx
              .update(meals)
              .set({
                imageRecognitionStatus: 'analyzing',
                updatedAt: sql`now()`,
                initialInputJson:
                  jobType === 'recipe_nutrition'
                    ? sql`coalesce(${meals.initialInputJson}, ${JSON.stringify(input.payload.mealSnapshot)}::jsonb)`
                    : undefined,
              })
              .where(eq(meals.id, input.payload.mealId))
          }

          const [job] = await tx
            .insert(aiJobs)
            .values({
              userId,
              jobType,
              clientRequestId,
              traceId: input.traceId ?? null,
              retryOfJobId,
              maxAttempts,
              inputPayload: payload,
              progressStage: jobType === 'recipe_generate' ? 'queued' : null,
              ...target,
            })
            .returning()
          let editId: string | undefined
          if (jobType === 'meal_edit') {
            const { mealId, baseSnapshotId, message, followUp } = input.payload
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
          // 4. 同事务写入额度预占账本（reserved）并投递队列
          await recordUsageReservation(tx, reservation, job.id)
          const queuePayload = { jobId: job.id, retryLimit: maxAttempts - 1 }
          if (jobType === 'recipe_generate') await enqueueRecipe(tx, queuePayload)
          else {
            if (!enqueueAi) throw new Error('AI 任务入队未配置')
            await enqueueAi(tx, { ...queuePayload, queueName: jobType })
          }
          return { created: true, job, editId }
        },
        { isolationLevel: 'read committed' },
      )
    },
    async resolveMaxActiveRecipeJobs(userId: string) {
      const policy = await resolveRecipeConcurrencyPolicy(db, userId)
      return policy.maxActiveRecipeJobs
    },
    async activeRecipeCount(userId: string) {
      const [row] = await db
        .select({ value: count() })
        .from(aiJobs)
        .where(
          and(
            eq(aiJobs.userId, userId),
            inArray(aiJobs.jobType, ['recipe_generate', 'recipe_triage']),
            inArray(aiJobs.status, activeStatuses),
          ),
        )
      return row.value
    },
    async confirmTriage(
      userId: string,
      jobId: string,
      input: z.infer<typeof confirmTriageSchema>,
      maxActiveJobsOverride: number | undefined,
      maxAttempts: number,
      traceId?: string | null,
    ) {
      return db.transaction(async (tx) => {
        await lockUserForSync(tx, userId)
        const job = await findOwnedJob(tx, userId, jobId)
        if (!job) throw new AppError('JOB_NOT_FOUND')
        const parsed = triageResultSchema.safeParse(job.resultPayload)
        if (
          job.jobType !== 'recipe_triage' ||
          job.status !== 'succeeded' ||
          !parsed.success ||
          parsed.data.outcome !== 'needs_selection'
        )
          throw new AppError('TRIAGE_NOT_READY')
        const result = parsed.data
        const list = async () => {
          const rows = await tx
            .select()
            .from(aiJobs)
            .where(and(eq(aiJobs.userId, userId), eq(aiJobs.parentJobId, jobId)))
          return rows.map((row) => ({
            candidateId: row.parentCandidateId,
            jobId: row.id,
            title: result.candidates.find((candidate) => candidate.candidateId === row.parentCandidateId)?.title,
            plateSeedId: (row.inputPayload as { plateSeedId?: string }).plateSeedId ?? null,
            status: row.status,
          }))
        }
        if (result.confirmedAt) {
          if (result.confirmedClientRequestId !== input.clientRequestId) throw new AppError('TRIAGE_ALREADY_CONFIRMED')
          return { created: false, triageJobId: jobId, dispatchedJobs: await list() }
        }
        const candidates = input.selections.map((selection) => ({
          selection,
          candidate: result.candidates.find((candidate) => candidate.candidateId === selection.candidateId),
        }))
        if (candidates.some(({ candidate }) => !candidate)) throw new AppError('VALIDATION_ERROR', '候选不存在')

        // 1. 免费 AI 总开关与全局每日预算护栏
        const policyContext = await evaluateJobPolicyContext(tx, { userId, jobType: 'recipe_generate' })

        // 2. 差异化并发与多选上限校验
        const [{ value }] = await tx
          .select({ value: count() })
          .from(aiJobs)
          .where(
            and(
              eq(aiJobs.userId, userId),
              inArray(aiJobs.jobType, ['recipe_generate', 'recipe_triage']),
              inArray(aiJobs.status, activeStatuses),
            ),
          )
        const maxActiveJobs = maxActiveJobsOverride ?? policyContext.entitlements.limits.maxActiveRecipeJobs
        const remainingSlots = Math.max(0, maxActiveJobs - value)
        const maxSelections = policyContext.entitlements.limits.maxRecipeSelectionCount
        if (input.selections.length > remainingSlots || input.selections.length > maxSelections) {
          throwRecipeConcurrencyLimit(policyContext.entitlements.tier, { remainingSlots })
        }

        // 3. 批量月度额度校验
        const reservation = await prepareUsageReservation(tx, {
          context: policyContext,
          userId,
          jobType: 'recipe_generate',
          batchCount: input.selections.length,
        })

        for (const { selection, candidate } of candidates) {
          if (!candidate) throw new Error('候选不存在')
          const [child] = await tx
            .insert(aiJobs)
            .values({
              userId,
              jobType: 'recipe_generate',
              clientRequestId: randomUUID(),
              traceId: traceId ?? job.traceId ?? null,
              maxAttempts,
              parentJobId: jobId,
              parentCandidateId: candidate.candidateId,
              inputPayload: {
                sourceText: candidate.cleanedText,
                ...(candidate.complexity === 'simple' ? { simpleRecipe: true } : {}),
                title: candidate.title,
                plateSeedId: selection.plateSeedId ?? null,
              },
              progressStage: 'queued',
            })
            .returning()
          await recordUsageReservation(tx, reservation, child.id)
          await enqueueRecipe(tx, { jobId: child.id, retryLimit: maxAttempts - 1 })
        }
        await tx
          .update(aiJobs)
          .set({
            resultPayload: {
              ...result,
              confirmedAt: new Date().toISOString(),
              confirmedClientRequestId: input.clientRequestId,
            },
            updatedAt: sql`now()`,
          })
          .where(eq(aiJobs.id, jobId))
        return { created: true, triageJobId: jobId, dispatchedJobs: await list() }
      })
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
    async expireUserTimedOutJobs(
      userId: string,
      thresholds: JobTimeoutThresholds,
      now = new Date(),
    ): Promise<ExpiredJobRecord[]> {
      const { queueCutoff, processingCutoff } = computeCutoffs(now, thresholds)
      const [candidate] = await db
        .select({ id: aiJobs.id })
        .from(aiJobs)
        .where(
          and(
            eq(aiJobs.userId, userId),
            or(
              and(eq(aiJobs.status, 'queued'), lt(aiJobs.createdAt, queueCutoff)),
              and(
                eq(aiJobs.status, 'processing'),
                lt(sql`coalesce(${aiJobs.startedAt}, ${aiJobs.updatedAt}, ${aiJobs.createdAt})`, processingCutoff),
              ),
            ),
          ),
        )
        .limit(1)
      if (!candidate) return []
      return expireUserTimedOutJobsInTransaction(userId, thresholds, now)
    },
    async expireTimedOutJobs(
      thresholds: JobTimeoutThresholds,
      now = new Date(),
      batchSize = 100,
    ): Promise<{ scannedCount: number; expired: ExpiredJobRecord[] }> {
      const { queueCutoff, processingCutoff } = computeCutoffs(now, thresholds)
      const queuedCandidates = await db
        .select({ id: aiJobs.id, userId: aiJobs.userId })
        .from(aiJobs)
        .where(and(eq(aiJobs.status, 'queued'), lt(aiJobs.createdAt, queueCutoff)))
        .orderBy(aiJobs.createdAt, aiJobs.id)
        .limit(batchSize)
      const remaining = batchSize - queuedCandidates.length
      const processingCandidates =
        remaining > 0
          ? await db
              .select({ id: aiJobs.id, userId: aiJobs.userId })
              .from(aiJobs)
              .where(
                and(
                  eq(aiJobs.status, 'processing'),
                  or(
                    lt(aiJobs.startedAt, processingCutoff),
                    and(
                      isNull(aiJobs.startedAt),
                      lt(sql`coalesce(${aiJobs.updatedAt}, ${aiJobs.createdAt})`, processingCutoff),
                    ),
                  ),
                ),
              )
              .orderBy(aiJobs.startedAt, aiJobs.id)
              .limit(remaining)
          : []

      const scannedCount = queuedCandidates.length + processingCandidates.length
      if (scannedCount === 0) return { scannedCount: 0, expired: [] }

      const userIds = [...new Set([...queuedCandidates, ...processingCandidates].map((row) => row.userId))]
      const expired: ExpiredJobRecord[] = []
      for (const userId of userIds) {
        expired.push(...(await expireUserTimedOutJobsInTransaction(userId, thresholds, now)))
      }
      return { scannedCount, expired }
    },
  }
}
