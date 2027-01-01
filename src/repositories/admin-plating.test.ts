/**
 * [INPUT]: 使用 bita_test 数据库、Drizzle 迁移与运营后台仓储（管理员认证、摆盘素材、用户每日活跃、模型统计）。
 * [OUTPUT]: 验证模型统计时间边界、分时计价、缓存聚合与筛选 SQL。在真实 PostgreSQL 上验证 素盘非空外键、联查与引用保护、管理员会话、摆盘三图素材唯一约束与模糊搜索、日活 ON CONFLICT 幂等及上海时区统计与分页列表 SQL。
 * [POS]: 运营后台数据访问层的真实数据库集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import {
  adminUsers,
  aiJobs,
  plainPlates,
  platingAssets,
  promptInvocations,
  userDailyActivity,
  userIdentities,
  users,
} from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import { modelQuery } from '../schemas/model-analytics.js'
import { createModelAnalyticsService } from '../services/model-analytics-service.js'
import { createAdminAuthRepository } from './admin-auth-repository.js'
import { createModelAnalyticsRepository } from './model-analytics-repository.js'
import { createPlatingAssetRepository } from './plating-asset-repository.js'
import { createUserActivityRepository } from './user-activity-repository.js'

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']

before(async () => {
  const url = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  database = createDatabase(url.href)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
})

after(async () => {
  await database?.pool.end()
})

test('admin_users / admin_sessions 与 plating_assets 仓储在真实 PostgreSQL 正常工作', async (t) => {
  const adminRepo = createAdminAuthRepository(db)
  const platingRepo = createPlatingAssetRepository(db)
  const suffix = randomUUID().slice(0, 8)
  const username = `ops_${suffix}`
  const createdAdmin = await adminRepo.createAdminUser({
    username,
    passwordHash: 'argon2-hash-placeholder',
    displayName: '测试运营',
  })
  const createdAssetIds: string[] = []

  t.after(async () => {
    if (createdAssetIds.length > 0) {
      await db.delete(platingAssets).where(inArray(platingAssets.id, createdAssetIds))
    }
    await db.delete(plainPlates).where(eq(plainPlates.createdBy, createdAdmin.id))
    await db.delete(adminUsers).where(eq(adminUsers.id, createdAdmin.id))
  })

  await assert.rejects(
    () =>
      adminRepo.createAdminUser({
        username,
        passwordHash: 'argon2-hash-placeholder',
        displayName: '重复运营',
      }),
    (err: unknown) => err instanceof AppError && err.code === 'ADMIN_USERNAME_TAKEN',
  )

  const loginTime = new Date('2026-12-30T10:00:00Z')
  const tokenHash = `hash_${randomUUID()}`
  await adminRepo.createSessionAndMarkLogin({
    adminUserId: createdAdmin.id,
    tokenHash,
    expiresAt: new Date('2027-01-06T10:00:00Z'),
    now: loginTime,
  })
  const found = await adminRepo.findSessionByTokenHash(tokenHash)
  assert.equal(found?.admin.username, username)
  assert.equal(found?.admin.lastLoginAt?.toISOString(), loginTime.toISOString())

  await adminRepo.revokeSessionByTokenHash(tokenHash, new Date('2026-12-30T11:00:00Z'))
  const afterRevoke = await adminRepo.findSessionByTokenHash(tokenHash)
  assert.ok(afterRevoke?.session.revokedAt)

  const code = `vessel_test_${suffix}`
  const uploadedAt = new Date('2026-12-30T09:50:00Z')
  const publishedAt = new Date('2026-12-30T10:00:00Z')
  const plate = await platingRepo.createPlain({
    code: 'plate_' + suffix,
    name: '素盘',
    createdBy: createdAdmin.id,
    objectKey: 'plain.png',
    imageUrl: 'https://example.com/plain.png',
    sha256: 'a'.repeat(64),
    mimeType: 'image/png',
    byteSize: 30,
    width: 20,
    height: 20,
  })
  const createdAsset = await platingRepo.create({
    plainPlateId: plate.id,
    code,
    name: '青花瓷盘',
    nameEn: 'Porcelain_Plate',
    status: 'published',
    sortOrder: 3,
    objectKey: `plating/complete/${'1'.repeat(16)}.png`,
    imageUrl: `/api/v1/catalog/assets/plating/complete/${'1'.repeat(16)}.png`,
    sha256: '1'.repeat(64),
    mimeType: 'image/png',
    byteSize: 12345,
    width: 512,
    height: 512,
    textureObjectKey: `plating/texture/${'4'.repeat(16)}.png`,
    textureImageUrl: `/api/v1/catalog/assets/plating/texture/${'4'.repeat(16)}.png`,
    textureSha256: '4'.repeat(64),
    metaJson: { shape: 'round', material: 'ceramic' },
    createdBy: createdAdmin.id,
    uploadedAt,
    publishedAt,
  })
  createdAssetIds.push(createdAsset.id)
  assert.equal(createdAsset.kind, 'complete_plate')
  assert.equal(createdAsset.plainSha256, plate.sha256)
  assert.equal(createdAsset.textureSha256, '4'.repeat(64))
  assert.equal(createdAsset.uploadedAt.toISOString(), uploadedAt.toISOString())
  assert.equal(createdAsset.publishedAt?.toISOString(), publishedAt.toISOString())

  // 验证关键词模糊搜索（匹配 name / nameEn / code，且转义下划线）
  const foundByEn = await platingRepo.list({ status: 'published', q: 'porcelain_' })
  assert.ok(foundByEn.some((row) => row.id === createdAsset.id))
  const foundByCode = await platingRepo.list({ q: suffix })
  assert.equal(foundByCode.length, 1)
  assert.equal(foundByCode[0]?.id, createdAsset.id)

  await assert.rejects(
    () =>
      platingRepo.create({
        plainPlateId: plate.id,
        code,
        name: '重复盘',
        objectKey: 'plating/complete/dup.png',
        imageUrl: '/api/v1/catalog/assets/plating/complete/dup.png',
        sha256: '2'.repeat(64),
        mimeType: 'image/png',
        byteSize: 100,
        width: 100,
        height: 100,
      }),
    (err: unknown) => err instanceof AppError && err.code === 'PLATING_ASSET_CODE_CONFLICT',
  )

  assert.equal(foundByCode[0]?.plainPlate.id, plate.id)
  await assert.rejects(
    db.execute(sql`UPDATE plating_assets SET plain_plate_id = NULL WHERE id = ${createdAsset.id}`),
    (error: unknown) => error instanceof Error && (error.cause as { code?: string })?.code === '23502',
  )
  assert.equal((await platingRepo.listPlain({ q: suffix, status: 'active' }))[0]?.vesselCount, 1)
  await assert.rejects(db.delete(plainPlates).where(eq(plainPlates.id, plate.id)))
  await platingRepo.updatePlain(plate.id, { shape: 'oval', status: 'retired' })
  assert.equal((await platingRepo.list({ q: suffix }))[0]?.plainPlate.shape, 'oval')
  await assert.rejects(platingRepo.update(createdAsset.id, { plainPlateId: plate.id }), AppError)
  await assert.rejects(platingRepo.update(createdAsset.id, { plainPlateId: randomUUID() }), AppError)
  const updated = await platingRepo.update(createdAsset.id, {
    status: 'retired',
    retiredAt: new Date('2026-12-30T12:00:00Z'),
    updatedAt: new Date('2026-12-30T12:00:00Z'),
  })
  assert.equal(updated?.status, 'retired')
  assert.ok(updated?.retiredAt)
})

test('user_daily_activity 幂等写入、上海自然日留存聚合与用户分页查询 SQL 正确', async (t) => {
  const activityRepo = createUserActivityRepository(db)
  const tag = randomUUID().slice(0, 8)
  const u1 = randomUUID()
  const u2 = randomUUID()
  const u3 = randomUUID()
  const createdUserIds = [u1, u2, u3]

  t.after(async () => {
    await db.delete(userIdentities).where(inArray(userIdentities.userId, createdUserIds))
    await db.delete(userDailyActivity).where(inArray(userDailyActivity.userId, createdUserIds))
    await db.delete(users).where(inArray(users.id, createdUserIds))
  })

  // u1: 2026-12-29 注册（上海时间 2026-12-29 22:00），2026-12-30 回访（D1）且 2026-12-31 回访
  // u2: 2026-12-30 注册（上海时间 2026-12-30 01:00），2026-12-30 登录，2026-12-31 回访（D1）
  // u3: 2026-12-31 注册（上海时间 2026-12-31 00:30，UTC 仍在 12-30 16:30！），2026-12-31 当天活跃
  await db.insert(users).values([
    { id: u1, displayName: `老用户_${tag}`, createdAt: new Date('2026-12-29T14:00:00Z') },
    { id: u2, displayName: `昨日新客_${tag}`, createdAt: new Date('2026-12-29T17:00:00Z') },
    { id: u3, displayName: `今日新客_${tag}`, createdAt: new Date('2026-12-30T16:30:00Z') },
  ])
  await db.insert(userIdentities).values([
    { userId: u1, provider: 'apple', providerSubject: `apple_u1_${tag}`, email: `u1_${tag}@example.com` },
    { userId: u2, provider: 'apple', providerSubject: `apple_u2_${tag}`, email: `u2_${tag}@example.com` },
    { userId: u3, provider: 'dev_password', providerSubject: `dev_u3_${tag}` },
  ])

  // 同日两次 upsert 保持 first_seen_at 不变、更新 last_seen_at 与 last_source
  const t1 = new Date('2026-12-30T02:00:00Z')
  const t2 = new Date('2026-12-30T05:00:00Z')
  await activityRepo.upsertDailyActivity({ userId: u1, activeDate: '2026-12-30', source: 'login', now: t1 })
  await activityRepo.upsertDailyActivity({ userId: u1, activeDate: '2026-12-30', source: 'api', now: t2 })
  const [u1Row] = await db.select().from(userDailyActivity).where(eq(userDailyActivity.userId, u1))
  assert.equal(u1Row?.firstSeenAt.toISOString(), t1.toISOString())
  assert.equal(u1Row?.lastSeenAt.toISOString(), t2.toISOString())
  assert.equal(u1Row?.lastSource, 'api')

  await activityRepo.upsertDailyActivity({
    userId: u1,
    activeDate: '2026-12-31',
    source: 'refresh',
    now: new Date('2026-12-31T01:00:00Z'),
  })
  await activityRepo.upsertDailyActivity({
    userId: u2,
    activeDate: '2026-12-30',
    source: 'login',
    now: new Date('2026-12-30T01:00:00Z'),
  })
  await activityRepo.upsertDailyActivity({
    userId: u2,
    activeDate: '2026-12-31',
    source: 'api',
    now: new Date('2026-12-31T02:00:00Z'),
  })
  await activityRepo.upsertDailyActivity({
    userId: u3,
    activeDate: '2026-12-31',
    source: 'login',
    now: new Date('2026-12-30T16:35:00Z'),
  })

  // 验证上海自然日统计聚合
  const appleStats = await activityRepo.queryUserStatsData({
    startDate: '2026-12-29',
    endDate: '2026-12-31',
    provider: 'apple',
  })
  const day31Apple = appleStats.dailyActivity.find((row) => row.date === '2026-12-31')
  assert.ok(day31Apple)
  assert.ok(day31Apple.dau >= 2)
  assert.ok(day31Apple.returningUsers >= 2)
  assert.ok(day31Apple.d1RetainedFromPrevDay >= 1)

  // 验证分页用户列表（按 tag 精确过滤本次测试用户）
  const list = await activityRepo.listUsers({ page: 1, pageSize: 10, q: tag, provider: 'all' })
  assert.equal(list.total, 3)
  const byId = new Map(list.items.map((item) => [item.id, item]))
  assert.equal(byId.get(u1)?.registeredDate, '2026-12-29')
  assert.equal(byId.get(u1)?.lastActiveDate, '2026-12-31')
  assert.equal(byId.get(u1)?.activeDaysAfterRegister, 2)

  assert.equal(byId.get(u2)?.registeredDate, '2026-12-30')
  assert.equal(byId.get(u2)?.activeDaysAfterRegister, 1)

  assert.equal(byId.get(u3)?.registeredDate, '2026-12-31')
  assert.equal(byId.get(u3)?.account, `dev_u3_${tag}`)
  assert.equal(byId.get(u3)?.activeDaysAfterRegister, 0)
})

test('模型调用按上海零点左闭右开，跨日合并小时并筛选状态和类型', async (t) => {
  const userId = randomUUID()
  const jobId = randomUUID()
  await db.insert(users).values({ id: userId, displayName: '统计测试' })
  t.after(async () => {
    await db.delete(aiJobs).where(eq(aiJobs.id, jobId))
    await db.delete(users).where(eq(users.id, userId))
  })
  await db
    .insert(aiJobs)
    .values({ id: jobId, userId, jobType: 'recipe_generate', clientRequestId: randomUUID(), inputPayload: {} })
  const times = ['2098-12-30T15:59:59.999Z', '2098-12-30T16:00:00Z', '2098-12-31T15:59:59.999Z', '2098-12-31T16:00:00Z']
  await db.insert(promptInvocations).values(
    times.map((at, i) => ({
      userId,
      jobId,
      jobType: i === 2 ? 'meal_edit' : 'recipe_generate',
      attemptNumber: i + 1,
      provider: 'mock',
      model: i === 2 ? 'unpriced-model' : 'deepseek-flash',
      promptVersion: 'test',
      latencyMs: 1,
      inputTokens: 30,
      outputTokens: 10,
      reasoningTokens: 3,
      totalTokens: 40,
      cacheHitTokens: i === 1 ? 20 : null,
      cacheMissTokens: i === 1 ? 10 : null,
      createdAt: new Date(at),
      status: i === 2 ? ('failed' as const) : ('succeeded' as const),
    })),
  )
  const analytics = createModelAnalyticsService(
    createModelAnalyticsRepository(db),
    () => new Date('2098-12-30T16:00:00Z'),
  )
  const get = (input: Record<string, string>) => analytics(modelQuery.parse({ range: 'today', ...input }))
  const today = await get({})
  assert.equal(today.summary.totalCalls, 2)
  const { inputTokens, outputTokens, reasoningTokens, cacheHitTokens, cacheMissTokens, cacheHitRate } =
    today.tokens.summary
  assert.deepEqual(
    [inputTokens, outputTokens, reasoningTokens, cacheHitTokens, cacheMissTokens, cacheHitRate],
    [60, 20, 6, 20, 10, 0.6667],
  )
  assert.equal(today.tokens.summary.estimatedCostCny, 0.00005)
  assert.equal(today.tokens.summary.cacheSavedCny, 0.00002)
  assert.equal(today.tokens.hourly[23]?.estimatedCostCny, null)
  assert.equal(today.tokens.hourly[23]?.cacheHitRate, null)
  assert.equal(today.tokens.periods[5]?.cacheHitRate, null)
  assert.equal((await get({ status: 'failed' })).tokens.summary.cacheHitRate, null)
  assert.equal(today.hourly[0]?.succeeded, 1)
  assert.equal(today.hourly[23]?.failed, 1)
  assert.equal((await get({ range: 'yesterday' })).summary.totalCalls, 1)
  assert.equal((await get({ range: '7d' })).hourly[23]?.total, 2)
  assert.equal((await get({ status: 'failed' })).summary.totalCalls, 1)
  assert.equal((await get({ status: 'succeeded' })).summary.topJobType, 'recipe_generate')
  assert.equal((await get({ jobTypes: 'meal_edit' })).summary.totalCalls, 1)
  assert.equal((await get({ jobTypes: 'meal_edit,recipe_generate' })).summary.totalCalls, 2)
  assert.equal((await get({ jobTypes: 'meal_edit', status: 'succeeded' })).summary.totalCalls, 0)

  // 上海周三 09:00 与周六 09:00 分别采用高峰价和空闲价。
  for (const [date, expected] of [
    ['2098-12-31', 0.000381],
    ['2098-12-27', 0.00019],
  ] as const) {
    await db
      .update(promptInvocations)
      .set({ createdAt: new Date(`${date}T09:00:00+08:00`) })
      .where(eq(promptInvocations.jobId, jobId))
    const result = await get({ range: '7d' })
    assert.equal(result.tokens.hourly[9]?.estimatedCostCny, expected)
  }
})
