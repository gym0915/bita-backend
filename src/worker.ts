/**
 * [INPUT]: 使用 Worker 配置、版本化提示词、对象存储和 pg-boss。
 * [OUTPUT]: 注册分诊、入谱、视觉、营养和食记对话修改队列消费者。启动媒体回收、推送消费、账号注销清理与订阅定时对账。
 * [POS]: 独立 Worker 入口。先校验提示词，再注册队列。停机取消模型请求并停止后台轮询，再关闭队列和数据库。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getBillingConfig, getPushConfig, getWorkerConfig } from './config.js'
import { createDatabase } from './db/client.js'
import { createQueue, enqueueRecipeGenerateJob, QUEUE_NAMES, startQueue } from './db/queue.js'
import { workerLogger } from './lib/logger.js'
import { createS3ObjectStorage } from './lib/object-storage.js'
import { loadAiPrompts } from './prompts/ai-prompts.js'
import { loadRecipePrompt, loadRecipeTriagePrompt } from './prompts/recipe-prompt.js'
import { createDeviceRepository } from './repositories/device-repository.js'
import { createMediaRepository } from './repositories/media-repository.js'
import { createPushOutboxRepository } from './repositories/push-outbox-repository.js'
import { createWorkerJobRepository } from './repositories/worker-job-repository.js'
import { jobIdParamSchema } from './schemas/jobs.js'
import { runAccountDeletionBatch, startAccountDeletionWorker } from './services/account-deletion-worker.js'
import { createAiJobWorker, createResponsesAiGenerator } from './services/ai-job-worker.js'
import { createAiModelRouter } from './services/ai-model-router.js'
import { createApnsClient, createMockApnsClient } from './services/apns-client.js'
import { createDeepSeekRecipeGenerator } from './services/deepseek-recipe-generator.js'
import { createMediaGcService, startMediaGc } from './services/media-gc-service.js'
import { createMockAiGenerator } from './services/mock-ai-generators.js'
import { createMockRecipeGenerator } from './services/mock-recipe-generator.js'
import { createPushDispatcherService, startPushDispatcher } from './services/push-dispatcher-service.js'
import { createRecipeJobWorker } from './services/recipe-job-worker.js'
import {
  createMockTriageGenerator,
  createRecipeTriageWorker,
  createTriageGenerator,
} from './services/recipe-triage-worker.js'
import {
  createAppleSubscriptionStatusClient,
  createSubscriptionReconcileService,
  hasAppleServerApiCredentials,
  startSubscriptionReconcile,
} from './services/subscription-reconcile-service.js'

const settings = (() => {
  try {
    return getWorkerConfig(undefined, { enableMealJobs: true })
  } catch {
    workerLogger.error({ event: 'worker_start_failed', errorCode: 'WORKER_CONFIG_INVALID' })
    process.exit(1)
  }
})()

const pushConfig = (() => {
  try {
    return getPushConfig()
  } catch {
    workerLogger.error({ event: 'worker_start_failed', errorCode: 'WORKER_PUSH_CONFIG_INVALID' })
    process.exit(1)
  }
})()

const billingConfig = (() => {
  try {
    return getBillingConfig()
  } catch {
    workerLogger.error({ event: 'worker_start_failed', errorCode: 'WORKER_BILLING_CONFIG_INVALID' })
    process.exit(1)
  }
})()

const [instructions, prompts, triageInstructions] = await Promise.all([
  loadRecipePrompt(),
  loadAiPrompts(),
  loadRecipeTriagePrompt(),
]).catch(() => {
  workerLogger.error({ event: 'worker_start_failed', errorCode: 'WORKER_PROMPT_INVALID' })
  process.exit(1)
})

const { db, pool } = createDatabase(settings.databaseUrl, () => {
  workerLogger.error({ event: 'worker_database_error', errorCode: 'WORKER_DB_ERROR' })
})
const boss = createQueue(settings.databaseUrl, () => {
  workerLogger.error({ event: 'worker_queue_error', errorCode: 'WORKER_QUEUE_ERROR' })
})
const { generateRecipe, generateMeal } = (() => {
  if (settings.mode === 'mock') {
    const mock = { delayMs: settings.mockDelayMs, mockFailEnabled: settings.mockFailEnabled }
    return { generateRecipe: createMockRecipeGenerator(mock), generateMeal: createMockAiGenerator(mock) }
  }
  const { idleTimeoutMs, totalTimeoutMs } = settings
  const routeModel = createAiModelRouter({ ...settings.route, idleTimeoutMs, totalTimeoutMs }, settings.mealRoutes)
  return {
    generateRecipe: createDeepSeekRecipeGenerator({
      routeModel: (context) => routeModel({ ...context, jobType: QUEUE_NAMES.RECIPE_GENERATE }),
      instructions,
      idleTimeoutMs,
      totalTimeoutMs,
    }),
    generateMeal: createResponsesAiGenerator(routeModel),
  }
})()
const repository = createWorkerJobRepository(db)
const recipeWorker = createRecipeJobWorker(repository, generateRecipe)
const triageGenerator =
  settings.mode === 'mock'
    ? createMockTriageGenerator()
    : createTriageGenerator({
        instructions: triageInstructions,
        route: { ...settings.route, ...settings.triage },
        idleTimeoutMs: settings.idleTimeoutMs,
        totalTimeoutMs: settings.triage.totalTimeoutMs,
      })
const triageWorker = createRecipeTriageWorker(
  db,
  repository,
  (tx, payload) => enqueueRecipeGenerateJob(boss, tx, payload),
  triageGenerator,
)
const storage = settings.storage && createS3ObjectStorage(settings.storage)
const mealWorker = createAiJobWorker(repository, generateMeal, prompts, storage)
let stopMediaGc: ReturnType<typeof startMediaGc> | undefined
let stopPushDispatcher: ReturnType<typeof startPushDispatcher> | undefined
let stopAccountDeletionWorker: ReturnType<typeof startAccountDeletionWorker> | undefined
let stopSubscriptionReconcile: ReturnType<typeof startSubscriptionReconcile> | undefined

const consumedQueues = [
  QUEUE_NAMES.RECIPE_GENERATE,
  QUEUE_NAMES.RECIPE_TRIAGE,
  QUEUE_NAMES.MEAL_IMAGE_ANALYSIS,
  QUEUE_NAMES.PLATING_RECOGNITION,
  QUEUE_NAMES.RECIPE_NUTRITION,
  QUEUE_NAMES.MEAL_EDIT,
] as const

const shutdownController = new AbortController()
let closing = false
async function start() {
  await startQueue(boss)
  for (const queue of consumedQueues) {
    if (closing) return
    await boss.work<{ jobId: string }>(
      queue,
      { localConcurrency: settings.workerConcurrency, batchSize: 1, includeMetadata: true },
      async (jobs) => {
        for (const item of jobs) {
          const payload = jobIdParamSchema.safeParse({ id: item.data?.jobId })
          if (!payload.success) workerLogger.warn({ event: 'job_invalid_payload', errorCode: 'INVALID_JOB_ID' })
          else if (queue === QUEUE_NAMES.RECIPE_GENERATE)
            await recipeWorker.processJob(payload.data.id, shutdownController.signal)
          else if (queue === QUEUE_NAMES.RECIPE_TRIAGE)
            await triageWorker.processJob(payload.data.id, item.retryCount + 1, shutdownController.signal)
          else await mealWorker.processJob(payload.data.id, queue, item.retryCount + 1, shutdownController.signal)
        }
      },
    )
  }
  if (closing) return
  if (storage) stopMediaGc = startMediaGc(createMediaGcService(createMediaRepository(db), storage))
  stopAccountDeletionWorker = startAccountDeletionWorker(
    (signal) => runAccountDeletionBatch(db, storage, { signal }),
    settings.accountDeletionPollIntervalMs,
    () => {
      workerLogger.warn({ event: 'account_deletion_poll_error', errorCode: 'ACCOUNT_DELETION_POLL_ERROR' })
    },
  )
  if (pushConfig.mode !== 'disabled') {
    const apnsClient = pushConfig.mode === 'mock' ? createMockApnsClient() : createApnsClient(pushConfig)
    const dispatcher = createPushDispatcherService(
      createPushOutboxRepository(db),
      createDeviceRepository(db),
      apnsClient,
      (entry) => workerLogger.info(entry),
    )
    stopPushDispatcher = startPushDispatcher(dispatcher, pushConfig.pollIntervalMs, () => {
      workerLogger.warn({ event: 'push_dispatch_error', errorCode: 'PUSH_DISPATCH_ERROR' })
    })
  }
  if (billingConfig.APPLE_BILLING_MODE !== 'disabled') {
    if (billingConfig.APPLE_BILLING_MODE === 'apple' && !hasAppleServerApiCredentials(billingConfig)) {
      workerLogger.warn({
        event: 'subscription_reconcile_skipped',
        reason: 'APP_STORE_SERVER_API_UNCONFIGURED',
      })
    } else {
      const reconcileClient = createAppleSubscriptionStatusClient(billingConfig)
      if (reconcileClient) {
        const reconcileService = createSubscriptionReconcileService(db, reconcileClient, {
          logger: workerLogger,
        })
        stopSubscriptionReconcile = startSubscriptionReconcile(
          (signal) => reconcileService.reconcileDueSubscriptions({ signal }),
          billingConfig.SUBSCRIPTION_RECONCILE_INTERVAL_MS,
          () => {
            workerLogger.warn({
              event: 'subscription_reconcile_error',
              errorCode: 'SUBSCRIPTION_RECONCILE_ERROR',
            })
          },
        )
      }
    }
  }
  workerLogger.info({ event: 'worker_started' })
}

const startup = start().then(
  () => true,
  () => {
    workerLogger.error({ event: 'worker_start_failed', errorCode: 'WORKER_START_FAILED' })
    return false
  },
)

async function shutdown() {
  if (closing) return
  closing = true
  shutdownController.abort()
  try {
    const started = await startup
    const mediaGcStopped = stopMediaGc?.()
    const pushDispatcherStopped = stopPushDispatcher?.()
    const accountDeletionStopped = stopAccountDeletionWorker?.()
    const subscriptionReconcileStopped = stopSubscriptionReconcile?.()
    try {
      await boss.stop({ graceful: true, timeout: 30_000 })
    } finally {
      await Promise.all([mediaGcStopped, pushDispatcherStopped, accountDeletionStopped, subscriptionReconcileStopped])
      await pool.end()
    }
    workerLogger.info({ event: 'worker_stopped' })
    process.exitCode = started ? 0 : 1
  } catch {
    workerLogger.error({ event: 'worker_stop_failed', errorCode: 'WORKER_STOP_FAILED' })
    process.exit(1)
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown()
  })
}

if (!(await startup)) await shutdown()
