/**
 * [INPUT]: 使用服务配置、数据库、通用 AI 队列、超时扫盘和 S3 对象存储。
 * [OUTPUT]: 启动 HTTP 监听和任务超时定时扫盘，收到信号后依次关闭监听、扫盘、队列和连接池。
 * [POS]: API 进程的启动和退出入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { getConfig } from './config.js'
import { createDatabase } from './db/client.js'
import { createQueue, enqueueAiJob, enqueueRecipeGenerateJob, startQueue } from './db/queue.js'
import { apiLogger } from './lib/logger.js'
import { createS3ObjectStorage } from './lib/object-storage.js'
import { createJobRepository } from './repositories/job-repository.js'
import { createJobTimeoutSweeper, startJobTimeoutSweeper } from './services/job-timeout-sweeper.js'

let settings: ReturnType<typeof getConfig>
try {
  settings = getConfig()
} catch (error) {
  apiLogger.error({
    event: 'api_config_invalid',
    errorCode: 'API_CONFIG_INVALID',
    errorMessage: error instanceof Error ? error.message : '配置无效',
  })
  process.exit(1)
}

const { db, pool } = createDatabase(settings.databaseUrl)
const boss = createQueue(settings.databaseUrl)
let stopTimeoutSweeper: ReturnType<typeof startJobTimeoutSweeper> | undefined

async function closeServices() {
  try {
    await stopTimeoutSweeper?.()
  } finally {
    try {
      await boss.stop()
    } finally {
      await pool.end()
    }
  }
}

try {
  await startQueue(boss)
} catch {
  apiLogger.error({ event: 'api_queue_start_failed', errorCode: 'API_QUEUE_START_FAILED' })
  await closeServices().catch(() => apiLogger.error({ event: 'api_shutdown_failed', errorCode: 'API_SHUTDOWN_FAILED' }))
  process.exit(1)
}

const enqueueAi: Parameters<typeof createApp>[0]['enqueueAiJob'] = (tx, payload) => enqueueAiJob(boss, tx, payload)
const enqueueRecipe: Parameters<typeof createApp>[0]['enqueueRecipeJob'] = (tx, payload) =>
  enqueueRecipeGenerateJob(boss, tx, payload)
const timeoutSweeper = createJobTimeoutSweeper(createJobRepository(db, enqueueRecipe, enqueueAi), {
  queueTimeoutMs: settings.jobQueueTimeoutMs,
  processingStaleMs: settings.jobProcessingStaleMs,
})
stopTimeoutSweeper = startJobTimeoutSweeper(timeoutSweeper.sweep, settings.jobTimeoutSweepIntervalMs)

const app = createApp({
  db,
  settings,
  objectStorage: createS3ObjectStorage(settings.storage),
  publicAssetsStorage: createS3ObjectStorage(settings.publicAssetsStorage),
  enqueueAiJob: enqueueAi,
  enqueueRecipeJob: enqueueRecipe,
})
const server = serve({ fetch: app.fetch, hostname: settings.host, port: settings.port }, () => {
  apiLogger.info({ event: 'api_started', host: settings.host, port: settings.port, version: settings.appVersion })
})

let closing = false
function shutdown(exitCode: number) {
  if (closing) return
  closing = true
  server.close((error) => {
    void closeServices().then(
      () => process.exit(error ? 1 : exitCode),
      () => {
        apiLogger.error({ event: 'api_shutdown_failed', errorCode: 'API_SHUTDOWN_FAILED' })
        process.exit(1)
      },
    )
  })
}

server.on('error', () => {
  apiLogger.error({
    event: 'api_listen_failed',
    errorCode: 'API_LISTEN_FAILED',
    host: settings.host,
    port: settings.port,
  })
  shutdown(1)
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown(0))
}
