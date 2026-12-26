/**
 * [INPUT]: 依赖 Hono 与请求体限额中间件、内存限流中间件及客户端 IP 提取函数。
 * [OUTPUT]: 验证分路径 413 体积拦截、畸形 Content-Length 拦截、429 限流与恢复、内存上限淘汰及反代头防伪造。
 * [POS]: 不依赖数据库的 HTTP 入口安全中间件单元测试（Shackles 门禁）。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { createApiBodyLimitMiddleware, HTTP_BODY_LIMITS, resolveBodyLimitBytes } from './body-limit.js'
import { handleError } from './error-handler.js'
import {
  createApiRateLimitMiddleware,
  createRateLimiter,
  extractClientIp,
  resolveRateLimitBucket,
} from './rate-limit.js'

// =============================================================================
// 请求体体积限制测试
// =============================================================================

test('resolveBodyLimitBytes 按路由正确分配 64 KiB / 256 KiB / 5 MiB 上限', () => {
  assert.equal(resolveBodyLimitBytes('/api/v1/auth/apple'), HTTP_BODY_LIMITS.defaultBytes)
  assert.equal(resolveBodyLimitBytes('/api/v1/me'), HTTP_BODY_LIMITS.defaultBytes)
  assert.equal(resolveBodyLimitBytes('/api/v1/media/uploads'), HTTP_BODY_LIMITS.defaultBytes)
  assert.equal(resolveBodyLimitBytes('/api/v1/jobs/recipe-generate'), HTTP_BODY_LIMITS.jobsBytes)
  assert.equal(resolveBodyLimitBytes('/api/v1/sync/push'), HTTP_BODY_LIMITS.syncBytes)
})

test('createApiBodyLimitMiddleware 拦截超限流式请求体、超限 Content-Length 与畸形 Content-Length', async () => {
  const app = new Hono()
  app.onError(handleError)
  app.use(
    '/api/v1/*',
    createApiBodyLimitMiddleware({
      defaultBytes: 64,
      jobsBytes: 128,
      syncBytes: 256,
    }),
  )
  app.post('/api/v1/auth/apple', async (c) => c.json({ ok: true, size: (await c.req.text()).length }))
  app.post('/api/v1/jobs/recipe-generate', async (c) => c.json({ ok: true, size: (await c.req.text()).length }))
  app.post('/api/v1/sync/push', async (c) => c.json({ ok: true, size: (await c.req.text()).length }))

  // 正常小请求放行
  const okAuth = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    body: 'a'.repeat(64),
  })
  assert.equal(okAuth.status, 200)

  // 无 Content-Length 超限流式请求 -> 413 PAYLOAD_TOO_LARGE
  const oversizeAuth = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    body: 'a'.repeat(65),
  })
  assert.equal(oversizeAuth.status, 413)
  assert.deepEqual(await oversizeAuth.json(), { code: 'PAYLOAD_TOO_LARGE', message: '请求体过大' })

  // 显式 Content-Length 超限 -> 413
  const oversizeHeader = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'Content-Length': '999999' },
    body: 'x',
  })
  assert.equal(oversizeHeader.status, 413)

  // 畸形 Content-Length（防绕过 parseInt > maxSize） -> 400 VALIDATION_ERROR
  const malformedHeader = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'Content-Length': 'invalid-length' },
    body: 'x',
  })
  assert.equal(malformedHeader.status, 400)
  assert.equal(((await malformedHeader.json()) as { code: string }).code, 'VALIDATION_ERROR')

  // /jobs/* 放行 100B（>64B）但拒绝 129B
  assert.equal(
    (await app.request('/api/v1/jobs/recipe-generate', { method: 'POST', body: 'b'.repeat(100) })).status,
    200,
  )
  assert.equal(
    (await app.request('/api/v1/jobs/recipe-generate', { method: 'POST', body: 'b'.repeat(129) })).status,
    413,
  )

  // /sync/* 放行 200B（>128B）但拒绝 257B
  assert.equal((await app.request('/api/v1/sync/push', { method: 'POST', body: 'c'.repeat(200) })).status, 200)
  assert.equal((await app.request('/api/v1/sync/push', { method: 'POST', body: 'c'.repeat(257) })).status, 413)
})

// =============================================================================
// 限流器与客户端 IP 提取测试
// =============================================================================

test('createRateLimiter 支持固定窗口计数、过期恢复与 maxEntries 内存上限淘汰', () => {
  let current = 1_000_000
  const limiter = createRateLimiter({ windowMs: 10_000, max: 2, maxEntries: 3, now: () => current })

  assert.equal(limiter.consume('ip-1').allowed, true)
  assert.equal(limiter.consume('ip-1').allowed, true)
  const blocked = limiter.consume('ip-1')
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.retryAfterSeconds, 10)

  // 时间前进超过窗口后恢复放行
  current += 10_000
  assert.equal(limiter.consume('ip-1').allowed, true)

  // 大量随机 IP 写入不得突破 maxEntries 内存上限
  for (let i = 0; i < 20; i += 1) {
    limiter.consume(`spoof-ip-${i}`)
  }
  assert.ok(limiter.size() <= 3)
})

test('extractClientIp 仅在可信回环反代下读取 X-Real-IP / X-Forwarded-For 最右跳点', async () => {
  const app = new Hono()
  app.get('/loopback', (c) => c.text(extractClientIp(c, { trustProxy: true, peerAddress: '127.0.0.1' })))
  app.get('/public', (c) => c.text(extractClientIp(c, { trustProxy: true, peerAddress: '203.0.113.9' })))
  app.get('/no-trust', (c) => c.text(extractClientIp(c, { trustProxy: false, peerAddress: '127.0.0.1' })))

  // 来自本机 Caddy（127.0.0.1）时优先使用 X-Real-IP
  const realIpRes = await app.request('/loopback', {
    headers: { 'X-Real-IP': '198.51.100.10', 'X-Forwarded-For': '1.1.1.1, 198.51.100.20' },
  })
  assert.equal(await realIpRes.text(), '198.51.100.10')

  // 无 X-Real-IP 时取 X-Forwarded-For 最右侧跳点，防客户端伪造左侧 IP
  const xffRes = await app.request('/loopback', {
    headers: { 'X-Forwarded-For': '8.8.8.8, 198.51.100.20' },
  })
  assert.equal(await xffRes.text(), '198.51.100.20')

  // 非回环直连对端（公网 IP）必须忽略伪造的代理头
  const publicRes = await app.request('/public', {
    headers: { 'X-Real-IP': '10.0.0.1', 'X-Forwarded-For': '10.0.0.2' },
  })
  assert.equal(await publicRes.text(), '203.0.113.9')

  // 关闭 trustProxy 时始终使用直连地址
  const noTrustRes = await app.request('/no-trust', {
    headers: { 'X-Real-IP': '198.51.100.10' },
  })
  assert.equal(await noTrustRes.text(), '127.0.0.1')
})

test('createApiRateLimitMiddleware 覆盖敏感路由分桶、返回 429 与 Retry-After 且隔离不同 IP', async () => {
  assert.equal(resolveRateLimitBucket('POST', '/api/v1/auth/apple'), 'auth')
  assert.equal(resolveRateLimitBucket('POST', '/api/v1/auth/logout'), null)
  assert.equal(resolveRateLimitBucket('DELETE', '/api/v1/me'), 'accountDeletion')
  assert.equal(resolveRateLimitBucket('GET', '/api/v1/account-deletions/123'), 'deletionStatus')
  assert.equal(resolveRateLimitBucket('POST', '/api/v1/media/uploads'), 'mediaUploads')
  assert.equal(resolveRateLimitBucket('POST', '/api/v1/jobs/recipe-triage'), 'jobs')
  assert.equal(resolveRateLimitBucket('GET', '/api/v1/me'), null)

  let current = 2_000_000
  const app = new Hono()
  app.onError(handleError)
  app.use(
    '/api/v1/*',
    createApiRateLimitMiddleware({
      enabled: true,
      trustProxy: true,
      limits: {
        auth: { windowMs: 30_000, max: 2 },
        deletionStatus: { windowMs: 30_000, max: 1 },
      },
      now: () => current,
    }),
  )
  app.post('/api/v1/auth/apple', (c) => c.json({ ok: true }))
  app.get('/api/v1/account-deletions/:id', (c) => c.json({ ok: true }))

  const reqA = () => app.request('/api/v1/auth/apple', { method: 'POST', headers: { 'X-Real-IP': '198.51.100.1' } })
  const reqB = () => app.request('/api/v1/auth/apple', { method: 'POST', headers: { 'X-Real-IP': '198.51.100.2' } })

  assert.equal((await reqA()).status, 200)
  assert.equal((await reqA()).status, 200)
  const limitedA = await reqA()
  assert.equal(limitedA.status, 429)
  assert.equal(limitedA.headers.get('Retry-After'), '30')
  assert.deepEqual(await limitedA.json(), { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' })

  // 不同客户端 IP 不受影响
  assert.equal((await reqB()).status, 200)

  // 注销状态轮询使用独立分桶
  assert.equal(
    (await app.request('/api/v1/account-deletions/123', { headers: { 'X-Real-IP': '198.51.100.1' } })).status,
    200,
  )
  assert.equal(
    (await app.request('/api/v1/account-deletions/123', { headers: { 'X-Real-IP': '198.51.100.1' } })).status,
    429,
  )

  // 窗口过期后恢复
  current += 30_000
  assert.equal((await reqA()).status, 200)
})
