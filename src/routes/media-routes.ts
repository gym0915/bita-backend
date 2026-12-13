/**
 * [INPUT]: 使用会话鉴权、媒体请求契约和媒体服务。
 * [OUTPUT]: 注册媒体上传、核验、下载和删除接口。
 * [POS]: 先鉴权，再校验请求。账号 ID 来自当前会话。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import {
  createMediaUploadRequestSchema,
  mediaAssetIdParamSchema,
  mediaDownloadUrlsRequestSchema,
} from '../schemas/media.js'
import type { AuthService } from '../services/auth-service.js'
import type { createMediaService } from '../services/media-service.js'

function validate<T>(schema: ZodType<T>, input: unknown) {
  const result = schema.safeParse(input)
  if (!result.success) throw new AppError('VALIDATION_ERROR')
  return result.data
}

export function createMediaRoutes(auth: AuthService, media: ReturnType<typeof createMediaService>, maxBytes: number) {
  const routes = new Hono<AuthEnv>()
  const requireAuth = createAuthMiddleware(auth)
  const uploadSchema = createMediaUploadRequestSchema(maxBytes)

  routes.post('/media/uploads', requireAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const result = await media.requestUpload(c.var.auth.userId, validate(uploadSchema, body))
    return c.json(result, result.status === 'reused' ? 200 : 201)
  })
  routes.post('/media/:id/complete', requireAuth, async (c) => {
    const assetId = validate(mediaAssetIdParamSchema, c.req.param('id'))
    return c.json(await media.completeUpload(c.var.auth.userId, assetId))
  })
  routes.post('/media/download-urls', requireAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const { assetIds } = validate(mediaDownloadUrlsRequestSchema, body)
    return c.json(await media.createDownloadUrls(c.var.auth.userId, assetIds))
  })
  routes.delete('/media/:id', requireAuth, async (c) => {
    const assetId = validate(mediaAssetIdParamSchema, c.req.param('id'))
    return c.json(await media.deleteAsset(c.var.auth.userId, assetId))
  })
  return routes
}
