/**
 * [INPUT]: 使用任务仓储、对象读图、文件头校验、摆盘图片缩放配置和内存缩放函数、版本化指令、食记 Patch 引擎和模型生成器。
 * [OUTPUT]: 消费视觉、营养和食记修改任务，逐次记账并提交无点评结果。
 * [POS]: 仅向生成器提交 JPEG、PNG 和 WebP 视觉输入，并传递取消信号。食记修改经短引用映射与 Patch 校验后由仓储提交终态。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { ZodError } from 'zod'
import { getPlatingImageMaxEdge } from '../config.js'
import { matchesImageFileHeader } from '../lib/image-file-header.js'
import { runWithLogContext } from '../lib/logger.js'
import type { ObjectStorage } from '../lib/object-storage.js'
import { resizePlatingImage } from '../lib/plating-image-resize.js'
import {
  buildMealEditPromptContext,
  type loadAiPrompts,
  MEAL_EDIT_PROMPT_VERSION,
  MEAL_IMAGE_PROMPT_VERSION,
  PLATING_PROMPT_VERSION,
  RECIPE_NUTRITION_PROMPT_VERSION,
  renderMealEditPrompt,
  renderRecipeNutritionPrompt,
} from '../prompts/ai-prompts.js'
import type { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import {
  type MealAiJobType,
  type MealJobInput,
  mealEditInputSchema,
  mealImageAnalysisInputSchema,
  platingRecognitionInputSchema,
  recipeNutritionInputSchema,
} from '../schemas/jobs.js'
import { type MealNutritionSnapshot, mealNutritionSnapshotSchema } from '../schemas/meal-nutrition.js'
import type { ResponsesInput, ResponsesTextFormat } from './ai-client-shared.js'
import { invokeAiModel } from './ai-model-client.js'
import { AiGenerationError, type AiInvocationMetrics, type AiModelRouter } from './ai-model-router.js'
import {
  PLATING_JSON_SCHEMA,
  parseMealImageAnalysis,
  parsePlatingRecognition,
  parseRecipeNutrition,
} from './meal-ai-parsers.js'
import { applyMealEditPatch } from './meal-edit-patch.js'
import { MealEditValidationError } from './meal-edit-validator.js'
import type { OutputValidationDiagnostic, RecipeGenerationErrorCode } from './recipe-generator.js'
import { logWorkerEvent } from './recipe-job-worker.js'

type Repository = ReturnType<typeof createWorkerJobRepository>
type Asset = NonNullable<Awaited<ReturnType<Repository['findReadyImage']>>>
type Claimed = NonNullable<Awaited<ReturnType<Repository['claimAiJob']>>>
type EditContext = ReturnType<typeof buildMealEditPromptContext>
type EditJob = Extract<MealJobInput, { jobType: 'meal_edit' }>
type ModelJob = Exclude<MealJobInput, EditJob> | (EditJob & { snapshot: MealNutritionSnapshot })

type ModelRequest = {
  jobId: string
  userId: string
  attemptNumber?: number
  maxAttempts?: number
  promptVersion: string
  instructions: string
  input: ResponsesInput
  textFormat?: ResponsesTextFormat
  signal?: AbortSignal
} & ModelJob

export type MealAiGenerator = (request: ModelRequest) => Promise<{ content: unknown; invocation: AiInvocationMetrics }>

export function createResponsesAiGenerator(routeModel: AiModelRouter, fetchImpl = fetch): MealAiGenerator {
  return (request) => {
    const { jobType, jobId, userId, attemptNumber, maxAttempts } = request
    const route = routeModel({
      jobType,
      jobId,
      userId,
      now: new Date(),
      ...(attemptNumber !== undefined ? { attemptNumber } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    })
    return invokeAiModel({
      ...request,
      route,
      idleTimeoutMs: route.idleTimeoutMs,
      totalTimeoutMs: route.totalTimeoutMs,
      fetchImpl,
    })
  }
}

function readInput(jobType: MealAiJobType, job: Claimed): MealJobInput | null {
  if (jobType === 'plating_recognition') {
    const parsed = platingRecognitionInputSchema.safeParse(job.inputPayload)
    return parsed.success &&
      parsed.data.targetId === job.targetEntityId &&
      parsed.data.targetType === job.targetEntityType
      ? { jobType, payload: parsed.data }
      : null
  }

  if (jobType === 'meal_edit') {
    const parsed = mealEditInputSchema.safeParse(job.inputPayload)
    return parsed.success && job.targetEntityType === 'meal' && job.targetEntityId === parsed.data.mealId
      ? { jobType, payload: parsed.data }
      : null
  }

  const schema = jobType === 'meal_image_analysis' ? mealImageAnalysisInputSchema : recipeNutritionInputSchema
  const parsed = schema.safeParse(job.inputPayload)
  if (!parsed.success || job.targetEntityType !== 'meal' || job.targetEntityId !== parsed.data.mealId) return null
  if (jobType === 'meal_image_analysis' && 'imageAssetId' in parsed.data) return { jobType, payload: parsed.data }
  if (jobType === 'recipe_nutrition' && 'mealSnapshot' in parsed.data) return { jobType, payload: parsed.data }
  return null
}

const messages = {
  AI_AUTH_FAILED: '分析服务暂不可用，请稍后再试',
  AI_QUOTA_EXHAUSTED: '分析服务暂不可用，请稍后再试',
  AI_BAD_REQUEST: '分析请求无效，请检查原内容后重试',
  AI_RATE_LIMITED: '分析服务请求较多，请稍后重试',
  AI_UPSTREAM_ERROR: '分析服务繁忙，请稍后重试',
  AI_NETWORK_ERROR: '分析服务连接失败，请稍后重试',
  AI_TIMEOUT: '分析超时，请稍后重试',
  AI_OUTPUT_INVALID: '分析结果异常，请稍后重试',
  JOB_INPUT_INVALID: '分析任务输入无效，请重新提交',
  MEDIA_OBJECT_MISSING: '分析图片不可用，请重新选择图片',
  MEDIA_READ_FAILED: '分析图片读取失败，请稍后重试',
  WORKER_DB_ERROR: '分析结果保存失败，请稍后重试',
  MEDIA_FORMAT_UNSUPPORTED: '分析图片格式无效，请重新上传 JPEG、PNG 或 WebP 图片',
} satisfies Record<
  | RecipeGenerationErrorCode
  | 'MEDIA_OBJECT_MISSING'
  | 'MEDIA_READ_FAILED'
  | 'MEDIA_FORMAT_UNSUPPORTED'
  | 'WORKER_DB_ERROR',
  string
>

function queueFailure(code: keyof typeof messages) {
  const error = new Error(code)
  delete error.stack
  return error
}

type Prompts = Awaited<ReturnType<typeof loadAiPrompts>>
function buildRequest(
  job: ModelJob,
  prompts: Prompts,
  image: ResponsesInput,
  promptSnapshot?: EditContext['promptSnapshot'],
): Pick<ModelRequest, 'promptVersion' | 'instructions' | 'input' | 'textFormat'> {
  if (job.jobType === 'meal_edit') {
    return {
      promptVersion: MEAL_EDIT_PROMPT_VERSION,
      instructions: renderMealEditPrompt(
        prompts.mealEdit,
        promptSnapshot ? { ...job.payload, promptSnapshot } : { ...job.payload, snapshot: job.snapshot },
      ),
      input: '请按要求返回 JSON。',
    }
  }
  if (job.jobType === 'recipe_nutrition') {
    return {
      promptVersion: RECIPE_NUTRITION_PROMPT_VERSION,
      instructions: renderRecipeNutritionPrompt(prompts.recipeNutrition, job.payload.mealSnapshot),
      input: '请分析食记快照并返回 JSON。',
    }
  }
  if (job.jobType === 'plating_recognition') {
    return {
      input: image,
      promptVersion: PLATING_PROMPT_VERSION,
      instructions: prompts.plating,
      textFormat: { type: 'json_schema', name: 'plating_recognition', strict: true, schema: PLATING_JSON_SCHEMA },
    }
  }
  return { promptVersion: MEAL_IMAGE_PROMPT_VERSION, instructions: prompts.mealImage, input: image }
}

function parseOutput(
  job: ModelJob,
  content: unknown,
  metrics: AiInvocationMetrics,
  asset: Asset | undefined,
  editId: string | undefined,
  refMap: EditContext['refMap'] | undefined,
): Parameters<Repository['completeMealJob']>[1] {
  if (job.jobType === 'plating_recognition') {
    const { targetType, targetId, imageAssetId, foregroundRole, language } = job.payload
    if (!asset) throw new Error('摆盘图片不存在')
    return {
      jobType: job.jobType,
      foregroundRole,
      value: { targetType, targetId, imageAssetId, recognition: parsePlatingRecognition(content, asset, language) },
    }
  }
  const { mealId } = job.payload
  const invocation = {
    mealId,
    provider: metrics.provider,
    modelName: metrics.model,
    promptVersion: metrics.promptVersion,
  }
  if (job.jobType === 'meal_edit') {
    if (!editId) throw new Error('食记编辑记录不存在')
    if (!refMap) throw new Error('食记编辑引用映射不存在')
    return {
      jobType: job.jobType,
      value: {
        ...invocation,
        editId,
        baseSnapshotId: job.payload.baseSnapshotId,
        ...applyMealEditPatch(content, job.snapshot, refMap),
      },
    }
  }
  if (job.jobType === 'meal_image_analysis') {
    return {
      jobType: job.jobType,
      value: { ...invocation, replaceSnapshotId: job.payload.replaceSnapshotId, ...parseMealImageAnalysis(content) },
    }
  }
  const snapshot = parseRecipeNutrition(content, job.payload.mealSnapshot)
  return { jobType: job.jobType, value: { ...invocation, name: snapshot.name, snapshot } }
}

export function createAiJobWorker(
  repository: Repository,
  generate: MealAiGenerator,
  prompts: Prompts,
  storage?: Pick<ObjectStorage, 'getObject'>,
  platingImageMaxEdge = getPlatingImageMaxEdge(),
) {
  return {
    async processJob(jobId: string, jobType: MealAiJobType, attemptNumber: number, signal?: AbortSignal) {
      const start = performance.now()
      const duration = () => Math.round(performance.now() - start)
      const storageFailure = () => {
        throw queueFailure('WORKER_DB_ERROR')
      }
      const claim = await repository.claimAiJob(jobId, jobType, attemptNumber).catch(storageFailure)
      if (!claim) return
      const { userId, maxAttempts, traceId } = claim
      return runWithLogContext({ requestId: traceId ?? undefined }, async () => {
        const attempt = { jobId, jobType, userId, attemptNumber }
        const attemptLog = { jobId, jobType, attemptCount: attemptNumber, maxAttempts }
        logWorkerEvent({ event: 'job_processing', ...attemptLog, status: 'processing' })

        const invocationLog = (metrics?: AiInvocationMetrics) => ({
          provider: metrics?.provider,
          model: metrics?.model,
          promptVersion: metrics?.promptVersion,
          providerRequestId: metrics?.providerRequestId ?? undefined,
          totalTokens: metrics?.totalTokens,
          durationMs: duration(),
        })

        async function recordInvocation(
          metrics: AiInvocationMetrics,
          status: 'succeeded' | 'failed',
          errorCode: string | null,
        ) {
          try {
            await repository.recordInvocation({ ...metrics, ...attempt, status, errorCode })
          } catch {
            logWorkerEvent(
              {
                event: 'job_invocation_write_failed',
                ...attemptLog,
                ...invocationLog(metrics),
                errorCode: 'WORKER_INVOCATION_WRITE_FAILED',
              },
              'warn',
            )
          }
        }

        async function finishFailure(
          code: keyof typeof messages,
          retryable: boolean,
          metrics?: AiInvocationMetrics,
          validation?: OutputValidationDiagnostic,
        ) {
          const terminal = !retryable || attemptNumber >= maxAttempts
          if (terminal) {
            await repository
              .markMealJobFailed(attempt, { errorCode: code, errorMessage: messages[code] })
              .catch(storageFailure)
          }
          logWorkerEvent({
            event: terminal ? 'job_failed' : 'job_retry',
            ...attemptLog,
            ...invocationLog(metrics),
            status: terminal ? 'failed' : 'processing',
            errorCode: code,
            ...validation,
          })
          if (!terminal) throw queueFailure(code)
        }

        async function finishResult(
          output: Parameters<Repository['completeMealJob']>[1],
          metrics?: AiInvocationMetrics,
        ) {
          try {
            const conflict = await repository.completeMealJob(attempt, output)
            if (conflict) {
              logWorkerEvent({
                event: 'job_failed',
                ...attemptLog,
                ...invocationLog(metrics),
                status: 'failed',
                errorCode: conflict,
              })
              return
            }
          } catch {
            return finishFailure('WORKER_DB_ERROR', true, metrics)
          }
          logWorkerEvent({
            event: 'job_succeeded',
            ...attemptLog,
            ...invocationLog(metrics),
            status: 'succeeded',
          })
        }

        const job = readInput(jobType, claim)
        if (!job) return finishFailure('JOB_INPUT_INVALID', false)

        let image: ResponsesInput = []
        let asset: Asset | undefined
        if (job.jobType === 'plating_recognition' || job.jobType === 'meal_image_analysis') {
          asset = await repository.findReadyImage(userId, job.payload.imageAssetId).catch(storageFailure)
          if (!asset) return finishFailure('MEDIA_OBJECT_MISSING', false)
          const { mimeType } = asset
          if (mimeType !== 'image/jpeg' && mimeType !== 'image/png' && mimeType !== 'image/webp') {
            return finishFailure('MEDIA_FORMAT_UNSUPPORTED', false)
          }

          if (storage) {
            let object: Awaited<ReturnType<ObjectStorage['getObject']>>
            try {
              object = await storage.getObject(asset.objectKey)
            } catch {
              return finishFailure('MEDIA_READ_FAILED', true)
            }
            if (!object?.bytes.length) return finishFailure('MEDIA_OBJECT_MISSING', false)
            if (!matchesImageFileHeader(object.bytes, mimeType)) return finishFailure('MEDIA_FORMAT_UNSUPPORTED', false)
            const bytes =
              job.jobType === 'plating_recognition'
                ? await resizePlatingImage(object.bytes, platingImageMaxEdge)
                : object.bytes
            image = [
              {
                role: 'user',
                content: [
                  {
                    type: 'input_image',
                    image_url: `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`,
                  },
                ],
              },
            ]
          }
        }

        let modelJob: ModelJob
        let editId: string | undefined
        let editContext: EditContext | undefined
        if (job.jobType === 'meal_edit') {
          const { mealId, baseSnapshotId } = job.payload
          const context = await repository
            .findMealEditContext({ userId, jobId, mealId, baseSnapshotId })
            .catch(storageFailure)
          const snapshot = mealNutritionSnapshotSchema.safeParse(context?.snapshot)
          if (!context || !snapshot.success) return finishFailure('JOB_INPUT_INVALID', false)
          editId = context.edit.id
          editContext = buildMealEditPromptContext(snapshot.data)
          const { instructionText: message, followUpContextJson: followUp } = context.edit
          modelJob = {
            ...job,
            snapshot: snapshot.data,
            payload: { ...job.payload, message, followUp },
          }
        } else {
          modelJob = job
        }

        let invocation: AiInvocationMetrics | undefined
        let rawModelContent: unknown
        let output: Parameters<Repository['completeMealJob']>[1]
        if (
          modelJob.jobType === 'recipe_nutrition' &&
          process.env.NODE_ENV !== 'production' &&
          !process.env.NODE_TEST_CONTEXT
        ) {
          const snapshotJson = JSON.stringify(modelJob.payload.mealSnapshot)
          console.log(`\n========== [食谱营养分析输入] jobId=${jobId} (${snapshotJson.length} 字符) ==========`)
          console.log(snapshotJson)
          console.log('================================================================================\n')
        }
        if (
          modelJob.jobType === 'meal_edit' &&
          process.env.NODE_ENV !== 'production' &&
          !process.env.NODE_TEST_CONTEXT
        ) {
          console.log(`\n========== [食记修改用户输入] jobId=${jobId} ==========`)
          console.log(modelJob.payload.message)
          console.log('====================================================================\n')
        }
        try {
          const response = await generate({
            ...modelJob,
            jobId,
            userId,
            attemptNumber,
            maxAttempts,
            ...buildRequest(modelJob, prompts, image, editContext?.promptSnapshot),
            signal,
          })
          if (
            modelJob.jobType === 'meal_edit' &&
            process.env.NODE_ENV !== 'production' &&
            !process.env.NODE_TEST_CONTEXT
          ) {
            console.log(`\n========== [食记修改模型输出] jobId=${jobId} ==========`)
            console.log(JSON.stringify(response.content, null, 2))
            console.log('====================================================================\n')
          }
          invocation = response.invocation
          rawModelContent = response.content
          output = parseOutput(modelJob, response.content, invocation, asset, editId, editContext?.refMap)
        } catch (error) {
          if (process.env.NODE_ENV !== 'production' && !process.env.NODE_TEST_CONTEXT) {
            console.error(`\n========== [AI 任务失败原因] jobId=${jobId} jobType=${modelJob.jobType} ==========`)
            if (error instanceof AiGenerationError) {
              const {
                inputTokens,
                outputTokens,
                reasoningTokens,
                cacheHitTokens,
                cacheMissTokens,
                totalTokens,
                latencyMs,
              } = error.invocation
              console.error({
                code: error.code,
                message: error.message,
                validation: error.validation,
                usage: {
                  inputTokens,
                  outputTokens,
                  reasoningTokens,
                  cacheHitTokens,
                  cacheMissTokens,
                  totalTokens,
                  latencyMs,
                },
              })
            } else if (error instanceof ZodError) {
              const issuesWithValues = error.issues.map((issue) => {
                let actual: unknown = rawModelContent
                for (const segment of issue.path) {
                  if (actual !== null && typeof actual === 'object') {
                    actual = (actual as Record<PropertyKey, unknown>)[segment]
                  } else {
                    actual = undefined
                    break
                  }
                }
                return { path: issue.path, code: issue.code, message: issue.message, actual }
              })
              console.error({ name: error.name, issues: issuesWithValues })
            } else if (error instanceof Error) {
              console.error({ name: error.name, message: error.message })
            } else {
              console.error(error)
            }
            console.error('====================================================================\n')
          }
          const failure =
            error instanceof AiGenerationError
              ? error
              : invocation
                ? AiGenerationError.fromCode('AI_OUTPUT_INVALID', invocation)
                : null
          if (!failure) return finishFailure('AI_UPSTREAM_ERROR', true)
          await recordInvocation(failure.invocation, 'failed', failure.code)
          const validation =
            modelJob.jobType === 'meal_edit' && failure.code === 'AI_OUTPUT_INVALID'
              ? error instanceof MealEditValidationError
                ? error.validation
                : failure.validation
              : undefined
          return finishFailure(failure.code, failure.retryable, failure.invocation, validation)
        }

        await recordInvocation(invocation, 'succeeded', null)
        return finishResult(output, invocation)
      })
    },
  }
}
