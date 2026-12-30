/**
 * [INPUT]: 使用 Hono、管理员认证路由、管理员认证服务、配置解析与内存仓储替身。
 * [OUTPUT]: 验证运营后台配置回退、管理员建号哈希与重名冲突、Cookie 登录/鉴权/退出、禁用账号拦截及登录限流分桶。
 * [POS]: 不依赖外部数据库的运营后台认证与配置单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Hono } from 'hono'
import { derivePublicAssetsBaseUrl, getAdminConfig, getPublicAssetsStorageConfig } from '../config.js'
import { AppError } from '../lib/errors.js'
import { handleError } from '../middleware/error-handler.js'
import { resolveRateLimitBucket } from '../middleware/rate-limit.js'
import type {
  AdminAuthRepository,
  AdminSessionWithUser,
  AdminUserRecord,
} from '../repositories/admin-auth-repository.js'
import { ADMIN_SESSION_COOKIE_NAME } from '../schemas/admin.js'
import { createAdminAuthService } from '../services/admin-auth-service.js'
import { createAdminAuthRoutes } from './admin-auth-routes.js'

function createInMemoryAdminAuthRepository(): AdminAuthRepository & {
  users: Map<string, AdminUserRecord>
  sessions: Map<string, AdminSessionWithUser['session']>
} {
  const users = new Map<string, AdminUserRecord>()
  const sessions = new Map<string, AdminSessionWithUser['session']>()

  return {
    users,
    sessions,
    async findByUsername(username) {
      for (const user of users.values()) {
        if (user.username === username) return user
      }
      return undefined
    },
    async createAdminUser({ username, passwordHash, displayName }) {
      for (const user of users.values()) {
        if (user.username === username) throw new AppError('ADMIN_USERNAME_TAKEN')
      }
      const now = new Date()
      const record: AdminUserRecord = {
        id: randomUUID(),
        username,
        passwordHash,
        displayName,
        isActive: true,
        lastLoginAt: null,
        createdAt: now,
        updatedAt: now,
      }
      users.set(record.id, record)
      return record
    },
    async createSessionAndMarkLogin({ adminUserId, tokenHash, expiresAt, now }) {
      const sessionId = randomUUID()
      sessions.set(tokenHash, {
        id: sessionId,
        adminUserId,
        tokenHash,
        expiresAt,
        revokedAt: null,
        createdAt: now,
      })
      const user = users.get(adminUserId)
      if (user) {
        user.lastLoginAt = now
        user.updatedAt = now
      }
      return { sessionId }
    },
    async findSessionByTokenHash(tokenHash) {
      const session = sessions.get(tokenHash)
      if (!session) return undefined
      const admin = users.get(session.adminUserId)
      if (!admin) return undefined
      return { session, admin }
    },
    async revokeSessionByTokenHash(tokenHash, now) {
      const session = sessions.get(tokenHash)
      if (session && session.revokedAt === null) session.revokedAt = now
    },
  }
}

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, '应返回 Set-Cookie 响应头')
  const firstSegment = setCookieHeader.split(';')[0]
  assert.ok(firstSegment?.startsWith(`${ADMIN_SESSION_COOKIE_NAME}=`))
  return firstSegment
}

test('getAdminConfig 与 getPublicAssetsStorageConfig 支持默认值、安全开关和 S3 回退', () => {
  const prodAdmin = getAdminConfig({ NODE_ENV: 'production' })
  assert.equal(prodAdmin.adminSessionTtlSeconds, 604800)
  assert.equal(prodAdmin.adminCookieSecure, true)

  const devAdmin = getAdminConfig({
    NODE_ENV: 'development',
    ADMIN_SESSION_TTL_SECONDS: '3600',
  })
  assert.equal(devAdmin.adminSessionTtlSeconds, 3600)
  assert.equal(devAdmin.adminCookieSecure, false)

  const overrideSecure = getAdminConfig({ NODE_ENV: 'development', ADMIN_COOKIE_SECURE: 'true' })
  assert.equal(overrideSecure.adminCookieSecure, true)

  const baseS3 = {
    S3_INTERNAL_ENDPOINT: 'http://127.0.0.1:8333',
    S3_PUBLIC_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'bita-dev',
    S3_ACCESS_KEY: 'ak',
    S3_SECRET_KEY: 'sk',
    S3_FORCE_PATH_STYLE: 'true',
  }
  const fallbackPublic = getPublicAssetsStorageConfig(baseS3)
  assert.equal(fallbackPublic.bucket, 'bita-dev')
  assert.equal(fallbackPublic.publicBaseUrl, '/api/v1/catalog/assets')

  const ossPublic = getPublicAssetsStorageConfig({
    ...baseS3,
    S3_INTERNAL_ENDPOINT: 'https://oss-cn-shanghai-internal.aliyuncs.com',
    S3_PUBLIC_ENDPOINT: 'https://oss-cn-shanghai.aliyuncs.com',
    S3_FORCE_PATH_STYLE: 'false',
    PUBLIC_ASSETS_S3_BUCKET: 'bita-assets-prod',
  })
  assert.equal(ossPublic.bucket, 'bita-assets-prod')
  assert.equal(ossPublic.accessKey, 'ak')
  assert.equal(ossPublic.publicBaseUrl, 'https://bita-assets-prod.oss-cn-shanghai.aliyuncs.com')

  const customCdn = getPublicAssetsStorageConfig({
    ...baseS3,
    PUBLIC_ASSETS_S3_BUCKET: 'bita-assets-prod',
    PUBLIC_ASSETS_PUBLIC_BASE_URL: 'https://assets.bita.net.cn/',
  })
  assert.equal(customCdn.publicBaseUrl, 'https://assets.bita.net.cn')

  const customUrlOnly = getPublicAssetsStorageConfig({
    ...baseS3,
    PUBLIC_ASSETS_PUBLIC_BASE_URL: 'https://cdn.bita.net.cn/public/',
  })
  assert.equal(customUrlOnly.bucket, 'bita-dev')
  assert.equal(customUrlOnly.publicBaseUrl, 'https://cdn.bita.net.cn/public')
  assert.equal(
    derivePublicAssetsBaseUrl({
      publicEndpoint: 'https://oss-cn-shanghai.aliyuncs.com/',
      bucket: 'bita-assets-staging',
      forcePathStyle: false,
    }),
    'https://bita-assets-staging.oss-cn-shanghai.aliyuncs.com',
  )
})

test('管理员登录、HttpOnly Cookie 鉴权、过期校验、退出与禁用账号拦截', async () => {
  let currentTime = new Date('2026-12-30T10:00:00Z')
  const repo = createInMemoryAdminAuthRepository()
  const adminAuth = createAdminAuthService(repo, {
    sessionTtlSeconds: 3600,
    now: () => currentTime,
  })

  const created = await adminAuth.createAdminUser({
    username: 'ops_admin',
    password: 'StrongPassword!123',
    displayName: '运营管理员',
  })
  assert.equal(created.username, 'ops_admin')

  await assert.rejects(
    () =>
      adminAuth.createAdminUser({
        username: 'ops_admin',
        password: 'AnotherPassword!123',
        displayName: '重复管理员',
      }),
    (err: unknown) => err instanceof AppError && err.code === 'ADMIN_USERNAME_TAKEN',
  )

  const app = new Hono()
  app.onError(handleError)
  app.route('/api/admin/v1', createAdminAuthRoutes(adminAuth, { cookieSecure: true, sessionTtlSeconds: 3600 }))

  // 错误密码返回 401
  const badLogin = await app.request('/api/admin/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ops_admin', password: 'WrongPassword' }),
  })
  assert.equal(badLogin.status, 401)
  assert.equal(((await badLogin.json()) as { code: string }).code, 'INVALID_CREDENTIALS')

  // 未携带 Cookie 访问 /me 返回 401
  const unauthMe = await app.request('/api/admin/v1/auth/me')
  assert.equal(unauthMe.status, 401)
  assert.equal(((await unauthMe.json()) as { code: string }).code, 'ADMIN_UNAUTHORIZED')

  // 正常登录写入 HttpOnly; SameSite=Lax; Path=/; Secure Cookie
  const loginRes = await app.request('/api/admin/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ops_admin', password: 'StrongPassword!123' }),
  })
  assert.equal(loginRes.status, 200)
  const setCookie = loginRes.headers.get('Set-Cookie')
  assert.ok(setCookie?.includes('HttpOnly'))
  assert.ok(setCookie?.includes('SameSite=Lax'))
  assert.ok(setCookie?.includes('Path=/'))
  assert.ok(setCookie?.includes('Secure'))
  const cookiePair = extractCookiePair(setCookie)
  const loginBody = (await loginRes.json()) as {
    admin: { id: string; username: string; displayName: string; lastLoginAt: string }
  }
  assert.equal(loginBody.admin.id, created.id)
  assert.equal(loginBody.admin.username, 'ops_admin')
  assert.equal(loginBody.admin.displayName, '运营管理员')
  assert.equal(loginBody.admin.lastLoginAt, currentTime.toISOString())

  // 携带 Cookie 访问 /me 成功
  const meRes = await app.request('/api/admin/v1/auth/me', {
    headers: { Cookie: cookiePair },
  })
  assert.equal(meRes.status, 200)
  const meBody = (await meRes.json()) as { admin: { id: string; username: string } }
  assert.equal(meBody.admin.id, created.id)
  assert.equal(meBody.admin.username, 'ops_admin')

  // 会话过期后自动失效
  currentTime = new Date('2026-12-30T11:00:01Z')
  const expiredMe = await app.request('/api/admin/v1/auth/me', {
    headers: { Cookie: cookiePair },
  })
  assert.equal(expiredMe.status, 401)

  // 恢复时间并在退出登录后撤销会话并清 Cookie
  currentTime = new Date('2026-12-30T10:30:00Z')
  const logoutRes = await app.request('/api/admin/v1/auth/logout', {
    method: 'POST',
    headers: { Cookie: cookiePair },
  })
  assert.equal(logoutRes.status, 200)
  assert.deepEqual(await logoutRes.json(), { ok: true })
  assert.ok(logoutRes.headers.get('Set-Cookie')?.includes('Max-Age=0'))

  const revokedMe = await app.request('/api/admin/v1/auth/me', {
    headers: { Cookie: cookiePair },
  })
  assert.equal(revokedMe.status, 401)

  // 禁用账号拒绝登录
  const stored = repo.users.get(created.id)
  assert.ok(stored)
  stored.isActive = false
  const disabledLogin = await app.request('/api/admin/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ops_admin', password: 'StrongPassword!123' }),
  })
  assert.equal(disabledLogin.status, 403)
  assert.equal(((await disabledLogin.json()) as { code: string }).code, 'ADMIN_DISABLED')

  // 管理员登录接口受 auth 限流分桶保护
  assert.equal(resolveRateLimitBucket('POST', '/api/admin/v1/auth/login'), 'auth')
})
