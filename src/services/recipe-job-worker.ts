/**
 * [INPUT]: 使用任务仓储、末次重试判定、统一生成器契约和食谱 v1 校验。
 * [OUTPUT]: 消费食谱任务，按复杂度与重试状态初始化进度并锁定菜名。独立记账并按错误类型决定是否重试。
 * [POS]: Worker 的状态机。向生成器传递取消信号。日志仅记录任务状态、复杂度、模型和用量摘要。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { runWithLogContext, workerLogger } from '../lib/logger.js'
import type { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import type { JobStatus, RecipeProgressStage } from '../schemas/jobs.js'
import { recipeContentSchema } from '../schemas/recipe.js'
import { isFinalRetry } from './ai-model-router.js'
import {
  RecipeGenerationError,
  type RecipeGenerationResult,
  type RecipeGenerator,
  type RecipeInvocationMetrics,
  recipeGenerationErrors,
} from './recipe-generator.js'

type WorkerJobRepository = ReturnType<typeof createWorkerJobRepository>
type WorkerLogEntry = {
  event: string
  requestId?: string
  jobId?: string
  jobType?: string
  status?: JobStatus
  attemptCount?: number
  maxAttempts?: number
  durationMs?: number
  provider?: string
  model?: string
  promptVersion?: string
  recipeComplexity?: 'simple' | 'complex'
  reasoningEffort?: string
  providerRequestId?: string | null
  totalTokens?: number | null
  errorCode?: string
  validationStage?: string
  validationRule?: string
  fieldPath?: string
  changedFields?: string[]
  [key: string]: unknown
}
type Failure = {
  code: string
  userMessage: string
  retryable: boolean
}

export function logWorkerEvent(entry: WorkerLogEntry, level: 'log' | 'warn' | 'error' = 'log') {
  if (level === 'error') workerLogger.error(entry)
  else if (level === 'warn') workerLogger.warn(entry)
  else workerLogger.info(entry)
}

function queueFailure(code: string) {
  // pg-boss 将拒绝原因写入队列记录。只保留固定错误码。
  const error = new Error(code)
  delete error.stack
  return error
}

const storageFailure: Failure = {
  code: 'WORKER_DB_ERROR',
  userMessage: '食谱整理失败，请稍后重试',
  retryable: true,
}

export function createRecipeJobWorker(repository: WorkerJobRepository, generate: RecipeGenerator) {
  return {
    async processJob(jobId: string, signal?: AbortSignal) {
      const start = performance.now()
      const duration = () => Math.round(performance.now() - start)

      const reportStorageFailure = () => {
        logWorkerEvent({
          event: 'job_storage_error',
          jobId,
          jobType: 'recipe_generate',
          durationMs: duration(),
          errorCode: storageFailure.code,
        })
        throw queueFailure(storageFailure.code)
      }
      const claim = await repository.claimJob(jobId).catch(reportStorageFailure)
      if (claim.kind !== 'claimed') {
        logWorkerEvent({ event: `job_${claim.kind}`, jobId, jobType: 'recipe_generate', durationMs: duration() })
        return
      }

      const { userId, traceId, sourceText, plateSeedId, title, attemptCount, maxAttempts } = claim
      return runWithLogContext({ requestId: traceId ?? undefined }, async () => {
        let progress = Promise.resolve()
        let lastStage: RecipeProgressStage | null = null
        const reportProgress = (stage: RecipeProgressStage) => {
          if (stage === lastStage) return
          lastStage = stage
          progress = progress.then(() => repository.updateProgressStage(jobId, stage, attemptCount)).catch(() => {})
        }
        const recipeComplexity: 'simple' | 'complex' = claim.simpleRecipe ? 'simple' : 'complex'
        reportProgress(claim.simpleRecipe || isFinalRetry(attemptCount, maxAttempts) ? 'awaiting_output' : 'thinking')
        const attempt = { jobId, jobType: 'recipe_generate', attemptCount, maxAttempts, recipeComplexity }
        logWorkerEvent({ event: 'job_processing', ...attempt, status: 'processing' })
        if (process.env.NODE_ENV !== 'production' && !process.env.NODE_TEST_CONTEXT) {
          console.log(
            `\n========== [Stage 2 发送食谱文案] jobId=${jobId} attempt=${attemptCount}/${maxAttempts} complexity=${recipeComplexity} (${(sourceText ?? '').length} 字) ==========`,
          )
          console.log(sourceText ?? '(empty)')
          console.log('================================================================================\n')
        }

        const invocationLog = (invocation?: RecipeInvocationMetrics) => ({
          provider: invocation?.provider,
          model: invocation?.model,
          promptVersion: invocation?.promptVersion,
          providerRequestId: invocation?.providerRequestId ?? undefined,
          totalTokens: invocation?.totalTokens,
          durationMs: duration(),
        })
        const recordInvocation = async (
          invocation: RecipeInvocationMetrics,
          status: 'succeeded' | 'failed',
          errorCode: string | null,
        ) => {
          try {
            await repository.recordInvocation({
              ...invocation,
              jobId,
              userId,
              attemptNumber: attemptCount,
              status,
              errorCode,
            })
          } catch {
            logWorkerEvent(
              {
                event: 'job_invocation_write_failed',
                ...attempt,
                ...invocationLog(invocation),
                errorCode: 'WORKER_INVOCATION_WRITE_FAILED',
              },
              'warn',
            )
          }
        }
        const finishFailure = async (failure: Failure, invocation?: RecipeInvocationMetrics) => {
          const { code, userMessage, retryable } = failure
          const terminal = !retryable || attemptCount >= maxAttempts
          if (terminal) {
            await repository
              .markJobFailed({ jobId, attemptCount, errorCode: code, errorMessage: userMessage })
              .catch(reportStorageFailure)
          }
          logWorkerEvent({
            event: terminal ? 'job_failed' : 'job_retry',
            ...attempt,
            ...invocationLog(invocation),
            status: terminal ? 'failed' : 'processing',
            errorCode: code,
          })
          if (retryable) throw queueFailure(code)
        }

        if (sourceText === null) {
          return finishFailure({ code: 'JOB_INPUT_INVALID', ...recipeGenerationErrors.JOB_INPUT_INVALID })
        }

        let result: RecipeGenerationResult | undefined
        let content: RecipeGenerationResult['content']
        try {
          result = await generate({
            jobId,
            userId,
            ...(claim.simpleRecipe ? { simpleRecipe: true } : {}),
            sourceText: title ? `【确定菜名】${title}\n\n${sourceText}` : sourceText,
            title,
            attemptNumber: attemptCount,
            maxAttempts,
            onProgressStage: reportProgress,
            now: new Date(),
            signal,
          })
          reportProgress('saving')
          await progress
          content = recipeContentSchema.parse(title ? { ...result.content, name: title } : result.content)
        } catch (error) {
          const generationFailure =
            error instanceof RecipeGenerationError
              ? error
              : result && RecipeGenerationError.fromCode('AI_OUTPUT_INVALID', result.invocation)
          if (generationFailure) {
            await recordInvocation(generationFailure.invocation, 'failed', generationFailure.code)
            return finishFailure(generationFailure, generationFailure.invocation)
          }
          return finishFailure({ code: 'AI_UPSTREAM_ERROR', ...recipeGenerationErrors.AI_UPSTREAM_ERROR })
        }

        await recordInvocation(result.invocation, 'succeeded', null)
        let completedRecipeId: string | null
        try {
          completedRecipeId = await repository.completeJob({
            jobId,
            userId,
            attemptCount,
            sourceText,
            plateSeedId,
            content,
          })
        } catch {
          return finishFailure(storageFailure, result.invocation)
        }

        if (completedRecipeId === null) {
          logWorkerEvent({
            event: 'job_completion_skipped',
            ...attempt,
            ...invocationLog(result.invocation),
          })
          return
        }

        logWorkerEvent({
          event: 'job_succeeded',
          ...attempt,
          ...invocationLog(result.invocation),
          status: 'succeeded',
        })
      })
    },
  }
}
