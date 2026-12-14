/**
 * [INPUT]: 使用任务仓储、配额策略、任务契约和食谱版本。
 * [OUTPUT]: 校验原文及占位盘图 ID 的幂等载荷和重试来源，返回任务、编辑 ID 与查询产出。
 * [POS]: 向提交事务传入并发槽位、配额策略和尝试次数。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import { AppError } from '../lib/errors.js'
import type { createJobRepository } from '../repositories/job-repository.js'
import {
  type AiJobType,
  type createRecipeGenerateJobSchema,
  type listJobsQuerySchema,
  type MealJobInput,
  mealEditResultSchema,
  mealImageAnalysisResultSchema,
  platingRecognitionResultSchema,
  recipeNutritionResultSchema,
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

function summarizeResult(row: SummaryRow) {
  if (row.status !== 'succeeded' || row.jobType === 'recipe_generate') return undefined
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
    userMaxActiveJobs,
    recipeJobMaxAttempts,
    userMaxActiveMealJobs = 10,
    mealJobMaxAttempts = 2,
    checkQuota = async () => {},
    resolveMaxActiveJobs = async () => userMaxActiveJobs,
  }: {
    userMaxActiveJobs: number
    recipeJobMaxAttempts: number
    userMaxActiveMealJobs?: number
    mealJobMaxAttempts?: number
    checkQuota?: (userId: string, jobType: AiJobType) => Promise<void>
    resolveMaxActiveJobs?: MaxActiveJobsResolver
  },
) {
  async function submitJob(input: Parameters<JobRepository['submit']>[0]) {
    const { userId, jobType, payload, retryOfJobId } = input
    const isRecipe = jobType === 'recipe_generate'
    const { created, job, editId } = await repository.submit(input, {
      resolveMaxActiveJobs: isRecipe ? resolveMaxActiveJobs : async () => userMaxActiveMealJobs,
      checkQuota: () => checkQuota(userId, jobType),
      checkExisting(existing) {
        const matches = isRecipe
          ? typeof existing.inputPayload === 'object' &&
            existing.inputPayload !== null &&
            'sourceText' in existing.inputPayload &&
            existing.inputPayload.sourceText === payload.sourceText &&
            (('plateSeedId' in existing.inputPayload ? existing.inputPayload.plateSeedId : null) ?? null) ===
              (payload.plateSeedId ?? null)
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
    submit(userId: string, { sourceText, plateSeedId, ...ids }: z.infer<typeof createRecipeGenerateJobSchema>) {
      return submitJob({
        ...ids,
        userId,
        jobType: 'recipe_generate',
        maxAttempts: recipeJobMaxAttempts,
        payload: { sourceText, ...(plateSeedId === undefined ? {} : { plateSeedId }) },
      })
    },
    submitMealJob(userId: string, input: MealJobInput & { clientRequestId: string; retryOfJobId?: string }) {
      return submitJob({ ...input, userId, maxAttempts: mealJobMaxAttempts })
    },
    async detail(userId: string, id: string) {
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
      const result = summarizeResult(row)
      return result ? { job, result } : { job }
    },
    async list(userId: string, options: z.infer<typeof listJobsQuerySchema>) {
      const rows = await repository.listJobs(userId, options)
      return {
        jobs: rows.map((row) => {
          const result = summarizeResult(row)
          return { ...serializeJob(row), ...(result ? { result } : {}) }
        }),
      }
    },
  }
}
