/**
 * [INPUT]: 使用管理员鉴权中间件、摆盘素材 Zod 校验契约和摆盘素材服务。
 * [OUTPUT]: 注册运营后台摆盘素材上传签名、素盘维护、绑定素盘的器物发布、搜索筛选列表和图片/状态更新接口。
 * [POS]: 挂载于 /api/admin/v1 入口，所有接口均要求有效管理员会话 Cookie。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AdminAuthEnv, createAdminAuthMiddleware } from '../middleware/admin-auth-middleware.js'
import {
  createPlatingAssetCreateSchema,
  createPlatingAssetUpdateSchema,
  createPlatingAssetUploadUrlSchema,
  plainPlateQuery,
  plainPlateSchemas,
  platingAssetIdParamSchema,
  platingAssetListQuerySchema,
} from '../schemas/plating-assets.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'
import type { PlatingAssetService } from '../services/plating-asset-service.js'

function validate<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new AppError('VALIDATION_ERROR')
  return result.data
}

export function createAdminPlatingAssetRoutes(adminAuth: AdminAuthService, platingAssets: PlatingAssetService) {
  const routes = new Hono<AdminAuthEnv>()
  const requireAdminAuth = createAdminAuthMiddleware(adminAuth)
  const uploadUrlSchema = createPlatingAssetUploadUrlSchema(platingAssets.maxBytes)
  const createSchema = createPlatingAssetCreateSchema(platingAssets.maxBytes)
  const updateSchema = createPlatingAssetUpdateSchema(platingAssets.maxBytes)

  routes.post('/plating-assets/upload-url', requireAdminAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(uploadUrlSchema, body)
    return c.json(await platingAssets.createUploadUrl(input))
  })

  routes.post('/plating-assets', requireAdminAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(createSchema, body)
    return c.json(await platingAssets.createAsset(c.var.admin.id, input), 201)
  })

  routes.get('/plating-assets', requireAdminAuth, async (c) => {
    const query = validate(platingAssetListQuerySchema, {
      kind: c.req.query('kind'),
      status: c.req.query('status'),
      q: c.req.query('q'),
    })
    return c.json(await platingAssets.listAssets(query))
  })

  routes.patch('/plating-assets/:id', requireAdminAuth, async (c) => {
    const id = validate(platingAssetIdParamSchema, c.req.param('id'))
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(updateSchema, body)
    return c.json(await platingAssets.updateAsset(id, input))
  })

  const plates = plainPlateSchemas(platingAssets.maxBytes)
  routes.get('/plain-plates', requireAdminAuth, async (c) =>
    c.json(await platingAssets.listPlain(validate(plainPlateQuery, c.req.query()))),
  )
  routes.post('/plain-plates', requireAdminAuth, async (c) => {
    const input = validate(plates.create, await c.req.json().catch(() => undefined))
    return c.json(await platingAssets.createPlain(c.var.admin.id, input), 201)
  })
  routes.patch('/plain-plates/:id', requireAdminAuth, async (c) => {
    const id = validate(platingAssetIdParamSchema, c.req.param('id'))
    const input = validate(plates.update, await c.req.json().catch(() => undefined))
    return c.json(await platingAssets.updatePlain(id, input))
  })
  return routes
}
