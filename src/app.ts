/**
 * [INPUT]: 使用数据库、AI 任务入队、超时阈值、认证配置和可选对象存储。
 * [OUTPUT]: 组装鉴权、任务、食记重置、同步、媒体与健康检查路由。
 * [POS]: HTTP 入口为各业务服务注入仓储与超时懒判定。日志只记录注册路径、状态码和耗时。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { routePath } from 'hono/route'
import { type getStorageConfig, JOB_TIMEOUT_DEFAULTS, MEDIA_STORAGE_DEFAULTS } from './config.js'
import type { createDatabase } from './db/client.js'
import { createS3ObjectStorage, type ObjectStorage } from './lib/object-storage.js'
import { errorResponse, handleError } from './middleware/error-handler.js'
import { createAuthRepository } from './repositories/auth-repository.js'
import { createDeviceRepository } from './repositories/device-repository.js'
import { createJobRepository, type EnqueueAiJob, type EnqueueRecipeJob } from './repositories/job-repository.js'
import { createMealRepository } from './repositories/meal-repository.js'
import { createMediaRepository } from './repositories/media-repository.js'
import { createSyncRepository } from './repositories/sync-repository.js'
import { createAuthRoutes } from './routes/auth-routes.js'
import { createDeviceRoutes } from './routes/device-routes.js'
import { createJobRoutes } from './routes/job-routes.js'
import { createMealRoutes } from './routes/meal-routes.js'
import { createMediaRoutes } from './routes/media-routes.js'
import { createSyncRoutes } from './routes/sync-routes.js'
import { createAuthService } from './services/auth-service.js'
import { createDeviceService } from './services/device-service.js'
import { createJobService } from './services/job-service.js'
import { createJobTimeoutSweeper } from './services/job-timeout-sweeper.js'
import { createMealService } from './services/meal-service.js'
import { createMediaObjectCleanup, createMediaService } from './services/media-service.js'
import { createSyncService } from './services/sync-service.js'

export function createApp({
  db,
  settings,
  enqueueRecipeJob,
  enqueueAiJob,
  objectStorage,
}: {
  db: ReturnType<typeof createDatabase>['db']
  settings: Parameters<typeof createAuthService>[1] &
    Parameters<typeof createJobService>[1] & {
      jobQueueTimeoutMs?: number
      jobProcessingStaleMs?: number
      apnsAllowedBundleIds?: readonly string[]
      storage?: ReturnType<typeof getStorageConfig>
    }
  enqueueRecipeJob: EnqueueRecipeJob
  enqueueAiJob?: EnqueueAiJob
  objectStorage?: ObjectStorage
}) {
  const auth = createAuthService(createAuthRepository(db), settings)
  const devices = createDeviceService(createDeviceRepository(db), {
    allowedBundleIds: settings.apnsAllowedBundleIds,
  })
  const jobRepo = createJobRepository(db, enqueueRecipeJob, enqueueAiJob)
  const timeoutSweeper = createJobTimeoutSweeper(jobRepo, {
    queueTimeoutMs: settings.jobQueueTimeoutMs ?? JOB_TIMEOUT_DEFAULTS.queueTimeoutMs,
    processingStaleMs: settings.jobProcessingStaleMs ?? JOB_TIMEOUT_DEFAULTS.processingStaleMs,
  })
  const expireUserJobs = (userId: string) => timeoutSweeper.expireUser(userId)
  const jobs = createJobService(jobRepo, { ...settings, expireUserJobs })
  const storage = objectStorage ?? (settings.storage && createS3ObjectStorage(settings.storage))
  const mediaRepo = createMediaRepository(db)
  const sync = createSyncService(
    createSyncRepository(db, mediaRepo),
    storage && createMediaObjectCleanup(mediaRepo, storage),
  )
  const app = new Hono()
  app.onError(handleError)
  app.notFound((c) => errorResponse(c, 'NOT_FOUND'))

  app.use('*', async (c, next) => {
    const start = performance.now()
    await next()
    const path = routePath(c, -1)
    const target = path.startsWith('/') && path !== '/*' ? `${c.req.method} ${path}` : 'UNKNOWN'
    console.log(`${target} ${c.res.status} ${Math.round(performance.now() - start)}ms`)
  })

  app.get('/health/live', (c) => c.json({ status: 'ok' }))
  app.get('/health/ready', async (c) => {
    try {
      await db.execute(sql`SELECT 1`)
      return c.json({ status: 'ok' })
    } catch {
      return c.json({ status: 'unavailable' }, 503)
    }
  })
  app.route('/api/v1', createAuthRoutes(auth, settings.devAuthEnabled))
  app.route('/api/v1', createDeviceRoutes(auth, devices))
  app.route('/api/v1', createJobRoutes(auth, jobs))
  app.route('/api/v1', createMealRoutes(auth, createMealService(createMealRepository(db), expireUserJobs)))
  app.route('/api/v1', createSyncRoutes(auth, sync))
  if (storage) {
    const mediaConfig = settings.storage ?? MEDIA_STORAGE_DEFAULTS
    const media = createMediaService(mediaRepo, storage, mediaConfig)
    app.route('/api/v1', createMediaRoutes(auth, media, mediaConfig.maxBytes))
  }

  return app
}
