/**
 * [INPUT]: 使用 Hono、数据库连接、认证路由和服务配置。
 * [OUTPUT]: 提供健康检查和 API v1 认证接口。
 * [POS]: API 入口，组装认证各层和 HTTP 中间件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { getConfig } from './config.js'
import { createDatabase } from './db/client.js'
import { errorResponse, handleError } from './middleware/error-handler.js'
import { createAuthRepository } from './repositories/auth-repository.js'
import { createAuthRoutes } from './routes/auth-routes.js'
import { createAuthService } from './services/auth-service.js'

let settings: ReturnType<typeof getConfig>
try {
  settings = getConfig()
} catch (error) {
  console.error(error instanceof Error ? error.message : '配置无效')
  process.exit(1)
}

const { db, pool } = createDatabase(settings.databaseUrl)
const auth = createAuthService(createAuthRepository(db), settings)
const app = new Hono()
app.onError(handleError)
app.notFound((c) => errorResponse(c, 'NOT_FOUND'))

// 只记录已注册的路径，避免日志包含 URL 中的用户输入。
const requestPaths = new Set<string>()
app.use('*', async (c, next) => {
  const start = performance.now()
  await next()
  const request = `${c.req.method} ${c.req.path}`
  const target = requestPaths.has(request) ? request : 'UNKNOWN'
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
for (const route of app.routes) {
  if (route.method !== 'ALL') requestPaths.add(`${route.method} ${route.path}`)
}

const server = serve({ fetch: app.fetch, hostname: settings.host, port: settings.port }, () => {
  console.log(`API 已启动：http://${settings.host}:${settings.port}`)
})
server.on('error', () => {
  console.error('API 监听失败，请检查 HOST 和 PORT')
  process.exit(1)
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => { void pool.end().finally(() => process.exit(0)) }))
}
