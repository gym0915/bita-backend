/**
 * [INPUT]: 使用 Worker 配置、版本化提示词、数据库和 pg-boss。
 * [OUTPUT]: 注册食谱队列消费者，收到信号后依次关闭队列和连接池。
 * [POS]: 独立 Worker 入口，注册消费者前校验提示词并装配生成器。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getWorkerConfig } from './config.js'
import { createDatabase } from './db/client.js'
import { createQueue, QUEUE_NAMES, startQueue } from './db/queue.js'
import { loadRecipePrompt } from './prompts/recipe-prompt.js'
import { createWorkerJobRepository } from './repositories/worker-job-repository.js'
import { jobIdParamSchema } from './schemas/jobs.js'
import { createDeepSeekRecipeGenerator } from './services/deepseek-recipe-generator.js'
import { createMockRecipeGenerator } from './services/mock-recipe-generator.js'
import { createRecipeJobWorker, logWorkerEvent } from './services/recipe-job-worker.js'

const settings = (() => {
  try {
    return getWorkerConfig()
  } catch {
    logWorkerEvent({ event: 'worker_start_failed', errorCode: 'WORKER_CONFIG_INVALID' })
    process.exit(1)
  }
})()

const instructions = await loadRecipePrompt().catch(() => {
  logWorkerEvent({ event: 'worker_start_failed', errorCode: 'WORKER_PROMPT_INVALID' })
  process.exit(1)
})

const { db, pool } = createDatabase(settings.databaseUrl, () => {
  logWorkerEvent({ event: 'worker_database_error', errorCode: 'WORKER_DB_ERROR' })
})
const boss = createQueue(settings.databaseUrl, () => {
  logWorkerEvent({ event: 'worker_queue_error', errorCode: 'WORKER_QUEUE_ERROR' })
})
const generate = settings.mode === 'llm'
  ? createDeepSeekRecipeGenerator({
    routeModel: () => settings.route,
    instructions,
    idleTimeoutMs: settings.idleTimeoutMs,
    totalTimeoutMs: settings.totalTimeoutMs,
  })
  : createMockRecipeGenerator({ delayMs: settings.mockDelayMs, mockFailEnabled: settings.mockFailEnabled })
const worker = createRecipeJobWorker(createWorkerJobRepository(db), generate)

let closing = false
async function start() {
  await startQueue(boss)
  if (closing) return

  await boss.work<{ jobId: string }>(
    QUEUE_NAMES.RECIPE_GENERATE,
    { localConcurrency: settings.workerConcurrency, batchSize: 1 },
    async (jobs) => {
      for (const item of jobs) {
        const payload = jobIdParamSchema.safeParse({ id: item.data?.jobId })
        if (payload.success) {
          await worker.processJob(payload.data.id)
        } else {
          logWorkerEvent({ event: 'job_invalid_payload', errorCode: 'INVALID_JOB_ID' })
        }
      }
    },
  )
  if (!closing) logWorkerEvent({ event: 'worker_started' })
}

const startup = start().then(
  () => true,
  () => {
    logWorkerEvent({ event: 'worker_start_failed', errorCode: 'WORKER_START_FAILED' })
    return false
  },
)

async function shutdown() {
  if (closing) return
  closing = true
  try {
    const started = await startup
    try {
      await boss.stop({ graceful: true, timeout: 30_000 })
    } finally {
      await pool.end()
    }
    logWorkerEvent({ event: 'worker_stopped' })
    process.exitCode = started ? 0 : 1
  } catch {
    logWorkerEvent({ event: 'worker_stop_failed', errorCode: 'WORKER_STOP_FAILED' })
    process.exit(1)
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => { void shutdown() })
}

if (!await startup) await shutdown()
