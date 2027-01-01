/**
 * [INPUT]: 使用数据库、AI 任务入队、超时阈值、认证与运营后台配置、指标收集器和可选对象存储。
 * [OUTPUT]: 组装 requestId 追踪、结构化日志、限流与请求体体积上限、C 端鉴权/目录/业务路由、运营后台认证/摆盘素材/用户统计/模型统计/营销管理路由、指标与健康检查路由。
 * [POS]: HTTP 入口为各业务服务注入仓储、指标回调与超时懒判定。日志只记录注册路径、状态码、账号与耗时。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { routePath } from 'hono/route'
import {
  type getPublicAssetsStorageConfig,
  type getStorageConfig,
  JOB_TIMEOUT_DEFAULTS,
  LOCAL_PUBLIC_ASSETS_BASE_URL,
  MEDIA_STORAGE_DEFAULTS,
} from './config.js'
import type { createDatabase } from './db/client.js'
import { AppError } from './lib/errors.js'
import { apiLogger } from './lib/logger.js'
import { createMetricsCollector, type MetricsCollector } from './lib/metrics.js'
import { createS3ObjectStorage, type ObjectStorage } from './lib/object-storage.js'
import { createAuthMiddleware } from './middleware/auth-middleware.js'
import { createApiBodyLimitMiddleware, type HttpBodyLimits } from './middleware/body-limit.js'
import { errorResponse, handleError } from './middleware/error-handler.js'
import { createApiRateLimitMiddleware, type HttpRateLimits } from './middleware/rate-limit.js'
import { createRequestIdMiddleware, type RequestIdEnv } from './middleware/request-id.js'
import { createAccountDeletionRepository } from './repositories/account-deletion-repository.js'
import { createAdminAuthRepository } from './repositories/admin-auth-repository.js'
import { createAdminMarketingRepository } from './repositories/admin-marketing-repository.js'
import { createAuthRepository } from './repositories/auth-repository.js'
import { createDeviceRepository } from './repositories/device-repository.js'
import { createJobRepository, type EnqueueAiJob, type EnqueueRecipeJob } from './repositories/job-repository.js'
import { createMealRepository } from './repositories/meal-repository.js'
import { createMediaRepository } from './repositories/media-repository.js'
import { createModelAnalyticsRepository } from './repositories/model-analytics-repository.js'
import { createPlatingAssetRepository } from './repositories/plating-asset-repository.js'
import { createSyncRepository } from './repositories/sync-repository.js'
import { createUserActivityRepository } from './repositories/user-activity-repository.js'
import { createAccountDeletionRoutes } from './routes/account-deletion-routes.js'
import { createAdminAnalyticsRoutes } from './routes/admin-analytics-routes.js'
import { createAdminAuthRoutes } from './routes/admin-auth-routes.js'
import { createAdminMarketingRoutes } from './routes/admin-marketing-routes.js'
import { createAdminPlatingAssetRoutes } from './routes/admin-plating-asset-routes.js'
import { createAdminUserRoutes } from './routes/admin-user-routes.js'
import { createAuthRoutes } from './routes/auth-routes.js'
import { createCatalogRoutes } from './routes/catalog-routes.js'
import { createDeviceRoutes } from './routes/device-routes.js'
import { createJobRoutes } from './routes/job-routes.js'
import { createMealRoutes } from './routes/meal-routes.js'
import { createMediaRoutes } from './routes/media-routes.js'
import { createNotificationRoutes } from './routes/notifications.js'
import { createSyncRoutes } from './routes/sync-routes.js'
import { createTransactionRoutes } from './routes/transactions.js'
import { createUsageRoutes } from './routes/usage.js'
import { createAccountDeletionService } from './services/account-deletion-service.js'
import { createAdminAuthService } from './services/admin-auth-service.js'
import { createAdminMarketingService } from './services/admin-marketing-service.js'
import { createAuthService } from './services/auth-service.js'
import { createDeviceService } from './services/device-service.js'
import { getEntitlements } from './services/entitlement-service.js'
import { createJobService } from './services/job-service.js'
import { createJobTimeoutSweeper } from './services/job-timeout-sweeper.js'
import { createMealService } from './services/meal-service.js'
import { createMediaObjectCleanup, createMediaService } from './services/media-service.js'
import { createModelAnalyticsService } from './services/model-analytics-service.js'
import { createPlatingAssetService } from './services/plating-asset-service.js'
import { createSyncService } from './services/sync-service.js'
import { createUserActivityService } from './services/user-activity-service.js'

const READY_CHECK_TIMEOUT_MS = 2000

function safeTokenMatches(expected: string, provided: string): boolean {
  const hashA = createHash('sha256').update(expected).digest()
  const hashB = createHash('sha256').update(provided).digest()
  return timingSafeEqual(hashA, hashB)
}

async function checkDatabaseReady(db: ReturnType<typeof createDatabase>['db']): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      db.execute(sql`SELECT 1`),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('READY_TIMEOUT')), READY_CHECK_TIMEOUT_MS)
        timer.unref()
      }),
    ])
    return true
  } catch {
    return false
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function createApp({
  db,
  settings,
  enqueueRecipeJob,
  enqueueAiJob,
  objectStorage,
  publicAssetsStorage,
  metrics: providedMetrics,
}: {
  db: ReturnType<typeof createDatabase>['db']
  settings: Parameters<typeof createAuthService>[1] &
    Parameters<typeof createAccountDeletionService>[1] &
    Parameters<typeof createJobService>[1] & {
      appVersion?: string
      quotaFingerprintSecret?: string
      metricsAuthToken?: string
      rateLimitEnabled?: boolean
      trustProxy?: boolean
      rateLimits?: Partial<HttpRateLimits>
      bodyLimits?: HttpBodyLimits
      jobQueueTimeoutMs?: number
      jobProcessingStaleMs?: number
      apnsAllowedBundleIds?: readonly string[]
      adminSessionTtlSeconds?: number
      adminCookieSecure?: boolean
      storage?: ReturnType<typeof getStorageConfig>
      publicAssetsStorage?: ReturnType<typeof getPublicAssetsStorageConfig>
    }
  enqueueRecipeJob: EnqueueRecipeJob
  enqueueAiJob?: EnqueueAiJob
  objectStorage?: ObjectStorage
  publicAssetsStorage?: ObjectStorage
  metrics?: MetricsCollector
}) {
  const metrics = providedMetrics ?? createMetricsCollector({ db })
  const userActivity = createUserActivityService(createUserActivityRepository(db))
  const auth = createAuthService(
    createAuthRepository(db, {
      quotaFingerprintSecret: settings.quotaFingerprintSecret,
      jwtSecret: settings.jwtSecret,
    }),
    settings,
    {
      onUserActivity: (userId, source) => userActivity.recordActivity(userId, source),
    },
  )
  const adminAuth = createAdminAuthService(createAdminAuthRepository(db), {
    sessionTtlSeconds: settings.adminSessionTtlSeconds,
  })
  const accountDeletion = createAccountDeletionService(
    createAccountDeletionRepository(db, {
      quotaFingerprintSecret: settings.quotaFingerprintSecret,
      jwtSecret: settings.jwtSecret,
    }),
    settings,
  )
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
  const resolvedPublicAssetsStorage =
    publicAssetsStorage ??
    (settings.publicAssetsStorage ? createS3ObjectStorage(settings.publicAssetsStorage) : storage)
  const resolvedPublicAssetsBaseUrl =
    settings.publicAssetsStorage?.publicBaseUrl ??
    (resolvedPublicAssetsStorage ? LOCAL_PUBLIC_ASSETS_BASE_URL : undefined)
  const platingAssets = createPlatingAssetService(createPlatingAssetRepository(db), {
    publicAssets:
      resolvedPublicAssetsStorage && resolvedPublicAssetsBaseUrl
        ? {
            storage: resolvedPublicAssetsStorage,
            publicBaseUrl: resolvedPublicAssetsBaseUrl,
            uploadUrlTtlSeconds:
              settings.publicAssetsStorage?.uploadUrlTtlSeconds ?? settings.storage?.uploadUrlTtlSeconds,
            maxBytes: settings.publicAssetsStorage?.maxBytes ?? settings.storage?.maxBytes,
          }
        : undefined,
  })
  const mediaRepo = createMediaRepository(db)
  const sync = createSyncService(
    createSyncRepository(db, mediaRepo),
    storage && createMediaObjectCleanup(mediaRepo, storage),
    {
      onPushMutation: (entry) => metrics.recordSyncPushMutation(entry),
    },
  )
  const app = new Hono<RequestIdEnv>()
  app.onError(handleError)
  app.notFound((c) => errorResponse(c, 'NOT_FOUND'))

  app.use('*', createRequestIdMiddleware())
  app.use('*', async (c, next) => {
    const start = performance.now()
    await next()
    const durationMs = Math.round(performance.now() - start)
    const path = routePath(c, -1)
    const route = path.startsWith('/') && path !== '/*' ? path : 'UNKNOWN'
    const authContext = (c as unknown as { get(key: string): { userId?: string } | undefined }).get('auth')
    if (route !== '/metrics') {
      metrics.recordHttpRequest({ method: c.req.method, route, status: c.res.status, durationMs })
    }
    apiLogger.info({
      event: 'http_request',
      requestId: c.var.requestId,
      ...(authContext?.userId ? { userId: authContext.userId } : {}),
      method: c.req.method,
      route,
      status: c.res.status,
      durationMs,
    })
  })

  app.get('/health/live', (c) =>
    c.json({
      status: 'ok',
      service: 'api',
      version: settings.appVersion ?? process.env.APP_VERSION ?? process.env.GIT_SHA ?? 'dev',
    }),
  )
  app.get('/health/ready', async (c) => {
    const ready = await checkDatabaseReady(db)
    if (ready) return c.json({ status: 'ok', checks: { database: 'ok' } })
    return c.json({ status: 'unavailable', checks: { database: 'error' } }, 503)
  })
  app.get('/metrics', async (c) => {
    if (settings.metricsAuthToken) {
      const authorization = c.req.header('Authorization')
      if (!authorization) throw new AppError('TOKEN_MISSING')
      const match = /^Bearer ([^\s]+)$/i.exec(authorization)
      if (!match || !safeTokenMatches(settings.metricsAuthToken, match[1])) {
        throw new AppError('TOKEN_INVALID')
      }
    }
    const body = await metrics.renderPrometheusMetrics()
    return c.text(body, 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
  })

  const rateLimitMiddleware = createApiRateLimitMiddleware({
    enabled: settings.rateLimitEnabled ?? true,
    trustProxy: settings.trustProxy ?? true,
    limits: settings.rateLimits,
  })
  const bodyLimitMiddleware = createApiBodyLimitMiddleware(settings.bodyLimits)
  app.use('/api/v1/*', rateLimitMiddleware)
  app.use('/api/v1/*', bodyLimitMiddleware)
  app.use('/api/admin/v1/*', rateLimitMiddleware)
  app.use('/api/admin/v1/*', bodyLimitMiddleware)

  app.get('/api/v1/entitlements', createAuthMiddleware(auth), async (c) =>
    c.json(await getEntitlements(db, c.var.auth.userId)),
  )
  app.route('/api/v1', createCatalogRoutes(platingAssets))
  app.route('/api/v1', createTransactionRoutes(auth, db))
  app.route('/api/v1', createNotificationRoutes(db))
  app.route('/api/v1', createUsageRoutes(auth, db, { expireUserJobs }))
  app.route('/api/v1', createAuthRoutes(auth, settings.devAuthEnabled))
  app.route('/api/v1', createAccountDeletionRoutes(auth, accountDeletion))
  app.route('/api/v1', createDeviceRoutes(auth, devices))
  app.route('/api/v1', createJobRoutes(auth, jobs))
  app.route('/api/v1', createMealRoutes(auth, createMealService(createMealRepository(db), expireUserJobs)))
  app.route('/api/v1', createSyncRoutes(auth, sync))
  if (storage) {
    const mediaConfig = settings.storage ?? MEDIA_STORAGE_DEFAULTS
    const media = createMediaService(mediaRepo, storage, mediaConfig)
    app.route('/api/v1', createMediaRoutes(auth, media, mediaConfig.maxBytes))
  }

  app.route(
    '/api/admin/v1',
    createAdminAuthRoutes(adminAuth, {
      cookieSecure: settings.adminCookieSecure ?? process.env.NODE_ENV === 'production',
      sessionTtlSeconds: settings.adminSessionTtlSeconds,
    }),
  )
  app.route('/api/admin/v1', createAdminPlatingAssetRoutes(adminAuth, platingAssets))
  app.route(
    '/api/admin/v1',
    createAdminAnalyticsRoutes(adminAuth, createModelAnalyticsService(createModelAnalyticsRepository(db))),
  )
  app.route('/api/admin/v1', createAdminUserRoutes(adminAuth, userActivity))
  app.route(
    '/api/admin/v1',
    createAdminMarketingRoutes(adminAuth, createAdminMarketingService(createAdminMarketingRepository(db))),
  )

  return app
}
