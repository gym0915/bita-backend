/**
 * [INPUT]: 使用 Hono、运营后台用户与模型统计路由、用户活跃服务、认证中间件及内存仓储替身。
 * [OUTPUT]: 验证模型统计鉴权、窗口、调用次数、Token 时段分布、费用、缓存节省和命中率。验证 API 鉴权当日去重与跨日重置、活跃写入失败不阻塞登录/刷新/鉴权，以及用户统计聚合与分页列表契约。
 * [POS]: 不依赖外部数据库的实时活跃埋点与用户运营看板单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Hono } from 'hono'
import { hashPassword } from '../lib/crypto.js'
import { AppError } from '../lib/errors.js'
import { createAuthMiddleware } from '../middleware/auth-middleware.js'
import { handleError } from '../middleware/error-handler.js'
import type { UserActivityRepository } from '../repositories/user-activity-repository.js'
import { ADMIN_SESSION_COOKIE_NAME, type UserActivitySource } from '../schemas/admin.js'
import { modelTypes } from '../schemas/model-analytics.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'
import { type AuthService, createAuthService } from '../services/auth-service.js'
import { createModelAnalyticsService } from '../services/model-analytics-service.js'
import { createUserActivityService } from '../services/user-activity-service.js'
import { createAdminAnalyticsRoutes } from './admin-analytics-routes.js'
import { createAdminUserRoutes } from './admin-user-routes.js'

const VALID_ADMIN_TOKEN = 'valid-admin-token'

function createMockAdminAuth(): AdminAuthService {
  return {
    sessionTtlSeconds: 604800,
    async createAdminUser() {
      throw new Error('not used')
    },
    async login() {
      throw new Error('not used')
    },
    async authenticate(token) {
      if (token !== VALID_ADMIN_TOKEN) throw new AppError('ADMIN_UNAUTHORIZED')
      return {
        id: randomUUID(),
        username: 'ops_admin',
        displayName: '运营管理员',
        lastLoginAt: null,
        sessionId: randomUUID(),
      }
    },
    async logout() {
      return { ok: true }
    },
  }
}

test('createAuthMiddleware 按 Asia/Shanghai 自然日去重上报 API 活跃，跨日重置且失败允许重试', async () => {
  const recorded: Array<{ userId: string; at: string }> = []
  let shouldFailNext = false
  let now = new Date('2026-12-30T15:59:50Z') // 上海 2026-12-30 23:59:50

  const mockAuth = {
    async authenticate(token: string) {
      return {
        userId: token,
        account: null,
        provider: 'apple',
        email: null,
        isPrivateEmail: false,
        status: 'active',
        displayName: '测试用户',
        sessionId: 'sid-1',
        installationId: 'inst-1',
      }
    },
    async recordApiActivity(userId: string) {
      recorded.push({ userId, at: now.toISOString() })
      if (shouldFailNext) {
        shouldFailNext = false
        return false
      }
      return true
    },
  } as unknown as AuthService

  const seenMap = new Map<string, string>()
  const app = new Hono()
  app.onError(handleError)
  app.get('/ping', createAuthMiddleware(mockAuth, { seenActivityDates: seenMap, now: () => now }), (c) =>
    c.json({ userId: c.var.auth.userId }),
  )

  // 同日多次请求只触发一次写入
  assert.equal((await app.request('/ping', { headers: { Authorization: 'Bearer user-1' } })).status, 200)
  assert.equal((await app.request('/ping', { headers: { Authorization: 'Bearer user-1' } })).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(recorded.length, 1)
  assert.equal(seenMap.get('user-1'), '2026-12-30')

  // 跨越上海午夜（UTC 16:00 = 上海次日 00:00）后再次上报
  now = new Date('2026-12-30T16:00:05Z') // 上海 2026-12-31 00:00:05
  assert.equal((await app.request('/ping', { headers: { Authorization: 'Bearer user-1' } })).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(recorded.length, 2)
  assert.equal(seenMap.get('user-1'), '2026-12-31')

  // 若写入失败返回 false，应清除去重标记以允许下一次请求重试且不阻塞当前接口
  shouldFailNext = true
  assert.equal((await app.request('/ping', { headers: { Authorization: 'Bearer user-2' } })).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(seenMap.has('user-2'), false)

  assert.equal((await app.request('/ping', { headers: { Authorization: 'Bearer user-2' } })).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(seenMap.get('user-2'), '2026-12-31')
  assert.equal(recorded.filter((entry) => entry.userId === 'user-2').length, 2)
})

test('authService 登录与刷新触发活跃埋点，写入异常不阻塞主流程', async () => {
  const userId = randomUUID()
  const sessionId = randomUUID()
  const passwordHash = await hashPassword('DevPassword!123')
  const activityCalls: Array<{ userId: string; source: UserActivitySource }> = []
  let throwOnActivity = false

  const fakeAuthRepo = {
    async findDevIdentity() {
      return {
        user: {
          id: userId,
          appAccountToken: randomUUID(),
          displayName: '开发用户',
          status: 'active',
          sessionVersion: 1,
          lastSyncSeq: 0,
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        passwordHash,
      }
    },
    async withSessionLock(_uid: string, run: (locked: unknown) => Promise<unknown>) {
      return run({
        user: {
          id: userId,
          displayName: '开发用户',
          status: 'active',
          sessionVersion: 1,
          deletedAt: null,
        },
        session: undefined,
        async createSession() {},
        async profile() {
          return { account: 'dev_u1', provider: 'dev_password', email: null }
        },
      })
    },
    async withRefreshLock(_tokenHash: string, run: (locked: unknown) => Promise<unknown>) {
      return run({
        record: {
          session: {
            id: sessionId,
            userId,
            revokedAt: null,
            expiresAt: new Date(Date.now() + 60_000),
          },
          user: { id: userId, status: 'active', deletedAt: null },
        },
        async revokeReusedToken() {
          return false
        },
        async rotate() {},
      })
    },
  } as unknown as Parameters<typeof createAuthService>[0]

  const authService = createAuthService(
    fakeAuthRepo,
    {
      devAuthEnabled: true,
      appleAuthMode: 'disabled',
      appleAllowedAudiences: ['com.guqinghua.bita'],
      appleJwksUrl: 'https://appleid.apple.com/auth/keys',
      jwtSecret: '0123456789abcdef0123456789abcdef',
      accessTokenTtl: 900,
      refreshTokenTtl: 2592000,
      takeoverTokenTtl: 300,
    },
    {
      async onUserActivity(uid, source) {
        activityCalls.push({ userId: uid, source })
        if (throwOnActivity) throw new Error('db down')
        return true
      },
    },
  )

  const loginRes = await authService.devLogin({
    account: 'dev_u1',
    password: 'DevPassword!123',
    installationId: 'inst-1',
  })
  assert.ok('accessToken' in loginRes)
  assert.deepEqual(activityCalls, [{ userId, source: 'login' }])

  // 即使埋点抛异常，refresh 依然正常返回新令牌
  throwOnActivity = true
  const refreshRes = await authService.refresh('opaque-refresh-token')
  assert.ok(refreshRes.accessToken)
  assert.deepEqual(activityCalls, [
    { userId, source: 'login' },
    { userId, source: 'refresh' },
  ])
})

test('运营后台用户统计聚合、补齐空日、次日留存计算与分页用户列表', async () => {
  const capturedStatsQuery: Array<{ startDate: string; endDate: string; provider: string }> = []
  const capturedListQuery: Array<{ page: number; pageSize: number; q: string; provider: string }> = []
  let failUpsert = false

  const repo: UserActivityRepository = {
    async upsertDailyActivity() {
      if (failUpsert) throw new Error('connection refused')
    },
    async queryUserStatsData(input) {
      capturedStatsQuery.push(input)
      return {
        totalUsers: 42,
        dailyNewUsers: [
          { date: '2026-12-29', count: 5 },
          { date: '2026-12-30', count: 10 },
          { date: '2026-12-31', count: 3 },
        ],
        dailyActivity: [
          { date: '2026-12-30', dau: 12, returningUsers: 4, d1RetainedFromPrevDay: 2 },
          { date: '2026-12-31', dau: 11, returningUsers: 8, d1RetainedFromPrevDay: 4 },
        ],
      }
    },
    async listUsers(input) {
      capturedListQuery.push(input)
      return {
        total: 2,
        items: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            shortId: '11111111',
            displayName: '老用户',
            status: 'active',
            provider: 'apple',
            account: null,
            email: 'old@example.com',
            createdAt: new Date('2026-12-20T04:00:00Z'),
            registeredDate: '2026-12-20',
            lastActiveDate: '2026-12-31',
            lastSeenAt: new Date('2026-12-31T01:00:00Z'),
            activeDaysAfterRegister: 4,
          },
          {
            id: '22222222-2222-4222-8222-222222222222',
            shortId: '22222222',
            displayName: '新用户',
            status: 'active',
            provider: 'dev_password',
            account: 'dev_new',
            email: null,
            createdAt: new Date('2026-12-31T00:10:00Z'),
            registeredDate: '2026-12-31',
            lastActiveDate: '2026-12-31',
            lastSeenAt: new Date('2026-12-31T00:15:00Z'),
            activeDaysAfterRegister: 0,
          },
        ],
      }
    },
  }

  // 上海时间 2026-12-31 09:00:00
  const userActivity = createUserActivityService(repo, { now: () => new Date('2026-12-31T01:00:00Z') })

  // recordActivity 在数据库异常时只记日志返回 false，不抛出
  failUpsert = true
  assert.equal(await userActivity.recordActivity('user-1', 'api'), false)
  failUpsert = false
  assert.equal(await userActivity.recordActivity('user-1', 'login'), true)

  const app = new Hono()
  app.onError(handleError)
  app.route('/api/admin/v1', createAdminUserRoutes(createMockAdminAuth(), userActivity))

  const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${VALID_ADMIN_TOKEN}`

  // 查询最近 4 天统计（应补齐 12-28 的零值并精确计算昨日留存率 4/10 = 0.4）
  const statsRes = await app.request('/api/admin/v1/users/stats?days=4&provider=apple', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(statsRes.status, 200)
  assert.deepEqual(capturedStatsQuery[0], {
    startDate: '2026-12-28',
    endDate: '2026-12-31',
    provider: 'apple',
  })
  const stats = (await statsRes.json()) as {
    timezone: string
    summary: {
      totalUsers: number
      todayNewUsers: number
      todayReturningUsers: number
      todayDau: number
      yesterdayNewUsers: number
      yesterdayD1RetainedUsers: number
      yesterdayD1RetentionRate: number
    }
    daily: Array<{
      date: string
      newUsers: number
      returningUsers: number
      dau: number
      d1RetainedFromPrevDay: number
    }>
  }
  assert.equal(stats.timezone, 'Asia/Shanghai')
  assert.deepEqual(stats.summary, {
    totalUsers: 42,
    todayNewUsers: 3,
    todayReturningUsers: 8,
    todayDau: 11,
    yesterdayNewUsers: 10,
    yesterdayD1RetainedUsers: 4,
    yesterdayD1RetentionRate: 0.4,
  })
  assert.deepEqual(stats.daily, [
    { date: '2026-12-28', newUsers: 0, returningUsers: 0, dau: 0, d1RetainedFromPrevDay: 0 },
    { date: '2026-12-29', newUsers: 5, returningUsers: 0, dau: 0, d1RetainedFromPrevDay: 0 },
    { date: '2026-12-30', newUsers: 10, returningUsers: 4, dau: 12, d1RetainedFromPrevDay: 2 },
    { date: '2026-12-31', newUsers: 3, returningUsers: 8, dau: 11, d1RetainedFromPrevDay: 4 },
  ])

  // days=1 时仍会覆盖昨日数据计算 yesterdayNewUsers 与 yesterdayD1RetentionRate
  const stats1DayRes = await app.request('/api/admin/v1/users/stats?days=1', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(stats1DayRes.status, 200)
  assert.equal(capturedStatsQuery[1]?.startDate, '2026-12-30')

  // 非法参数返回 400
  const invalidStatsRes = await app.request('/api/admin/v1/users/stats?days=0', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(invalidStatsRes.status, 400)

  // 分页用户列表
  const listRes = await app.request('/api/admin/v1/users?page=1&pageSize=20&q=用户&provider=all', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(listRes.status, 200)
  assert.deepEqual(capturedListQuery[0], { page: 1, pageSize: 20, q: '用户', provider: 'all' })
  const listBody = (await listRes.json()) as {
    page: number
    pageSize: number
    total: number
    items: Array<{
      displayName: string
      registeredDate: string
      lastActiveDate: string | null
      activeDaysAfterRegister: number
      returnedAfterRegister: boolean
    }>
  }
  assert.equal(listBody.total, 2)
  assert.equal(listBody.items[0]?.registeredDate, '2026-12-20')
  assert.equal(listBody.items[0]?.activeDaysAfterRegister, 4)
  assert.equal(listBody.items[0]?.returnedAfterRegister, true)
  assert.equal(listBody.items[1]?.activeDaysAfterRegister, 0)
  assert.equal(listBody.items[1]?.returnedAfterRegister, false)
})

test('模型统计校验管理员和查询，按上海自然日返回完整空态', async () => {
  const app = new Hono()
  app.onError(handleError)
  const analytics = createModelAnalyticsService(
    async ({ jobTypes, status }) => {
      assert.deepEqual(jobTypes, modelTypes)
      assert.equal(status, 'all')
      return []
    },
    () => new Date('2026-12-30T16:00:00Z'),
  )
  app.route('/api/admin/v1', createAdminAnalyticsRoutes(createMockAdminAuth(), analytics))
  const path = '/api/admin/v1/analytics/model-invocations'
  const request = (params: string) =>
    app.request(path + params, { headers: { Cookie: `${ADMIN_SESSION_COOKIE_NAME}=${VALID_ADMIN_TOKEN}` } })
  assert.equal((await app.request(path)).status, 401)
  for (const params of ['?range=1d', '?status=done', '?jobTypes=meal_edit,bad']) {
    const response = await request(params)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, 'VALIDATION_ERROR')
  }
  for (const [params, range, start, end] of [
    ['', '7d', '2026-12-25', '2027-01-01'],
    ['?range=today&jobTypes=', 'today', '2026-12-31', '2027-01-01'],
    ['?range=yesterday', 'yesterday', '2026-12-30', '2026-12-31'],
    ['?range=30d', '30d', '2026-12-02', '2027-01-01'],
  ] as const) {
    const response = await request(params)
    assert.equal(response.status, 200)
    const data = (await response.json()) as Awaited<ReturnType<typeof analytics>>
    assert.equal(data.timezone, 'Asia/Shanghai')
    assert.equal(data.range, range)
    assert.equal(data.startAt, `${start}T00:00:00+08:00`)
    assert.equal(data.endAt, `${end}T00:00:00+08:00`)
    assert.deepEqual(data.summary, {
      totalCalls: 0,
      succeededCalls: 0,
      failedCalls: 0,
      successRate: null,
      peakHour: null,
      peakHourLabel: null,
      peakHourCalls: 0,
      topJobType: null,
      topJobTypeCalls: 0,
    })
    assert.equal(data.tokens.summary.totalTokens, 0)
    assert.equal(data.tokens.summary.peakHour, null)
    for (const item of [data.tokens.summary, ...data.tokens.hourly, ...data.tokens.periods]) {
      assert.deepEqual([item.estimatedCostCny, item.cacheSavedCny], [null, null])
      assert.deepEqual([item.cacheHitTokens, item.cacheMissTokens, item.cacheHitRate], [0, 0, null])
    }
    assert.equal(data.hourly.length, 24)
    assert.equal(data.periods.length, 6)
    for (const item of [...data.hourly, ...data.periods]) {
      assert.deepEqual([item.total, item.ratio, item.succeeded, item.failed, item.successRate], [0, 0, 0, 0, null])
      assert.deepEqual(Object.keys(item.byType), modelTypes)
      assert.ok(Object.values(item.byType).every((n) => n === 0))
    }
  }
})

test('模型统计按固定时段汇总全天调用，峰值并列取最早小时', async () => {
  const analytics = createModelAnalyticsService(async () =>
    Array.from({ length: 24 }, (_, hour) => ({
      hour,
      model: hour === 17 || hour === 6 ? 'deepseek-flash' : 'unpriced-model',
      isPeak: hour === 17,
      jobType: hour % 2 ? 'meal_edit' : 'recipe_generate',
      status: hour % 2 ? 'failed' : 'succeeded',
      calls: 1,
      totalTokens: hour === 17 ? 90 : hour === 6 ? 10 : 0,
      inputTokens: hour === 17 ? 80 : hour === 6 ? 5 : 0,
      outputTokens: hour === 17 ? 10 : hour === 6 ? 5 : 0,
      reasoningTokens: hour === 17 ? 4 : 0,
      cacheHitTokens: hour === 17 ? 60 : 0,
      cacheMissTokens: hour === 17 ? 20 : hour === 6 ? 5 : 0,
    })),
  )
  const app = createAdminAnalyticsRoutes(createMockAdminAuth(), analytics)
  const response = await app.request('/analytics/model-invocations', {
    headers: { Cookie: `${ADMIN_SESSION_COOKIE_NAME}=${VALID_ADMIN_TOKEN}` },
  })
  assert.equal(response.status, 200)
  const data = (await response.json()) as Awaited<ReturnType<typeof analytics>>
  const { inputTokens, outputTokens, reasoningTokens, cacheHitTokens, cacheMissTokens, cacheHitRate } =
    data.tokens.summary
  assert.deepEqual(
    [inputTokens, outputTokens, reasoningTokens, cacheHitTokens, cacheMissTokens, cacheHitRate],
    [85, 15, 4, 60, 25, 0.7059],
  )
  assert.equal(data.tokens.summary.estimatedCostCny, 0.000147)
  assert.equal(data.tokens.summary.cacheSavedCny, 0.000118)
  assert.equal(data.tokens.hourly[6]?.cacheSavedCny, null)
  assert.equal(data.tokens.hourly[0]?.estimatedCostCny, null)
  assert.equal(data.tokens.hourly[6]?.cacheHitRate, 0)
  for (const item of [data.tokens.hourly[17], data.tokens.periods[4]]) {
    assert.deepEqual([item.estimatedCostCny, item.cacheSavedCny], [0.000122, 0.000118])
    assert.deepEqual([item.inputTokens, item.outputTokens, item.reasoningTokens], [80, 10, 4])
    assert.deepEqual([item.cacheHitTokens, item.cacheMissTokens, item.cacheHitRate], [60, 20, 0.75])
  }
  assert.deepEqual(
    data.hourly.map((h) => h.hour),
    Array.from({ length: 24 }, (_, i) => i),
  )
  assert.equal(data.tokens.summary.totalTokens, 100)
  assert.equal(data.tokens.summary.peakHour, 17)
  assert.equal(data.tokens.summary.topJobType, 'meal_edit')
  assert.equal(data.tokens.hourly[17]?.byType.meal_edit, 90)
  assert.equal(data.tokens.periods[4]?.ratio, 0.9)
  assert.equal(data.hourly[23]?.rangeLabel, '23:00 - 24:00')
  assert.deepEqual(
    data.periods.map((p) => [p.key, p.total, p.succeeded, p.failed, p.byType.meal_edit]),
    [
      ['dawn', 6, 3, 3, 3],
      ['breakfast', 4, 2, 2, 2],
      ['lunch', 4, 2, 2, 2],
      ['afternoon', 3, 2, 1, 1],
      ['dinner', 4, 2, 2, 2],
      ['night', 3, 1, 2, 2],
    ],
  )
  assert.equal(data.periods[0]?.ratio, 0.25)
  assert.equal(data.periods[3]?.successRate, 0.6667)
  assert.deepEqual(data.summary, {
    totalCalls: 24,
    succeededCalls: 12,
    failedCalls: 12,
    successRate: 0.5,
    peakHour: 0,
    peakHourLabel: '00:00 - 01:00',
    peakHourCalls: 1,
    topJobType: 'recipe_generate',
    topJobTypeCalls: 12,
  })
})
