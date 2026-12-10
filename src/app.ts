/**
 * [INPUT]: 使用数据库、任务入队、认证配置和可选对象存储。
 * [OUTPUT]: 创建含健康检查、认证、任务、同步和媒体路由的 Hono 应用。
 * [POS]: 为同步及媒体服务装配对象清理。请求日志只记录注册路径、状态码和耗时。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { routePath } from 'hono/route'
import { sql } from 'drizzle-orm'
import { MEDIA_STORAGE_DEFAULTS, type getStorageConfig } from './config.js'
import type { createDatabase } from './db/client.js'
import { createS3ObjectStorage, type ObjectStorage } from './lib/object-storage.js'
import { errorResponse, handleError } from './middleware/error-handler.js'
import { createAuthRepository } from './repositories/auth-repository.js'
import { createJobRepository, type EnqueueRecipeJob } from './repositories/job-repository.js'
import { createMediaRepository } from './repositories/media-repository.js'
import { createSyncRepository } from './repositories/sync-repository.js'
import { createAuthRoutes } from './routes/auth-routes.js'
import { createJobRoutes } from './routes/job-routes.js'
import { createMediaRoutes } from './routes/media-routes.js'
import { createSyncRoutes } from './routes/sync-routes.js'
import { createAuthService } from './services/auth-service.js'
import { createJobService } from './services/job-service.js'
import { createMediaObjectCleanup, createMediaService } from './services/media-service.js'
import { createSyncService } from './services/sync-service.js'

export function createApp({ db, settings, enqueueRecipeJob, objectStorage }: {
  db: ReturnType<typeof createDatabase>['db']
  settings: Parameters<typeof createAuthService>[1] & Parameters<typeof createJobService>[1]
    & { storage?: ReturnType<typeof getStorageConfig> }
  enqueueRecipeJob: EnqueueRecipeJob
  objectStorage?: ObjectStorage
}) {
  const auth = createAuthService(createAuthRepository(db), settings)
  const jobs = createJobService(createJobRepository(db, enqueueRecipeJob), settings)
  const storage = objectStorage ?? (settings.storage && createS3ObjectStorage(settings.storage))
  const mediaRepo = createMediaRepository(db)
  const sync = createSyncService(createSyncRepository(db, mediaRepo), storage && createMediaObjectCleanup(mediaRepo, storage))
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
  app.route('/api/v1', createJobRoutes(auth, jobs))
  app.route('/api/v1', createSyncRoutes(auth, sync))
  if (storage) {
    const mediaConfig = settings.storage ?? MEDIA_STORAGE_DEFAULTS
    const media = createMediaService(mediaRepo, storage, mediaConfig)
    app.route('/api/v1', createMediaRoutes(auth, media, mediaConfig.maxBytes))
  }

  return app
}
