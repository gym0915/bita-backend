/**
 * [INPUT]: 依赖摆盘素材服务与 If-None-Match 匹配函数。
 * [OUTPUT]: 注册 C 端只读公开目录接口 GET /catalog/plating-assets，支持 ETag 与 304 协商缓存。
 * [POS]: 挂载于 /api/v1 入口，供客户端按需增量拉取动态摆盘公共素材目录。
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

  return routes
}
