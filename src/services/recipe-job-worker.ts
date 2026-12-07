/**
 * [INPUT]: 使用任务仓储、注入的食谱生成器和食谱 v1 内容校验。
 * [OUTPUT]: 消费单条食谱任务，写入结果或交由队列重试，并记录脱敏日志。
 * [POS]: Worker 的业务状态机。进程入口负责接收队列投递。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import type { JobStatus } from '../schemas/jobs.js'
import { recipeContentSchema } from '../schemas/recipe.js'
import type { RecipeGenerator } from './mock-recipe-generator.js'

type WorkerJobRepository = ReturnType<typeof createWorkerJobRepository>
type WorkerLogEntry = {
  event: string
  jobId?: string
  status?: JobStatus
  attemptCount?: number
  maxAttempts?: number
  durationMs?: number
  errorCode?: string
}

const failureCode = 'RECIPE_GENERATION_FAILED'
const failureMessage = '食谱整理失败，请稍后重试'

export function logWorkerEvent({ event, jobId, status, attemptCount, maxAttempts, durationMs, errorCode }: WorkerLogEntry) {
  console.log(JSON.stringify({ event, jobId, status, attemptCount, maxAttempts, durationMs, errorCode }))
}

function queueFailure() {
  // pg-boss 将拒绝原因写入队列记录。只保留固定错误码。
  const error = new Error(failureCode)
  delete error.stack
  return error
}

export function createRecipeJobWorker(repository: WorkerJobRepository, generate: RecipeGenerator) {
  return {
    async processJob(jobId: string) {
      const start = performance.now()
      const duration = () => Math.round(performance.now() - start)

      const reportStorageFailure = () => {
        logWorkerEvent({ event: 'job_storage_error', jobId, durationMs: duration(), errorCode: 'WORKER_DB_ERROR' })
        throw queueFailure()
      }
      const claim = await repository.claimJob(jobId).catch(reportStorageFailure)
      if (claim.kind !== 'claimed') {
        logWorkerEvent({ event: `job_${claim.kind}`, jobId, durationMs: duration() })
        return
      }

      const { userId, sourceText, attemptCount, maxAttempts } = claim
      const attempt = { jobId, attemptCount, maxAttempts }
      logWorkerEvent({ event: 'job_processing', ...attempt, status: 'processing' })

      try {
        if (sourceText === null) throw new Error('任务缺少原文')
        const content = recipeContentSchema.parse(await generate({ jobId, userId, sourceText }))
        await repository.completeJob({ jobId, userId, sourceText, content })
      } catch {
        const terminal = attemptCount >= maxAttempts
        if (terminal) {
          await repository.markJobFailed({ jobId, errorCode: failureCode, errorMessage: failureMessage })
            .catch(reportStorageFailure)
        }
        logWorkerEvent({
          event: terminal ? 'job_failed' : 'job_retry',
          ...attempt,
          status: terminal ? 'failed' : 'processing',
          durationMs: duration(),
          errorCode: failureCode,
        })
        throw queueFailure()
      }
      logWorkerEvent({ event: 'job_succeeded', ...attempt, status: 'succeeded', durationMs: duration() })
    },
  }
}
