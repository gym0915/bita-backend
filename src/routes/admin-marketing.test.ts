/**
 * [INPUT]: 使用 Hono 应用、bita_test 数据库、Drizzle 迁移、管理员认证与运营后台营销管理路由/服务/仓储。
 * [OUTPUT]: 在真实 PostgreSQL 上验证营销管理 接口及 M01-M05、R01-R03、S01-S02 全部自动化用例。
 * [POS]: Story 11.4 运营后台营销活动券与月度重置规则的集成与单元测试套件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { eq, inArray, or, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Hono } from 'hono'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  adminSessions,
  adminUsers,
  aiJobs,
  aiUsageLedger,
  campaignIdentityClaims,
  marketingCampaigns,
  monthlyQuotaRules,
  quotaIdentityFingerprints,
  refreshSessions,
  userDailyActivity,
  userIdentities,
  users,
  userVouchers,
} from '../db/schema.js'
import { digestOpaqueToken } from '../lib/crypto.js'
import { computeQuotaIdentityHash } from '../lib/quota-fingerprint.js'
import { handleError } from '../middleware/error-handler.js'
import { createAccountDeletionRepository } from '../repositories/account-deletion-repository.js'
import { createAdminAuthRepository } from '../repositories/admin-auth-repository.js'
import { createAdminMarketingRepository } from '../repositories/admin-marketing-repository.js'
import { findEligibleRegistrationCampaigns } from '../repositories/marketing-repository.js'
import { resolveMonthlyRule } from '../repositories/voucher-repository.js'
import { ADMIN_SESSION_COOKIE_NAME } from '../schemas/admin.js'
import type {
  AdminCampaignVouchersResponseDto,
  AdminMarketingCampaignDto,
  AdminMonthlyRuleDto,
  AdminMonthlyRulesResponseDto,
} from '../schemas/admin-marketing.js'
import { runAccountDeletionBatch } from '../services/account-deletion-worker.js'
import { createAdminAuthService } from '../services/admin-auth-service.js'
import { createAdminMarketingService, resolveEffectiveMonthlyRule } from '../services/admin-marketing-service.js'
import { createAdminMarketingRoutes } from './admin-marketing-routes.js'

const BUNDLE_ID = 'com.guqinghua.bita'
const FINGERPRINT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef'

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']

function makeAppSettings() {
  return {
    devAuthEnabled: true,
    rateLimitEnabled: false,
    jwtSecret: `${randomUUID()}${randomUUID()}`,
    quotaFingerprintSecret: FINGERPRINT_SECRET,
    accessTokenTtl: 900,
    takeoverTokenTtl: 300,
    refreshTokenTtl: 2592000,
    userMaxActiveJobs: 5,
    recipeJobMaxAttempts: 2,
    userMaxActiveMealJobs: 3,
    apnsAllowedBundleIds: [BUNDLE_ID],
    appleAuthMode: 'mock' as const,
    appleAllowedAudiences: [BUNDLE_ID],
    appleJwksUrl: 'https://appleid.apple.com/auth/keys',
    adminCookieSecure: false,
  }
}

function makeMockAppleToken(sub: string, rawNonce: string, email?: string) {
  const nonceHash = createHash('sha256').update(rawNonce).digest('hex')
  return email ? `mock-apple:${sub}:${nonceHash}:${email}` : `mock-apple:${sub}:${nonceHash}`
}

async function createAdminAndCookie(
  displayName = '营销管理员',
  now = new Date(),
): Promise<{ adminId: string; cookie: string }> {
  const adminAuth = createAdminAuthService(createAdminAuthRepository(db), { now: () => now })
  const username = `mkt_${randomUUID().slice(0, 8)}`
  const password = 'StrongPassword!123'
  const created = await adminAuth.createAdminUser({ username, password, displayName })
  const login = await adminAuth.login({ username, password })
  return {
    adminId: created.id,
    cookie: `${ADMIN_SESSION_COOKIE_NAME}=${login.sessionToken}`,
  }
}

function createMarketingTestApp(getNow: () => Date) {
  const adminAuth = createAdminAuthService(createAdminAuthRepository(db), { now: getNow })
  const marketing = createAdminMarketingService(createAdminMarketingRepository(db), { now: getNow })
  const app = new Hono()
  app.onError(handleError)
  app.route('/api/admin/v1', createAdminMarketingRoutes(adminAuth, marketing))
  return app
}

async function cleanupTestData(ids: {
  campaignIds?: string[]
  userIds?: string[]
  adminIds?: string[]
  ruleIds?: string[]
  identityHashes?: string[]
}) {
  const campaignIds = ids.campaignIds ?? []
  const userIds = ids.userIds ?? []
  const adminIds = ids.adminIds ?? []
  const ruleIds = ids.ruleIds ?? []
  const identityHashes = ids.identityHashes ?? []

  if (userIds.length > 0) {
    await db.delete(aiUsageLedger).where(inArray(aiUsageLedger.userId, userIds))
    await db.delete(aiJobs).where(inArray(aiJobs.userId, userIds))
  }
  if (campaignIds.length > 0) {
    await db.delete(userVouchers).where(inArray(userVouchers.campaignId, campaignIds))
    await db.delete(campaignIdentityClaims).where(inArray(campaignIdentityClaims.campaignId, campaignIds))
  }
  if (userIds.length > 0) {
    await db.delete(userVouchers).where(inArray(userVouchers.userId, userIds))
  }
  if (campaignIds.length > 0) {
    await db.delete(marketingCampaigns).where(inArray(marketingCampaigns.id, campaignIds))
  }
  if (ruleIds.length > 0 && adminIds.length > 0) {
    await db
      .delete(monthlyQuotaRules)
      .where(or(inArray(monthlyQuotaRules.id, ruleIds), inArray(monthlyQuotaRules.createdBy, adminIds)))
  } else if (ruleIds.length > 0) {
    await db.delete(monthlyQuotaRules).where(inArray(monthlyQuotaRules.id, ruleIds))
  } else if (adminIds.length > 0) {
    await db.delete(monthlyQuotaRules).where(inArray(monthlyQuotaRules.createdBy, adminIds))
  }
  if (userIds.length > 0) {
    await db.delete(accountDeletionJobs).where(inArray(accountDeletionJobs.userId, userIds))
    await db.delete(userDailyActivity).where(inArray(userDailyActivity.userId, userIds))
    await db.delete(refreshSessions).where(inArray(refreshSessions.userId, userIds))
    await db.delete(userIdentities).where(inArray(userIdentities.userId, userIds))
    await db.delete(users).where(inArray(users.id, userIds))
  }
  if (identityHashes.length > 0) {
    await db.delete(quotaIdentityFingerprints).where(inArray(quotaIdentityFingerprints.identityHash, identityHashes))
  }
  if (adminIds.length > 0) {
    await db.delete(adminSessions).where(inArray(adminSessions.adminUserId, adminIds))
    await db.delete(adminUsers).where(inArray(adminUsers.id, adminIds))
  }
}

async function seedLedgerEntry(input: {
  userId: string
  voucherId: string | null
  status: 'reserved' | 'settled' | 'released'
  units: number
  periodKey: string
  dayKey: string
  tier: 'free' | 'pro'
}) {
  const [job] = await db
    .insert(aiJobs)
    .values({
      userId: input.userId,
      jobType: 'recipe_generate',
      status: input.status === 'settled' ? 'succeeded' : input.status === 'released' ? 'failed' : 'queued',
      clientRequestId: randomUUID(),
      inputPayload: { source: 'admin-marketing-test' },
    })
    .returning({ id: aiJobs.id })
  if (!job) throw new Error('测试任务创建失败')
  await db.insert(aiUsageLedger).values({
    userId: input.userId,
    jobId: job.id,
    voucherId: input.voucherId,
    jobType: 'recipe_generate',
    periodKey: input.periodKey,
    dayKey: input.dayKey,
    units: input.units,
    status: input.status,
    tier: input.tier,
  })
}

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

// =============================================================================
// M01：活动草稿创建、自动编码、筛选查询、发布、重复编码冲突与外键引用保护
// =============================================================================

test('M01 集成: 创建草稿自动编码、查询修改发布、直接发布、重复编码冲突与数据库删除保护', async (t) => {
  const campaignIds: string[] = []
  const userIds: string[] = []
  const adminIds: string[] = []
  t.after(() => cleanupTestData({ campaignIds, userIds, adminIds }))

  const app = createApp({ db, settings: makeAppSettings(), enqueueRecipeJob: async () => undefined })
  const { adminId, cookie } = await createAdminAndCookie('M01管理员')
  adminIds.push(adminId)
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' }
  const tag = randomUUID().slice(0, 6)

  // 1. 创建草稿，留空编码自动生成
  const createDraftRes = await app.request('/api/admin/v1/marketing/campaigns', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `新客草稿_${tag}`,
      code: '',
      description: '草稿说明',
      rewardPayload: { units: 15 },
      rewardValidityDays: 30,
    }),
  })
  assert.equal(createDraftRes.status, 201)
  const draft = ((await createDraftRes.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  campaignIds.push(draft.id)
  assert.match(draft.code, /^[a-z0-9][a-z0-9_-]{1,63}$/)
  assert.equal(draft.status, 'draft')
  assert.equal(draft.publishedAt, null)
  assert.equal(draft.rewardPayload.units, 15)
  assert.equal(draft.rewardValidityDays, 30)

  // 2. 按名称、生成的编码和状态查询
  const byNameRes = await app.request(
    `/api/admin/v1/marketing/campaigns?status=draft&q=${encodeURIComponent(`新客草稿_${tag}`)}`,
    { headers: { Cookie: cookie } },
  )
  assert.equal(byNameRes.status, 200)
  const byName = (await byNameRes.json()) as { items: AdminMarketingCampaignDto[] }
  assert.equal(byName.items.length, 1)
  assert.equal(byName.items[0]?.id, draft.id)

  const byCodeRes = await app.request(`/api/admin/v1/marketing/campaigns?q=${draft.code}`, {
    headers: { Cookie: cookie },
  })
  assert.equal(byCodeRes.status, 200)
  const byCode = (await byCodeRes.json()) as { items: AdminMarketingCampaignDto[] }
  assert.equal(byCode.items.length, 1)
  assert.equal(byCode.items[0]?.code, draft.code)

  // 3. 草稿修改名称、说明、奖品并发布
  const publishRes = await app.request(`/api/admin/v1/marketing/campaigns/${draft.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      name: `新客正式_${tag}`,
      description: '已发布说明',
      rewardPayload: { units: 20 },
      status: 'published',
    }),
  })
  assert.equal(publishRes.status, 200)
  const published = ((await publishRes.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  assert.equal(published.name, `新客正式_${tag}`)
  assert.equal(published.description, '已发布说明')
  assert.equal(published.rewardPayload.units, 20)
  assert.equal(published.status, 'published')
  assert.ok(published.publishedAt)

  // 4. 直接发布与重复编码冲突
  const customCode = `camp_direct_${tag}`
  const directRes = await app.request('/api/admin/v1/marketing/campaigns', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `直接发布_${tag}`,
      code: customCode,
      status: 'published',
      rewardPayload: { units: 10 },
      rewardValidityDays: null,
    }),
  })
  assert.equal(directRes.status, 201)
  const direct = ((await directRes.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  campaignIds.push(direct.id)
  assert.equal(direct.status, 'published')
  assert.ok(direct.publishedAt)

  const dupRes = await app.request('/api/admin/v1/marketing/campaigns', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `重复编码_${tag}`,
      code: customCode,
      rewardPayload: { units: 10 },
    }),
  })
  assert.equal(dupRes.status, 409)

  // 5. 未定义物理删除接口（返回 404），通过结束下架；已有券引用时数据库外键拒绝删除活动
  const deleteHttpRes = await app.request(`/api/admin/v1/marketing/campaigns/${draft.id}`, {
    method: 'DELETE',
    headers: { Cookie: cookie },
  })
  assert.equal(deleteHttpRes.status, 404)

  const [u] = await db
    .insert(users)
    .values({ displayName: `持券保护_${tag}` })
    .returning({ id: users.id })
  assert.ok(u)
  userIds.push(u.id)
  await db.insert(userVouchers).values({
    userId: u.id,
    sourceKind: 'campaign',
    campaignId: draft.id,
    status: 'active',
    totalUnits: 20,
    grantedAt: new Date(),
    activatedAt: new Date(),
  })

  await assert.rejects(db.delete(marketingCampaigns).where(eq(marketingCampaigns.id, draft.id)), (error: unknown) => {
    const code =
      (error as { code?: string; cause?: { code?: string } })?.cause?.code ?? (error as { code?: string })?.code
    return code === '23503'
  })

  const endRes = await app.request(`/api/admin/v1/marketing/campaigns/${draft.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'ended' }),
  })
  assert.equal(endRes.status, 200)
  assert.equal(((await endRes.json()) as { campaign: AdminMarketingCampaignDto }).campaign.status, 'ended')
})

// =============================================================================
// M02：发布、暂停、恢复、改有效天数与结束后注册发券及旧券冻结不变
// =============================================================================

test('M02 集成: 发布、暂停、恢复、修改 30 天为 7 天与结束状态机及新客发券快照冻结', async (t) => {
  const campaignIds: string[] = []
  const userIds: string[] = []
  const adminIds: string[] = []
  const identityHashes: string[] = []
  t.after(() => cleanupTestData({ campaignIds, userIds, adminIds, identityHashes }))

  const app = createApp({ db, settings: makeAppSettings(), enqueueRecipeJob: async () => undefined })
  const { adminId, cookie } = await createAdminAndCookie('M02管理员')
  adminIds.push(adminId)
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' }
  const tag = randomUUID().slice(0, 6)

  async function registerAppleUser(label: string) {
    const sub = `apple-m02-${tag}-${label}-${randomUUID()}`
    identityHashes.push(computeQuotaIdentityHash('apple', sub, FINGERPRINT_SECRET))
    const rawNonce = randomBytes(16).toString('hex')
    const res = await app.request('/api/v1/auth/apple', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identityToken: makeMockAppleToken(sub, rawNonce),
        rawNonce,
        installationId: randomUUID(),
        displayName: `M02_${label}`,
      }),
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { user: { userId: string }; accessToken: string }
    userIds.push(body.user.userId)
    return body
  }

  // 1. 发布 30 天新客券
  const createRes = await app.request('/api/admin/v1/marketing/campaigns', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `M02新客_${tag}`,
      code: `m02_${tag}`,
      status: 'published',
      rewardPayload: { units: 15 },
      rewardValidityDays: 30,
    }),
  })
  assert.equal(createRes.status, 201)
  const campaign = ((await createRes.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  campaignIds.push(campaign.id)
  const initialPublishedAt = campaign.publishedAt
  assert.ok(initialPublishedAt)

  const u1 = await registerAppleUser('u1')
  const [v1Before] = await db
    .select()
    .from(userVouchers)
    .where(sql`${userVouchers.userId} = ${u1.user.userId} AND ${userVouchers.campaignId} = ${campaign.id}`)
  assert.ok(v1Before, '发布期间新客应领到活动券')
  assert.equal(v1Before.totalUnits, 15)
  assert.equal(v1Before.validityDays, 30)
  assert.ok(v1Before.activatedAt && v1Before.expiresAt)
  assert.equal(v1Before.expiresAt.getTime() - v1Before.activatedAt.getTime(), 30 * 86_400_000)

  // 2. 暂停期间不发券
  const pauseRes = await app.request(`/api/admin/v1/marketing/campaigns/${campaign.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'paused' }),
  })
  assert.equal(pauseRes.status, 200)
  const u2 = await registerAppleUser('u2')
  const v2List = await db
    .select()
    .from(userVouchers)
    .where(sql`${userVouchers.userId} = ${u2.user.userId} AND ${userVouchers.campaignId} = ${campaign.id}`)
  assert.equal(v2List.length, 0)

  // 3. 恢复发布后保留原 publishedAt，新客可继续领券；锁定字段禁止修改
  const resumeRes = await app.request(`/api/admin/v1/marketing/campaigns/${campaign.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'published' }),
  })
  assert.equal(resumeRes.status, 200)
  const resumed = ((await resumeRes.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  assert.equal(resumed.publishedAt, initialPublishedAt)

  const lockedEditRes = await app.request(`/api/admin/v1/marketing/campaigns/${campaign.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ code: `m02_locked_${tag}`, triggerEvent: 'manual_claim' }),
  })
  assert.equal(lockedEditRes.status, 409)

  const u3 = await registerAppleUser('u3')
  const v3List = await db
    .select()
    .from(userVouchers)
    .where(sql`${userVouchers.userId} = ${u3.user.userId} AND ${userVouchers.campaignId} = ${campaign.id}`)
  assert.equal(v3List.length, 1)

  // 4. 修改有效天数为 7 天：新券 7 天，旧券快照不变且仍可用
  const editDaysRes = await app.request(`/api/admin/v1/marketing/campaigns/${campaign.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ rewardValidityDays: 7 }),
  })
  assert.equal(editDaysRes.status, 200)

  const u4 = await registerAppleUser('u4')
  const [v4] = await db
    .select()
    .from(userVouchers)
    .where(sql`${userVouchers.userId} = ${u4.user.userId} AND ${userVouchers.campaignId} = ${campaign.id}`)
  assert.ok(v4)
  assert.equal(v4.validityDays, 7)
  assert.ok(v4.activatedAt && v4.expiresAt)
  assert.equal(v4.expiresAt.getTime() - v4.activatedAt.getTime(), 7 * 86_400_000)

  const [v1After] = await db.select().from(userVouchers).where(eq(userVouchers.id, v1Before.id))
  assert.equal(v1After?.totalUnits, v1Before.totalUnits)
  assert.equal(v1After?.activatedAt?.toISOString(), v1Before.activatedAt.toISOString())
  assert.equal(v1After?.expiresAt?.toISOString(), v1Before.expiresAt.toISOString())

  const u1UsageRes = await app.request('/api/v1/usage', {
    headers: { Authorization: `Bearer ${u1.accessToken}` },
  })
  assert.equal(u1UsageRes.status, 200)
  const u1Usage = (await u1UsageRes.json()) as { bonusLimit: number; remaining: number }
  assert.ok(u1Usage.bonusLimit >= 15)
  assert.ok(u1Usage.remaining >= 15)

  // 5. 结束后不可编辑、不可重新发布、不再发券
  const endRes = await app.request(`/api/admin/v1/marketing/campaigns/${campaign.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'ended' }),
  })
  assert.equal(endRes.status, 200)

  const reopenRes = await app.request(`/api/admin/v1/marketing/campaigns/${campaign.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'published' }),
  })
  assert.equal(reopenRes.status, 409)

  const u5 = await registerAppleUser('u5')
  const v5List = await db
    .select()
    .from(userVouchers)
    .where(sql`${userVouchers.userId} = ${u5.user.userId} AND ${userVouchers.campaignId} = ${campaign.id}`)
  assert.equal(v5List.length, 0)
})

// =============================================================================
// M03 单侧时间边界
// =============================================================================
test('M03 注册发券查询按左闭右开区间处理单侧时间限制', async (t) => {
  const now = new Date('2027-01-01T00:00:00Z')
  const rows = await db
    .insert(marketingCampaigns)
    .values(
      [{ campaignStartsAt: now }, { campaignEndsAt: now }].map((window) => ({
        ...window,
        name: '单侧边界',
        code: randomUUID(),
        status: 'published',
        rewardPayload: { units: 1 },
      })),
    )
    .returning()
  t.after(() => cleanupTestData({ campaignIds: rows.map((row) => row.id) }))
  for (const offset of [-1, 0, 1]) {
    const matches = await findEligibleRegistrationCampaigns(db, new Date(+now + offset))
    assert.equal(
      matches.some((row) => row.id === rows[0].id),
      offset >= 0,
    )
    assert.equal(
      matches.some((row) => row.id === rows[1].id),
      offset < 0,
    )
  }
})

// =============================================================================
// M04：7 个营销管理接口鉴权隔离（匿名、过期会话、C 端令牌与合法管理员）
// =============================================================================

test('M04 集成: 未登录、过期会话与普通 C 端令牌访问全部 接口均返回 401，合法管理员可访问', async (t) => {
  const userIds: string[] = []
  const adminIds: string[] = []
  const identityHashes: string[] = []
  t.after(() => cleanupTestData({ userIds, adminIds, identityHashes }))

  const app = createApp({ db, settings: makeAppSettings(), enqueueRecipeJob: async () => undefined })
  const { adminId, cookie: validCookie } = await createAdminAndCookie('M04管理员')
  adminIds.push(adminId)

  // 构造过期管理员会话 Cookie
  const expiredRawToken = `expired_${randomUUID()}`
  await db.insert(adminSessions).values({
    adminUserId: adminId,
    tokenHash: digestOpaqueToken(expiredRawToken),
    expiresAt: new Date(Date.now() - 60_000),
  })
  const expiredCookie = `${ADMIN_SESSION_COOKIE_NAME}=${expiredRawToken}`

  // 构造普通 C 端用户 Bearer Token
  const sub = `apple-m04-${randomUUID()}`
  identityHashes.push(computeQuotaIdentityHash('apple', sub, FINGERPRINT_SECRET))
  const rawNonce = randomBytes(16).toString('hex')
  const userLoginRes = await app.request('/api/v1/auth/apple', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      identityToken: makeMockAppleToken(sub, rawNonce),
      rawNonce,
      installationId: randomUUID(),
      displayName: '普通C端用户',
    }),
  })
  assert.equal(userLoginRes.status, 200)
  const userLogin = (await userLoginRes.json()) as { user: { userId: string }; accessToken: string }
  userIds.push(userLogin.user.userId)

  const fakeId = randomUUID()
  const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
    { method: 'GET', path: '/api/admin/v1/marketing/campaigns' },
    {
      method: 'POST',
      path: '/api/admin/v1/marketing/campaigns',
      body: { name: '未授权', rewardPayload: { units: 5 } },
    },
    { method: 'PATCH', path: `/api/admin/v1/marketing/campaigns/${fakeId}`, body: { name: '改名' } },
    { method: 'GET', path: `/api/admin/v1/marketing/campaigns/${fakeId}/vouchers` },
    { method: 'GET', path: '/api/admin/v1/marketing/monthly-rules' },
    { method: 'PUT', path: '/api/admin/v1/marketing/monthly-rules/free/schedule', body: { monthlyUnits: 25 } },
    { method: 'DELETE', path: '/api/admin/v1/marketing/monthly-rules/free/schedule' },
  ]

  const unauthorizedHeaderSets: Array<Record<string, string>> = [
    {},
    { Cookie: expiredCookie },
    { Authorization: `Bearer ${userLogin.accessToken}` },
  ]

  for (const authHeaders of unauthorizedHeaderSets) {
    for (const ep of endpoints) {
      const res = await app.request(ep.path, {
        method: ep.method,
        headers: {
          ...authHeaders,
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      })
      assert.equal(res.status, 401, `${ep.method} ${ep.path} 应拒绝未授权请求`)
    }
  }

  // 合法管理员可正常访问
  assert.equal(
    (await app.request('/api/admin/v1/marketing/campaigns', { headers: { Cookie: validCookie } })).status,
    200,
  )
  assert.equal(
    (await app.request('/api/admin/v1/marketing/monthly-rules', { headers: { Cookie: validCookie } })).status,
    200,
  )
})

// =============================================================================
// M05：全量参数边界与非法入参校验（400 不修改原记录）
// =============================================================================

test('M05 集成: 边界合法值通过，全部非法名称/编码/说明/时间/奖品/天数/额度/档位/月份/备注返回 400', async (t) => {
  const campaignIds: string[] = []
  const adminIds: string[] = []
  t.after(() => cleanupTestData({ campaignIds, adminIds }))

  const fixedNow = new Date('2027-01-15T12:00:00+08:00')
  const app = createMarketingTestApp(() => fixedNow)
  const { adminId, cookie } = await createAdminAndCookie('M05管理员', fixedNow)
  adminIds.push(adminId)
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' }

  // 基准活动
  const baseRes = await app.request('/api/admin/v1/marketing/campaigns', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'M05基准活动',
      description: '基准说明',
      rewardPayload: { units: 15 },
      rewardValidityDays: 30,
    }),
  })
  assert.equal(baseRes.status, 201)
  const baseCampaign = ((await baseRes.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  campaignIds.push(baseCampaign.id)

  const invalidCampaignPayloads: unknown[] = [
    { name: '', rewardPayload: { units: 10 } },
    { name: '   ', rewardPayload: { units: 10 } },
    { name: '名'.repeat(101), rewardPayload: { units: 10 } },
    { name: '合法', code: 'UPPER_BAD', rewardPayload: { units: 10 } },
    { name: '合法', code: 'a', rewardPayload: { units: 10 } },
    { name: '合法', code: 'bad code!', rewardPayload: { units: 10 } },
    { name: '合法', code: '_bad', rewardPayload: { units: 10 } },
    { name: '合法', description: '说'.repeat(501), rewardPayload: { units: 10 } },
    {
      name: '倒置时间',
      campaignStartsAt: '2027-03-10T00:00:00+08:00',
      campaignEndsAt: '2027-03-01T00:00:00+08:00',
      rewardPayload: { units: 10 },
    },
    { name: '零次数', rewardPayload: { units: 0 } },
    { name: '超上限次数', rewardPayload: { units: 100001 } },
    { name: '小数次数', rewardPayload: { units: 1.5 } },
    { name: '负天数', rewardPayload: { units: 10 }, rewardValidityDays: -1 },
    { name: '零天数', rewardPayload: { units: 10 }, rewardValidityDays: 0 },
    { name: '小数天数', rewardPayload: { units: 10 }, rewardValidityDays: 1.5 },
    { name: '超上限天数', rewardPayload: { units: 10 }, rewardValidityDays: 3651 },
  ]

  for (const payload of invalidCampaignPayloads) {
    const res = await app.request('/api/admin/v1/marketing/campaigns', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 400, `应拒绝非法活动载荷: ${JSON.stringify(payload)}`)
  }

  // PATCH 倒置时间返回 400 且原活动不变
  const badPatch = await app.request(`/api/admin/v1/marketing/campaigns/${baseCampaign.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      campaignStartsAt: '2027-04-10T00:00:00+08:00',
      campaignEndsAt: '2027-04-01T00:00:00+08:00',
    }),
  })
  assert.equal(badPatch.status, 400)
  const [reloadedCampaign] = await db
    .select()
    .from(marketingCampaigns)
    .where(eq(marketingCampaigns.id, baseCampaign.id))
  assert.equal(reloadedCampaign?.name, 'M05基准活动')
  assert.equal(reloadedCampaign?.rewardValidityDays, 30)

  // 月度规则：200 字备注边界通过，201 字及非法月额度/档位/periodKey 均返回 400
  const note200 = '备'.repeat(200)
  const okRuleRes = await app.request('/api/admin/v1/marketing/monthly-rules/free/schedule', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ monthlyUnits: 25, note: note200 }),
  })
  assert.equal(okRuleRes.status, 200)
  const okRule = ((await okRuleRes.json()) as { rule: AdminMonthlyRuleDto }).rule
  assert.equal(okRule.note, note200)

  const invalidRuleRequests: Array<{ tier: string; body: unknown }> = [
    { tier: 'free', body: { monthlyUnits: -1 } },
    { tier: 'free', body: { monthlyUnits: 1.5 } },
    { tier: 'free', body: { monthlyUnits: 100001 } },
    { tier: 'free', body: { monthlyUnits: 30, note: '备'.repeat(201) } },
    { tier: 'vip', body: { monthlyUnits: 30 } },
  ]
  for (const item of invalidRuleRequests) {
    const res = await app.request(`/api/admin/v1/marketing/monthly-rules/${item.tier}/schedule`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(item.body),
    })
    assert.equal(res.status, 400, `应拒绝非法月度规则: ${JSON.stringify(item)}`)
  }

  for (const badPeriod of ['2027-00', '2027-13', '2027-2']) {
    const res = await app.request(`/api/admin/v1/marketing/monthly-rules?periodKey=${badPeriod}`, {
      headers: { Cookie: cookie },
    })
    assert.equal(res.status, 400, `应拒绝非法 periodKey: ${badPeriod}`)
  }

  // 原排期未被非法请求篡改
  const rulesRes = await app.request('/api/admin/v1/marketing/monthly-rules', { headers: { Cookie: cookie } })
  assert.equal(rulesRes.status, 200)
  const rulesBody = (await rulesRes.json()) as AdminMonthlyRulesResponseDto
  assert.equal(rulesBody.tiers.free.scheduledRule?.id, okRule.id)
  assert.equal(rulesBody.tiers.free.scheduledRule?.monthlyUnits, 25)
})

// =============================================================================
// R01：月度规则按档位与生效月解析（Pro 种子统一 300）
// =============================================================================

test('R01 单测+集成: 种子 20/300 与历史/未来/覆盖/撤销版本混合解析，空档沿用上次有效值', async () => {
  const sampleRules = [
    { id: 'f0', tier: 'free', effectivePeriodKey: '2026-01', monthlyUnits: 20, status: 'active' },
    { id: 'p0', tier: 'pro', effectivePeriodKey: '2026-01', monthlyUnits: 300, status: 'active' },
    { id: 'f1_old', tier: 'free', effectivePeriodKey: '2027-02', monthlyUnits: 22, status: 'superseded' },
    { id: 'f1_cancel', tier: 'free', effectivePeriodKey: '2027-02', monthlyUnits: 24, status: 'cancelled' },
    { id: 'f1', tier: 'free', effectivePeriodKey: '2027-02', monthlyUnits: 25, status: 'scheduled' },
    { id: 'f2', tier: 'free', effectivePeriodKey: '2027-06', monthlyUnits: 30, status: 'scheduled' },
    { id: 'p1', tier: 'pro', effectivePeriodKey: '2027-03', monthlyUnits: 350, status: 'scheduled' },
  ]

  assert.equal(resolveEffectiveMonthlyRule(sampleRules, 'free', '2027-01')?.monthlyUnits, 20)
  assert.equal(resolveEffectiveMonthlyRule(sampleRules, 'free', '2027-02')?.monthlyUnits, 25)
  // 空档月份 2027-04 沿用 2027-02 的 25，不命中 2027-06 未来版本
  assert.equal(resolveEffectiveMonthlyRule(sampleRules, 'free', '2027-04')?.monthlyUnits, 25)
  assert.equal(resolveEffectiveMonthlyRule(sampleRules, 'free', '2027-06')?.monthlyUnits, 30)

  assert.equal(resolveEffectiveMonthlyRule(sampleRules, 'pro', '2027-02')?.monthlyUnits, 300)
  assert.equal(resolveEffectiveMonthlyRule(sampleRules, 'pro', '2027-03')?.monthlyUnits, 350)
  assert.equal(resolveEffectiveMonthlyRule(sampleRules, 'pro', '2027-05')?.monthlyUnits, 350)

  // 真实库种子校验：free=20, pro=300
  const seedFree = await resolveMonthlyRule(db, 'free', '2026-01')
  const seedPro = await resolveMonthlyRule(db, 'pro', '2026-01')
  assert.equal(seedFree.monthlyUnits, 20)
  assert.equal(seedPro.monthlyUnits, 300)
})

// =============================================================================
// R02：顺序覆盖/撤销/重排、Pro 独立与禁止非下月排期
// =============================================================================

test('R02 集成: 免费依次排 25/26/27 撤销后再排 28、拒绝 Pro 排 320，拒绝本月与下下月排期', async (t) => {
  const adminIds: string[] = []
  t.after(() => cleanupTestData({ adminIds }))

  let currentNow = new Date('2027-01-15T10:00:00+08:00')
  const app = createMarketingTestApp(() => currentNow)
  const { adminId, cookie } = await createAdminAndCookie('排期运营A', currentNow)
  adminIds.push(adminId)
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' }

  const putSchedule = (tier: 'free' | 'pro', body: Record<string, unknown>) =>
    app.request(`/api/admin/v1/marketing/monthly-rules/${tier}/schedule`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    })

  // 依次排 25、26、27
  currentNow = new Date('2027-01-15T10:01:00+08:00')
  assert.equal((await putSchedule('free', { monthlyUnits: 25, note: '调25' })).status, 200)
  currentNow = new Date('2027-01-15T10:02:00+08:00')
  assert.equal((await putSchedule('free', { monthlyUnits: 26, note: '调26' })).status, 200)
  currentNow = new Date('2027-01-15T10:03:00+08:00')
  assert.equal((await putSchedule('free', { monthlyUnits: 27, note: '调27' })).status, 200)

  // 撤销 27
  currentNow = new Date('2027-01-15T10:04:00+08:00')
  const delRes = await app.request('/api/admin/v1/marketing/monthly-rules/free/schedule', {
    method: 'DELETE',
    headers: { Cookie: cookie },
  })
  assert.equal(delRes.status, 200)

  // 再排 28，同时拒绝 Pro 排 320
  currentNow = new Date('2027-01-15T10:05:00+08:00')
  assert.equal((await putSchedule('free', { monthlyUnits: 28, note: '最终28' })).status, 200)
  currentNow = new Date('2027-01-15T10:06:00+08:00')
  assert.equal((await putSchedule('pro', { monthlyUnits: 320, note: 'Pro320' })).status, 400)

  // 尝试指定本月或下下月生效 -> 400
  assert.equal((await putSchedule('free', { monthlyUnits: 99, effectivePeriodKey: '2027-01' })).status, 400)
  assert.equal((await putSchedule('free', { monthlyUnits: 99, effectivePeriodKey: '2027-03' })).status, 400)

  const listRes = await app.request('/api/admin/v1/marketing/monthly-rules', { headers: { Cookie: cookie } })
  assert.equal(listRes.status, 200)
  const data = (await listRes.json()) as AdminMonthlyRulesResponseDto

  assert.equal(data.currentPeriodKey, '2027-01')
  assert.equal(data.nextPeriodKey, '2027-02')
  assert.equal(data.tiers.free.currentRule?.monthlyUnits, 20)
  assert.equal(data.tiers.free.currentRule?.operatorName, '系统初始化')
  assert.equal(data.tiers.free.scheduledRule?.monthlyUnits, 28)

  assert.equal('pro' in data.tiers, false)
  assert.ok(data.history.every((row) => row.tier === 'free'))
  const freeChanges = data.history
    .filter((item) => item.tier === 'free' && item.createdBy === adminId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  assert.deepEqual(
    freeChanges.map((item) => [item.monthlyUnits, item.status, item.displayStatus, item.note, item.operatorName]),
    [
      [25, 'superseded', 'superseded', '调25', '排期运营A'],
      [26, 'superseded', 'superseded', '调26', '排期运营A'],
      [27, 'cancelled', 'cancelled', '调27', '排期运营A'],
      [28, 'scheduled', 'scheduled', '最终28', '排期运营A'],
    ],
  )
})

// =============================================================================
// R03：并发覆盖咨询锁串行化 + 跨月后历史展示态与防误撤
// =============================================================================

test('R03 集成: 两管理员并发覆盖下月规则零冲突不丢版本，跨月后不可撤销已生效记录且展示态正确', async (t) => {
  const adminIds: string[] = []
  t.after(() => cleanupTestData({ adminIds }))

  let currentNow = new Date('2027-01-20T12:00:00+08:00')
  const app = createMarketingTestApp(() => currentNow)
  const admin1 = await createAdminAndCookie('并发运营1', currentNow)
  const admin2 = await createAdminAndCookie('并发运营2', currentNow)
  adminIds.push(admin1.adminId, admin2.adminId)

  const [res1, res2] = await Promise.all([
    app.request('/api/admin/v1/marketing/monthly-rules/free/schedule', {
      method: 'PUT',
      headers: { Cookie: admin1.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthlyUnits: 25, note: '管理员1' }),
    }),
    app.request('/api/admin/v1/marketing/monthly-rules/free/schedule', {
      method: 'PUT',
      headers: { Cookie: admin2.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthlyUnits: 29, note: '管理员2' }),
    }),
  ])

  assert.equal(res1.status, 200)
  assert.equal(res2.status, 200)

  const febRules = await db
    .select()
    .from(monthlyQuotaRules)
    .where(sql`${monthlyQuotaRules.tier} = 'free' AND ${monthlyQuotaRules.effectivePeriodKey} = '2027-02'`)
  assert.equal(febRules.length, 2)
  const scheduledRows = febRules.filter((row) => row.status === 'scheduled')
  const supersededRows = febRules.filter((row) => row.status === 'superseded')
  assert.equal(scheduledRows.length, 1)
  assert.equal(supersededRows.length, 1)
  const winningRule = scheduledRows[0]
  assert.ok(winningRule)

  // 跨月至 2027-02-01 00:00:00+08:00（同时续期管理员会话有效期内）
  currentNow = new Date('2027-02-01T00:00:00+08:00')
  const admin3 = await createAdminAndCookie('跨月运营', currentNow)
  adminIds.push(admin3.adminId)

  // 跨月后 DELETE 仅作用于 2027-03，不可撤销已生效的 2027-02
  const cancelAfterMonthRes = await app.request('/api/admin/v1/marketing/monthly-rules/free/schedule', {
    method: 'DELETE',
    headers: { Cookie: admin3.cookie },
  })
  assert.equal(cancelAfterMonthRes.status, 404)

  const afterMonthRes = await app.request('/api/admin/v1/marketing/monthly-rules', {
    headers: { Cookie: admin3.cookie },
  })
  assert.equal(afterMonthRes.status, 200)
  const afterMonth = (await afterMonthRes.json()) as AdminMonthlyRulesResponseDto
  assert.equal(afterMonth.currentPeriodKey, '2027-02')
  assert.equal(afterMonth.nextPeriodKey, '2027-03')
  assert.equal(afterMonth.tiers.free.currentRule?.id, winningRule.id)
  assert.equal(afterMonth.tiers.free.currentRule?.displayStatus, 'active')
  assert.equal(afterMonth.tiers.free.scheduledRule, null)

  const seedHistory = afterMonth.history.find((item) => item.tier === 'free' && item.effectivePeriodKey === '2026-01')
  assert.equal(seedHistory?.displayStatus, 'historical')
})

// =============================================================================
// S01 & S02：活动聚合防翻倍、注销匿名归档、明细筛选分页、实时过期与按月分档统计
// =============================================================================

test('S01 & S02 集成: 活动实时汇总与注销匿名归档、短 ID/昵称/过期状态筛选分页及按月分档统计隔离', async (t) => {
  const campaignIds: string[] = []
  const userIds: string[] = []
  const adminIds: string[] = []
  t.after(() => cleanupTestData({ campaignIds, userIds, adminIds }))

  let currentNow = new Date('2097-01-15T12:00:00+08:00')
  const app = createMarketingTestApp(() => currentNow)
  const { adminId, cookie } = await createAdminAndCookie('统计运营', currentNow)
  adminIds.push(adminId)
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' }
  const tag = randomUUID().slice(0, 6)

  // 创建目标活动 C1 与干扰活动 C2
  const c1Res = await app.request('/api/admin/v1/marketing/campaigns', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `S01目标活动_${tag}`,
      code: `s01_target_${tag}`,
      status: 'published',
      rewardPayload: { units: 5 },
      rewardValidityDays: 10,
    }),
  })
  assert.equal(c1Res.status, 201)
  const c1 = ((await c1Res.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  campaignIds.push(c1.id)

  const c2Res = await app.request('/api/admin/v1/marketing/campaigns', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: `S01干扰活动_${tag}`,
      code: `s01_noise_${tag}`,
      status: 'published',
      rewardPayload: { units: 9 },
      rewardValidityDays: 10,
    }),
  })
  assert.equal(c2Res.status, 201)
  const c2 = ((await c2Res.json()) as { campaign: AdminMarketingCampaignDto }).campaign
  campaignIds.push(c2.id)

  // 创建甲、乙两名用户
  const [userA, userB] = await db
    .insert(users)
    .values([{ displayName: `测试甲_${tag}` }, { displayName: `测试乙_${tag}` }])
    .returning()
  assert.ok(userA && userB)
  userIds.push(userA.id, userB.id)

  const expiresA = new Date('2097-01-25T12:00:00+08:00')
  const [voucherA, voucherB, voucherNoise] = await db
    .insert(userVouchers)
    .values([
      {
        userId: userA.id,
        sourceKind: 'campaign',
        campaignId: c1.id,
        status: 'active',
        totalUnits: 5,
        usedUnits: 2,
        reservedUnits: 1,
        validityDays: 10,
        grantedAt: new Date('2097-01-10T10:00:00+08:00'),
        activatedAt: new Date('2097-01-10T10:00:00+08:00'),
        expiresAt: expiresA,
      },
      {
        userId: userB.id,
        sourceKind: 'campaign',
        campaignId: c1.id,
        status: 'exhausted',
        totalUnits: 5,
        usedUnits: 5,
        reservedUnits: 0,
        validityDays: 10,
        grantedAt: new Date('2097-01-11T10:00:00+08:00'),
        activatedAt: new Date('2097-01-11T10:00:00+08:00'),
        expiresAt: new Date('2097-01-26T12:00:00+08:00'),
      },
      {
        userId: userA.id,
        sourceKind: 'campaign',
        campaignId: c2.id,
        status: 'active',
        totalUnits: 9,
        usedUnits: 1,
        reservedUnits: 0,
        validityDays: 10,
        grantedAt: new Date('2097-01-10T10:00:00+08:00'),
        activatedAt: new Date('2097-01-10T10:00:00+08:00'),
        expiresAt: expiresA,
      },
    ])
    .returning()
  assert.ok(voucherA && voucherB && voucherNoise)

  // 甲：成功 2、失败 1、预占 1；乙：成功 5；混入 C2、月包、voucherId=null 与 units=0
  for (let i = 0; i < 2; i += 1) {
    await seedLedgerEntry({
      userId: userA.id,
      voucherId: voucherA.id,
      status: 'settled',
      units: 1,
      periodKey: '2097-01',
      dayKey: '2097-01-15',
      tier: 'free',
    })
  }
  await seedLedgerEntry({
    userId: userA.id,
    voucherId: voucherA.id,
    status: 'released',
    units: 1,
    periodKey: '2097-01',
    dayKey: '2097-01-15',
    tier: 'free',
  })
  await seedLedgerEntry({
    userId: userA.id,
    voucherId: voucherA.id,
    status: 'reserved',
    units: 1,
    periodKey: '2097-01',
    dayKey: '2097-01-15',
    tier: 'free',
  })
  for (let i = 0; i < 5; i += 1) {
    await seedLedgerEntry({
      userId: userB.id,
      voucherId: voucherB.id,
      status: 'settled',
      units: 1,
      periodKey: '2097-01',
      dayKey: '2097-01-15',
      tier: 'free',
    })
  }
  // 干扰账本：其他活动、voucherId 为空、units=0
  await seedLedgerEntry({
    userId: userA.id,
    voucherId: voucherNoise.id,
    status: 'settled',
    units: 1,
    periodKey: '2097-01',
    dayKey: '2097-01-15',
    tier: 'free',
  })
  await seedLedgerEntry({
    userId: userA.id,
    voucherId: null,
    status: 'settled',
    units: 1,
    periodKey: '2097-01',
    dayKey: '2097-01-15',
    tier: 'free',
  })
  await seedLedgerEntry({
    userId: userA.id,
    voucherId: null,
    status: 'settled',
    units: 0,
    periodKey: '2097-01',
    dayKey: '2097-01-15',
    tier: 'free',
  })

  // S01 清理前校验：列表与详情 4 卡均准确且联表不翻倍
  const listBeforeRes = await app.request(`/api/admin/v1/marketing/campaigns?q=${c1.code}`, {
    headers: { Cookie: cookie },
  })
  assert.equal(listBeforeRes.status, 200)
  const listBefore = (await listBeforeRes.json()) as { items: AdminMarketingCampaignDto[] }
  assert.equal(listBefore.items.length, 1)
  assert.equal(listBefore.items[0]?.grantedUsers, 2)
  assert.equal(listBefore.items[0]?.activatedUsers, 2)
  assert.equal(listBefore.items[0]?.totalGrantedUnits, 10)
  assert.equal(listBefore.items[0]?.totalUsedUnits, 7)
  assert.equal(listBefore.items[0]?.totalReleasedUnits, 1)
  assert.equal(listBefore.items[0]?.exhaustedUsers, 1)
  assert.equal(listBefore.items[0]?.expiredUsers, 0)

  const detailBeforeRes = await app.request(`/api/admin/v1/marketing/campaigns/${c1.id}/vouchers`, {
    headers: { Cookie: cookie },
  })
  assert.equal(detailBeforeRes.status, 200)
  const detailBefore = (await detailBeforeRes.json()) as AdminCampaignVouchersResponseDto
  assert.deepEqual(detailBefore.summary, {
    grantedUsers: 2,
    activatedUsers: 2,
    activationRate: 1,
    totalGrantedUnits: 10,
    totalSettledUnits: 7,
    totalReleasedUnits: 1,
    redemptionRate: 0.7,
    exhaustedUsers: 1,
    expiredUsers: 0,
    deletedUsersCount: 0,
  })
  assert.equal(detailBefore.pagination.total, 2)
  const itemA = detailBefore.items.find((item) => item.userId === userA.id)
  const itemB = detailBefore.items.find((item) => item.userId === userB.id)
  assert.equal(itemA?.succeededCount, 2)
  assert.equal(itemA?.failedCount, 1)
  assert.equal(itemA?.status, 'active')
  assert.equal(itemB?.succeededCount, 5)
  assert.equal(itemB?.failedCount, 0)
  assert.equal(itemB?.status, 'exhausted')

  // S02 分页（pageSize=1）与按短 ID/昵称/无匹配查询
  const p1Res = await app.request(`/api/admin/v1/marketing/campaigns/${c1.id}/vouchers?page=1&pageSize=1`, {
    headers: { Cookie: cookie },
  })
  const p2Res = await app.request(`/api/admin/v1/marketing/campaigns/${c1.id}/vouchers?page=2&pageSize=1`, {
    headers: { Cookie: cookie },
  })
  const p1 = (await p1Res.json()) as AdminCampaignVouchersResponseDto
  const p2 = (await p2Res.json()) as AdminCampaignVouchersResponseDto
  assert.equal(p1.pagination.total, 2)
  assert.equal(p2.pagination.total, 2)
  assert.equal(p1.items.length, 1)
  assert.equal(p2.items.length, 1)
  assert.notEqual(p1.items[0]?.id, p2.items[0]?.id)

  const byShortIdRes = await app.request(`/api/admin/v1/marketing/campaigns/${c1.id}/vouchers?q=${userA.shortId}`, {
    headers: { Cookie: cookie },
  })
  const byShortId = (await byShortIdRes.json()) as AdminCampaignVouchersResponseDto
  assert.equal(byShortId.pagination.total, 1)
  assert.equal(byShortId.items[0]?.userShortId, userA.shortId)

  const byNickRes = await app.request(
    `/api/admin/v1/marketing/campaigns/${c1.id}/vouchers?q=${encodeURIComponent(`测试甲_${tag}`)}`,
    { headers: { Cookie: cookie } },
  )
  assert.equal(((await byNickRes.json()) as AdminCampaignVouchersResponseDto).items[0]?.userId, userA.id)

  const noMatchRes = await app.request(`/api/admin/v1/marketing/campaigns/${c1.id}/vouchers?q=00000000`, {
    headers: { Cookie: cookie },
  })
  const noMatch = (await noMatchRes.json()) as AdminCampaignVouchersResponseDto
  assert.equal(noMatch.items.length, 0)
  assert.equal(noMatch.pagination.total, 0)

  const deletion = createAccountDeletionRepository(db, { now: () => currentNow })
  await deletion.createDeletionJob({
    userId: userB.id,
    provider: 'apple',
    appleRevokeStatus: 'skipped_mock',
    statusTokenHash: randomUUID(),
    statusTokenTtlSeconds: 600,
  })
  await runAccountDeletionBatch(db, undefined, { now: currentNow })
  assert.equal((await db.select().from(userVouchers).where(eq(userVouchers.userId, userB.id))).length, 0)

  const detailAfterDeleteRes = await app.request(`/api/admin/v1/marketing/campaigns/${c1.id}/vouchers`, {
    headers: { Cookie: cookie },
  })
  const detailAfterDelete = (await detailAfterDeleteRes.json()) as AdminCampaignVouchersResponseDto
  assert.deepEqual(detailAfterDelete.summary, {
    grantedUsers: 2,
    activatedUsers: 2,
    activationRate: 1,
    totalGrantedUnits: 10,
    totalSettledUnits: 7,
    totalReleasedUnits: 1,
    redemptionRate: 0.7,
    exhaustedUsers: 1,
    expiredUsers: 0,
    deletedUsersCount: 1,
  })
  assert.equal(detailAfterDelete.pagination.total, 1)
  assert.equal(detailAfterDelete.items[0]?.userId, userA.id)

  // S02 推进时钟令甲券过期（库内 status 仍为 active），验证 effectiveStatus 实时生效且历史成功/失败不变
  currentNow = new Date('2097-01-25T12:00:00+08:00')
  const { adminId: admin2Id, cookie: cookie2 } = await createAdminAndCookie('过期统计运营', currentNow)
  adminIds.push(admin2Id)

  const expiredRes = await app.request(`/api/admin/v1/marketing/campaigns/${c1.id}/vouchers?status=expired`, {
    headers: { Cookie: cookie2 },
  })
  assert.equal(expiredRes.status, 200)
  const expiredData = (await expiredRes.json()) as AdminCampaignVouchersResponseDto
  assert.equal(expiredData.summary.expiredUsers, 1)
  assert.equal(expiredData.pagination.total, 1)
  assert.equal(expiredData.items[0]?.userId, userA.id)
  assert.equal(expiredData.items[0]?.status, 'expired')
  assert.equal(expiredData.items[0]?.succeededCount, 2)
  assert.equal(expiredData.items[0]?.failedCount, 1)

  // S02 按月切换统计不混档、不计活动券与注销结转（使用隔离月份 2097-01 / 2096-06）
  const [freePack, proPack] = await db
    .insert(userVouchers)
    .values([
      {
        userId: userA.id,
        sourceKind: 'monthly_reset',
        tierScope: 'free',
        periodKey: '2097-01',
        status: 'active',
        totalUnits: 20,
        usedUnits: 6, // 含 5 次注销结转 + 1 次真实 settled
        reservedUnits: 0,
        grantedAt: new Date('2097-01-02T10:00:00+08:00'),
        activatedAt: new Date('2097-01-02T10:00:00+08:00'),
        expiresAt: new Date('2097-02-01T00:00:00+08:00'),
      },
      {
        userId: userA.id,
        sourceKind: 'monthly_reset',
        tierScope: 'pro',
        periodKey: '2097-01',
        status: 'active',
        totalUnits: 300,
        usedUnits: 3,
        reservedUnits: 0,
        grantedAt: new Date('2097-01-03T10:00:00+08:00'),
        activatedAt: new Date('2097-01-03T10:00:00+08:00'),
        expiresAt: new Date('2097-02-01T00:00:00+08:00'),
      },
    ])
    .returning()
  assert.ok(freePack && proPack)

  await seedLedgerEntry({
    userId: userA.id,
    voucherId: freePack.id,
    status: 'settled',
    units: 1,
    periodKey: '2097-01',
    dayKey: '2097-01-15',
    tier: 'free',
  })
  for (let i = 0; i < 3; i += 1) {
    await seedLedgerEntry({
      userId: userA.id,
      voucherId: proPack.id,
      status: 'settled',
      units: 1,
      periodKey: '2097-01',
      dayKey: '2097-01-15',
      tier: 'pro',
    })
  }

  const janStatsRes = await app.request('/api/admin/v1/marketing/monthly-rules?periodKey=2097-01', {
    headers: { Cookie: cookie2 },
  })
  assert.equal(janStatsRes.status, 200)
  const janStats = (await janStatsRes.json()) as AdminMonthlyRulesResponseDto
  assert.deepEqual(janStats.tiers.free.periodStats, {
    activatedUsers: 1,
    totalGrantedUnits: 20,
    totalUsedUnits: 1,
    redemptionRate: 0.05,
  })
  assert.equal('pro' in janStats.tiers, false)

  // 空月份零分母安全返回 0
  const emptyStatsRes = await app.request('/api/admin/v1/marketing/monthly-rules?periodKey=2096-06', {
    headers: { Cookie: cookie2 },
  })
  assert.equal(emptyStatsRes.status, 200)
  const emptyStats = (await emptyStatsRes.json()) as AdminMonthlyRulesResponseDto
  assert.deepEqual(emptyStats.tiers.free.periodStats, {
    activatedUsers: 0,
    totalGrantedUnits: 0,
    totalUsedUnits: 0,
    redemptionRate: 0,
  })
  assert.equal('pro' in emptyStats.tiers, false)
})

test('活动身份与预算校验，免费配置拒绝 Pro 排期', async () => {
  const { adminCreateCampaignSchema, monthlyRuleTierParamSchema } = await import('../schemas/admin-marketing.js')
  const base = {
    name: '年度会员礼',
    rewardPayload: { units: 15 },
    triggerEvent: 'paid_renewal',
    audienceType: 'all',
    targetTiers: ['pro'],
    proPlans: ['yearly'],
    maxRecipients: 2,
    maxUnits: 30,
  }
  assert.equal(adminCreateCampaignSchema.safeParse(base).success, true)
  for (const patch of [{ targetTiers: [] }, { targetTiers: ['free'] }, { maxUnits: 14 }, { maxRecipients: 0 }]) {
    assert.equal(adminCreateCampaignSchema.safeParse({ ...base, ...patch }).success, false)
  }
  assert.equal(monthlyRuleTierParamSchema.safeParse('pro').success, false)
})
