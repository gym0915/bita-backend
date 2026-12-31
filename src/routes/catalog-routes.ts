/**
 * [INPUT]: 依赖摆盘素材服务与 If-None-Match 匹配函数。
 * [OUTPUT]: 注册公开只读目录接口 GET /catalog/plating-assets（ETag/304）与私有桶本地开发代理端点 GET /catalog/assets/:key{.*}。
 * [POS]: 挂载于 /api/v1 入口，供 C 端增量拉取动态摆盘目录并在本地 SeaweedFS 回退模式下提供安全只读图片读取。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { matchesIfNoneMatch, type PlatingAssetService } from '../services/plating-asset-service.js'

export function createCatalogRoutes(platingAssets: PlatingAssetService) {
  const routes = new Hono()

  routes.get('/catalog/plating-assets', async (c) => {
    const { etag, catalog } = await platingAssets.getCatalog()
    c.header('ETag', etag)
    c.header('Cache-Control', 'public, max-age=60, must-revalidate')

    if (matchesIfNoneMatch(c.req.header('If-None-Match'), etag)) {
      return c.body(null, 304)
    }
    return c.json(catalog, 200)
  })

  routes.get('/catalog/assets/:key{.*}', async (c) => {
    const key = c.req.param('key') ?? ''
    const { body, contentType } = await platingAssets.getPublicAssetObject(key)
    c.header('Content-Type', contentType)
    c.header('Cache-Control', 'public, max-age=31536000, immutable')
    c.header('X-Content-Type-Options', 'nosniff')
    return c.body(new Uint8Array(body), 200)
  })

  return routes
}
