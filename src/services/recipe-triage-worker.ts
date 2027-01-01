/**
 * [INPUT]: 使用分诊指令、模型配置、任务仓储、额度预占/结算/释放服务和事务入队回调。
 * [OUTPUT]: 校验分诊结果、记录调用并在同事务内为单菜子任务预占额度与派发队列，同步结算或释放分诊账本。
 * [POS]: 分诊队列消费者。账号锁保护自动派发与额度预占事务。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { createDatabase } from '../db/client.js'
import { aiJobs } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import { runWithLogContext } from '../lib/logger.js'
import { RECIPE_TRIAGE_PROMPT_VERSION } from '../prompts/recipe-prompt.js'
import type { EnqueueRecipeJob } from '../repositories/job-repository.js'
import { lockUserForSync } from '../repositories/sync-account-lock.js'
import type { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { createRecipeTriageJobSchema, triageCandidateSchema } from '../schemas/jobs.js'
import { invokeAiModel } from './ai-model-client.js'
import { isFinalRetry } from './ai-model-router.js'
import { RecipeGenerationError, type RecipeInvocationMetrics, type RecipeModelRoute } from './recipe-generator.js'
import { logWorkerEvent } from './recipe-job-worker.js'
import {
  evaluateJobPolicyContext,
  prepareUsageReservation,
  recordUsageReservation,
  releaseJobUsage,
  settleJobUsage,
} from './usage-service.js'

const rawCandidate = z.object({
  candidate_id: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  relation_type: triageCandidateSchema.shape.relationType,
  complexity: triageCandidateSchema.shape.complexity.catch(undefined),
  cleaned_text: z.string().min(1),
})
const rawResult = z
  .object({
    is_recipe: z.boolean(),
    reject_reason: z.string().nullable(),
    truncated: z.boolean(),
    candidates: z.array(rawCandidate),
  })
  .refine((value) => (value.is_recipe ? value.candidates.length > 0 : value.candidates.length === 0))
  .refine(
    (value) => new Set(value.candidates.map((candidate) => candidate.candidate_id)).size === value.candidates.length,
  )

type Database = ReturnType<typeof createDatabase>['db']
type Repository = ReturnType<typeof createWorkerJobRepository>
type Generate = (
  sourceText: string,
  signal?: AbortSignal,
  retry?: { attemptNumber: number; maxAttempts: number; jobId?: string },
) => Promise<{ content: unknown; invocation: RecipeInvocationMetrics }>

export function createTriageGenerator(options: {
  instructions: string
  route: RecipeModelRoute
  idleTimeoutMs: number
  totalTimeoutMs: number
}): Generate {
  return (sourceText, signal, retry) =>
    invokeAiModel({
      ...options,
      jobType: 'recipe_triage',
      jobId: retry?.jobId,
      attemptNumber: retry?.attemptNumber,
      route: isFinalRetry(retry?.attemptNumber, retry?.maxAttempts)
        ? { ...options.route, reasoningEffort: 'none' }
        : options.route,
      input: sourceText,
      promptVersion: RECIPE_TRIAGE_PROMPT_VERSION,
      signal,
    })
}
export function createMockTriageGenerator(): Generate {
  return async (sourceText) => {
    const reject = /非食谱|探店|纯广告/.test(sourceText)
    const parts = /多菜|两道|合集/.test(sourceText) ? ['第一道', '第二道'] : [sourceText.slice(0, 24)]
    return {
      content: {
        is_recipe: !reject,
        reject_reason: reject ? '这段内容未包含菜品制作方法' : null,
        truncated: false,
        candidates: reject
          ? []
          : parts.map((title, index) => ({
              candidate_id: `cand_${index + 1}`,
              title,
              summary: title,
              relation_type: parts.length > 1 ? 'collection_item' : 'single',
              cleaned_text: sourceText,
            })),
      },
      invocation: {
        provider: 'mock',
        model: 'mock-triage',
        promptVersion: RECIPE_TRIAGE_PROMPT_VERSION,
        providerRequestId: null,
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        cacheHitTokens: null,
        cacheMissTokens: null,
        totalTokens: null,
        latencyMs: 0,
      },
    }
  }
}

export function createRecipeTriageWorker(
  db: Database,
  repository: Repository,
  enqueue: EnqueueRecipeJob,
  generate: Generate,
) {
  return {
    async processJob(jobId: string, attempt: number, signal?: AbortSignal) {
      const job = await repository.claimAiJob(jobId, 'recipe_triage', attempt)
      if (!job) return
      return runWithLogContext({ requestId: job.traceId ?? undefined }, async () => {
        logWorkerEvent({ event: 'job_claimed', jobId, jobType: 'recipe_triage', attemptCount: attempt })
        const input = createRecipeTriageJobSchema
          .pick({ sourceText: true, plateSeedId: true })
          .safeParse(job.inputPayload)
        let invocation: RecipeInvocationMetrics | undefined
        try {
          if (!input.success) throw new Error('JOB_INPUT_INVALID')
          const generated = await generate(input.data.sourceText, signal, {
            jobId,
            attemptNumber: attempt,
            maxAttempts: job.maxAttempts,
          })
          invocation = generated.invocation
          const parsed = rawResult.safeParse(generated.content)
          if (!parsed.success) throw RecipeGenerationError.fromCode('AI_OUTPUT_INVALID', generated.invocation)
          const raw = parsed.data
          const candidates = raw.candidates.slice(0, 20).map((candidate) => ({
            candidateId: candidate.candidate_id,
            title: candidate.title,
            summary: candidate.summary,
            relationType: candidate.relation_type,
            complexity: candidate.complexity,
            cleanedText: candidate.cleaned_text,
          }))
          await repository.recordInvocation({
            ...invocation,
            jobId,
            userId: job.userId,
            jobType: 'recipe_triage',
            attemptNumber: attempt,
            status: 'succeeded',
            errorCode: null,
          })
          await db.transaction(async (tx) => {
            await lockUserForSync(tx, job.userId)
            const [current] = await tx
              .select()
              .from(aiJobs)
              .where(
                and(
                  eq(aiJobs.id, jobId),
                  eq(aiJobs.userId, job.userId),
                  eq(aiJobs.status, 'processing'),
                  eq(aiJobs.attemptCount, attempt),
                ),
              )
              .for('update')
            if (!current) return
            let autoDispatchedJobId: string | null = null
            if (raw.is_recipe && candidates.length === 1) {
              try {
                const policyContext = await evaluateJobPolicyContext(tx, {
                  userId: job.userId,
                  jobType: 'recipe_generate',
                })
                const reservation = await prepareUsageReservation(tx, {
                  context: policyContext,
                  userId: job.userId,
                  jobType: 'recipe_generate',
                })
                const [child] = await tx
                  .insert(aiJobs)
                  .values({
                    userId: job.userId,
                    jobType: 'recipe_generate',
                    clientRequestId: randomUUID(),
                    traceId: job.traceId ?? null,
                    maxAttempts: job.maxAttempts,
                    parentJobId: jobId,
                    parentCandidateId: candidates[0].candidateId,
                    inputPayload: {
                      sourceText: candidates[0].cleanedText,
                      ...(candidates[0].complexity === 'simple' ? { simpleRecipe: true } : {}),
                      title: candidates[0].title,
                      plateSeedId: input.data.plateSeedId ?? null,
                    },
                    progressStage: 'queued',
                  })
                  .returning()
                await recordUsageReservation(tx, reservation, child.id)
                await enqueue(tx, { jobId: child.id, retryLimit: job.maxAttempts - 1 })
                autoDispatchedJobId = child.id
              } catch (error) {
                if (error instanceof AppError) {
                  await tx
                    .update(aiJobs)
                    .set({
                      status: 'failed',
                      errorCode: error.code,
                      errorMessage: error.message,
                      completedAt: sql`now()`,
                      updatedAt: sql`now()`,
                    })
                    .where(eq(aiJobs.id, jobId))
                  await releaseJobUsage(tx, [jobId], 'job_failed')
                  return
                }
                throw error
              }
            }
            await tx
              .update(aiJobs)
              .set({
                status: 'succeeded',
                completedAt: sql`now()`,
                updatedAt: sql`now()`,
                resultPayload: {
                  isRecipe: raw.is_recipe,
                  rejectReason: raw.reject_reason,
                  truncated: raw.truncated || raw.candidates.length > 20,
                  candidates,
                  outcome: !raw.is_recipe
                    ? 'rejected'
                    : candidates.length === 1
                      ? 'auto_dispatched'
                      : 'needs_selection',
                  autoDispatchedJobId,
                  confirmedAt: null,
                  confirmedClientRequestId: null,
                },
              })
              .where(eq(aiJobs.id, jobId))
            await settleJobUsage(tx, jobId)
          })
          logWorkerEvent({
            event: 'job_succeeded',
            jobId,
            jobType: 'recipe_triage',
            attemptCount: attempt,
            provider: invocation.provider,
            model: invocation.model,
            promptVersion: invocation.promptVersion,
            totalTokens: invocation.totalTokens,
            durationMs: invocation.latencyMs,
            candidateComplexities: candidates.map((candidate) => candidate.complexity ?? 'complex'),
          })
          if (process.env.NODE_ENV !== 'production' && !process.env.NODE_TEST_CONTEXT) {
            console.log(`\n========== [Stage 1 分诊对照] jobId=${jobId} isRecipe=${raw.is_recipe} ==========`)
            console.log(`--- 原文 (${input.data.sourceText.length} 字) ---`)
            console.log(input.data.sourceText)
            if (!raw.is_recipe) {
              console.log(`--- 拒绝原因 ---\n${raw.reject_reason ?? ''}`)
            } else {
              for (const c of candidates) {
                console.log(
                  `--- 候选 [${c.candidateId}] ${c.title} (${c.relationType}, ${c.complexity ?? 'complex(default)'}, ${c.cleanedText.length} 字) | ${c.summary} ---`,
                )
                console.log(c.cleanedText)
              }
            }
            console.log('====================================================================\n')
          }
        } catch (error) {
          const failure = error instanceof RecipeGenerationError ? error : undefined
          const code = failure?.code ?? 'AI_UPSTREAM_ERROR'
          const metrics = failure?.invocation ?? invocation
          logWorkerEvent({
            event: 'job_failed',
            jobId,
            jobType: 'recipe_triage',
            attemptCount: attempt,
            provider: metrics?.provider,
            model: metrics?.model,
            promptVersion: metrics?.promptVersion,
            totalTokens: metrics?.totalTokens,
            errorCode: code,
          })
          if (metrics)
            await repository.recordInvocation({
              ...metrics,
              jobId,
              userId: job.userId,
              jobType: 'recipe_triage',
              attemptNumber: attempt,
              status: 'failed',
              errorCode: code,
            })
          const retry = (failure?.retryable ?? true) && attempt < job.maxAttempts
          if (!retry) {
            await db.transaction(async (tx) => {
              const [updated] = await tx
                .update(aiJobs)
                .set({
                  status: 'failed',
                  errorCode: code,
                  errorMessage: failure?.userMessage ?? '食谱分诊失败，请稍后重试',
                  completedAt: sql`now()`,
                  updatedAt: sql`now()`,
                })
                .where(and(eq(aiJobs.id, jobId), eq(aiJobs.status, 'processing'), eq(aiJobs.attemptCount, attempt)))
                .returning({ id: aiJobs.id })
              if (updated) await releaseJobUsage(tx, [updated.id], 'job_failed')
            })
          }
          if (retry) throw new Error(code)
        }
      })
    },
  }
}
