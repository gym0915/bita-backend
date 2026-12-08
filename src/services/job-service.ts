/**
 * [INPUT]: 使用任务仓储、任务限额策略、任务契约和食谱版本。
 * [OUTPUT]: 提交任务，校验幂等载荷和重试来源，返回任务及食谱。
 * [POS]: 执行任务业务规则，将用户限额与尝试次数传入提交事务。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { z } from 'zod'
import { AppError } from '../lib/errors.js'
import type { createJobRepository } from '../repositories/job-repository.js'
import { JOB_TYPES, type createRecipeGenerateJobSchema, type listJobsQuerySchema } from '../schemas/jobs.js'
import { RECIPE_SCHEMA_VERSION } from '../schemas/recipe.js'

type JobRepository = ReturnType<typeof createJobRepository>
type SummaryRow = Awaited<ReturnType<JobRepository['listJobs']>>[number]
type MaxActiveJobsResolver = (userId: string) => Promise<number>
const [recipeGenerate] = JOB_TYPES

function serializeJob(row: SummaryRow) {
  if (row.jobType !== recipeGenerate) throw new Error('任务类型无效')
  return {
    id: row.id,
    type: row.jobType,
    status: row.status,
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

export function createJobService(repository: JobRepository, {
  userMaxActiveJobs,
  recipeJobMaxAttempts,
  resolveMaxActiveJobs = async () => userMaxActiveJobs,
}: {
  userMaxActiveJobs: number
  recipeJobMaxAttempts: number
  resolveMaxActiveJobs?: MaxActiveJobsResolver
}) {
  return {
    async submit(userId: string, input: z.infer<typeof createRecipeGenerateJobSchema>) {
      const { created, job } = await repository.createRecipeGenerateJob({
        ...input, userId, maxAttempts: recipeJobMaxAttempts,
      }, {
        resolveMaxActiveJobs,
        checkExisting({ inputPayload }) {
          if (typeof inputPayload !== 'object' || inputPayload === null
            || !('sourceText' in inputPayload) || inputPayload.sourceText !== input.sourceText) {
            throw new AppError('IDEMPOTENCY_CONFLICT')
          }
        },
        checkRetry(job) {
          if (!job) throw new AppError('JOB_NOT_FOUND')
          if (job.jobType !== recipeGenerate || job.status !== 'failed') {
            throw new AppError('JOB_RETRY_NOT_ALLOWED')
          }
        },
      })
      return { created, job: serializeJob(job) }
    },
    async detail(userId: string, id: string) {
      const row = await repository.findOwnedJob(userId, id)
      if (!row) throw new AppError('JOB_NOT_FOUND')
      const job = serializeJob(row)
      if (job.status === 'succeeded' && job.resultRecipeId) {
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
      return { job }
    },
    async list(userId: string, options: z.infer<typeof listJobsQuerySchema>) {
      return { jobs: (await repository.listJobs(userId, options)).map(serializeJob) }
    },
  }
}
