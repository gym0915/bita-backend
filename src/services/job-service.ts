/**
 * [INPUT]: 使用任务仓储、超时懒判定、差异化并发/配额策略、任务契约和食谱版本。
 * [OUTPUT]: 校验重试和继承输入后的幂等载荷。读、提交和分诊确认前触发超时懒判定，按用户实时权益计算入谱剩余槽位。
 * [POS]: 编排任务提交、分诊确认与查询，默认复用仓储内置的实时权益并发与额度预占链路。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import { AppError } from '../lib/errors.js'
import type { createJobRepository } from '../repositories/job-repository.js'
import {
  type AiJobType,
  type confirmTriageSchema,
  type createRecipeGenerateJobSchema,
  type createRecipeTriageJobSchema,
  type listJobsQuerySchema,
  type MealJobInput,
  mealEditResultSchema,
  mealImageAnalysisResultSchema,
  platingRecognitionResultSchema,
  recipeNutritionResultSchema,
  triageResultSchema,
} from '../schemas/jobs.js'
import { RECIPE_SCHEMA_VERSION } from '../schemas/recipe.js'

type JobRepository = ReturnType<typeof createJobRepository>
type SummaryRow = Awaited<ReturnType<JobRepository['listJobs']>>[number]
type MaxActiveJobsResolver = (userId: string) => Promise<number>
const resultSchemas = {
  meal_edit: mealEditResultSchema,
  meal_image_analysis: mealImageAnalysisResultSchema,
  plating_recognition: platingRecognitionResultSchema,
  recipe_nutrition: recipeNutritionResultSchema,
}

function summarizeResult(row: SummaryRow, remainingSlots = 0) {
  if (row.status !== 'succeeded' || row.jobType === 'recipe_generate') return undefined
  if (row.jobType === 'recipe_triage') {
    const parsed = triageResultSchema.safeParse(row.resultPayload)
    if (!parsed.success) return undefined
    return {
      ...parsed.data,
      remainingSlots,
      candidates: parsed.data.candidates.map(
        ({ cleanedText: _cleanedText, complexity: _complexity, ...candidate }) => candidate,
      ),
    }
  }
  const parsed = resultSchemas[row.jobType].safeParse(row.resultPayload)
  return parsed.success ? parsed.data : undefined
}

function serializeJob(row: SummaryRow) {
  return {
    id: row.id,
    type: row.jobType,
    status: row.status,
    targetEntityType: row.targetEntityType,
    targetEntityId: row.targetEntityId,
    clientRequestId: row.clientRequestId,
    retryOfJobId: row.retryOfJobId,
    resultRecipeId: row.resultRecipeId,
    displayTitle:
      typeof row.inputPayload === 'object' &&
      row.inputPayload !== null &&
      'title' in row.inputPayload &&
      typeof row.inputPayload.title === 'string'
        ? row.inputPayload.title
        : null,
    progressStage: row.progressStage,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export function createJobService(
  repository: JobRepository,
  {
    userMaxActiveJobs: _userMaxActiveJobs,
    recipeJobMaxAttempts = 2,
    userMaxActiveMealJobs = 10,
    mealJobMaxAttempts = 2,
    checkQuota,
    resolveMaxActiveJobs,
    expireUserJobs = async () => {},
  }: {
    userMaxActiveJobs?: number
    recipeJobMaxAttempts?: number
    userMaxActiveMealJobs?: number
    mealJobMaxAttempts?: number
    checkQuota?: (userId: string, jobType: AiJobType) => Promise<void>
    resolveMaxActiveJobs?: MaxActiveJobsResolver
    expireUserJobs?: (userId: string) => Promise<unknown>
  },
) {
  const resolveRecipeSlots: MaxActiveJobsResolver =
    resolveMaxActiveJobs ?? ((userId) => repository.resolveMaxActiveRecipeJobs(userId))

  async function submitJob(input: Parameters<JobRepository['submit']>[0]) {
    const { userId, jobType, payload, retryOfJobId } = input
    await expireUserJobs(userId)
    const isRecipe = jobType === 'recipe_generate' || jobType === 'recipe_triage'
    const { created, job, editId } = await repository.submit(input, {
      resolveMaxActiveJobs: isRecipe ? resolveMaxActiveJobs : undefined,
      maxActiveMealJobs: userMaxActiveMealJobs,
      checkQuota: checkQuota ? () => checkQuota(userId, jobType) : undefined,
      checkExisting(existing, resolvedPayload) {
        const matches = isRecipe
          ? 'sourceText' in resolvedPayload &&
            typeof existing.inputPayload === 'object' &&
            existing.inputPayload !== null &&
            'sourceText' in existing.inputPayload &&
            existing.inputPayload.sourceText === resolvedPayload.sourceText &&
            (('plateSeedId' in existing.inputPayload ? existing.inputPayload.plateSeedId : null) ?? null) ===
              (resolvedPayload.plateSeedId ?? null)
          : isDeepStrictEqual(existing.inputPayload, payload) &&
            (jobType === 'meal_edit' || existing.retryOfJobId === (retryOfJobId ?? null))
        if (!matches) throw new AppError('IDEMPOTENCY_CONFLICT')
      },
      checkRetry(job) {
        if (!job) throw new AppError('JOB_NOT_FOUND')
        if (job.jobType !== jobType || job.status !== 'failed') throw new AppError('JOB_RETRY_NOT_ALLOWED')
      },
    })
    return { created, job: serializeJob(job), editId }
  }

  return {
    submit(
      userId: string,
      { sourceText, plateSeedId, ...ids }: z.infer<typeof createRecipeGenerateJobSchema>,
      traceId?: string | null,
    ) {
      return submitJob({
        ...ids,
        traceId,
        userId,
        jobType: 'recipe_generate',
        maxAttempts: recipeJobMaxAttempts,
        payload: { sourceText, ...(plateSeedId === undefined ? {} : { plateSeedId }) },
      })
    },
    submitTriage(
      userId: string,
      { sourceText, plateSeedId, ...ids }: z.infer<typeof createRecipeTriageJobSchema>,
      traceId?: string | null,
    ) {
      return submitJob({
        ...ids,
        traceId,
        userId,
        jobType: 'recipe_triage',
        maxAttempts: recipeJobMaxAttempts,
        payload: { sourceText, ...(plateSeedId === undefined ? {} : { plateSeedId }) },
      })
    },
    async confirmTriage(
      userId: string,
      jobId: string,
      input: z.infer<typeof confirmTriageSchema>,
      traceId?: string | null,
    ) {
      await expireUserJobs(userId)
      const maxActiveJobsOverride = resolveMaxActiveJobs ? await resolveMaxActiveJobs(userId) : undefined
      return repository.confirmTriage(userId, jobId, input, maxActiveJobsOverride, recipeJobMaxAttempts, traceId)
    },
    submitMealJob(
      userId: string,
      input: MealJobInput & { clientRequestId: string; retryOfJobId?: string; traceId?: string | null },
    ) {
      return submitJob({ ...input, userId, maxAttempts: mealJobMaxAttempts })
    },
    async detail(userId: string, id: string) {
      await expireUserJobs(userId)
      const row = await repository.findOwnedJob(userId, id)
      if (!row) throw new AppError('JOB_NOT_FOUND')
      const job = serializeJob(row)
      if (job.type === 'recipe_generate' && job.status === 'succeeded' && job.resultRecipeId) {
        const recipe = await repository.findActiveRecipe(userId, job.resultRecipeId)
        if (recipe) {
          return {
            job,
            recipe: {
              ...recipe,
              schemaVersion: RECIPE_SCHEMA_VERSION,
              createdAt: recipe.createdAt.toISOString(),
              updatedAt: recipe.updatedAt.toISOString(),
            },
          }
        }
      }
      const remainingSlots =
        row.jobType === 'recipe_triage'
          ? Math.max(0, (await resolveRecipeSlots(userId)) - (await repository.activeRecipeCount(userId)))
          : 0
      const result = summarizeResult(row, remainingSlots)
      return result ? { job, result } : { job }
    },
    async list(userId: string, options: z.infer<typeof listJobsQuerySchema>) {
      await expireUserJobs(userId)
      const rows = await repository.listJobs(userId, options)
      const remainingSlots = rows.some((row) => row.jobType === 'recipe_triage')
        ? Math.max(0, (await resolveRecipeSlots(userId)) - (await repository.activeRecipeCount(userId)))
        : 0
      return {
        jobs: rows.map((row) => {
          const result = summarizeResult(row, remainingSlots)
          return { ...serializeJob(row), ...(result ? { result } : {}) }
        }),
      }
    },
  }
}
