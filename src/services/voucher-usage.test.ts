/**
 * [INPUT]: 使用独立 PostgreSQL 测试库、账号锁、固定时钟和真实额度服务。
 * [OUTPUT]: 验证基础包并发物化、试用回落、续费、跨月选券和终态幂等。
 * [POS]: 额度包和账本的事务集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getBillingConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import {
  aiJobs,
  aiUsageLedger,
  campaignIdentityClaims,
  marketingCampaigns,
  monthlyQuotaRules,
  subscriptions,
  userQuotaAdjustments,
  users,
  userVouchers as v,
} from '../db/schema.js'
import { getShanghaiWindow } from '../lib/usage-config.js'
import { createAdminMarketingRepository } from '../repositories/admin-marketing-repository.js'
import { createJobRepository } from '../repositories/job-repository.js'
import { lockUserForSync } from '../repositories/sync-account-lock.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { createAdminMarketingService } from './admin-marketing-service.js'
import { marketingService } from './marketing-service.js'
import {
  evaluateJobPolicyContext,
  getUsageSnapshot,
  prepareUsageReservation,
  recordUsageReservation,
  releaseJobUsage,
  settleJobUsage,
} from './usage-service.js'

process.env.NODE_ENV = 'test'
const url = new URL(process.env.TEST_DATABASE_URL ?? '')
assert.equal(url.pathname, '/bita_test')
const { pool, db } = createDatabase(url.href)
const accounts: string[] = [],
  campaigns: string[] = [],
  rules: string[] = []
before(async () => {
  await migrate(db, { migrationsFolder: './drizzle' })
})
afterEach(async () => {
  await db.delete(aiJobs).where(inArray(aiJobs.userId, accounts))
  await db.delete(users).where(inArray(users.id, accounts.splice(0)))
  await db.delete(campaignIdentityClaims).where(inArray(campaignIdentityClaims.campaignId, campaigns))
  await db.delete(marketingCampaigns).where(inArray(marketingCampaigns.id, campaigns.splice(0)))
  await db.delete(monthlyQuotaRules).where(inArray(monthlyQuotaRules.id, rules.splice(0)))
})
after(() => pool.end())
async function account() {
  const id = randomUUID()
  await db.insert(users).values({ id, displayName: '额度测试' })
  accounts.push(id)
  return id
}
async function grant(userId: string, grantedAt: Date, expiresAt: Date | null, totalUnits = 1, status = 'active') {
  const campaignId = randomUUID()
  await db
    .insert(marketingCampaigns)
    .values({ id: campaignId, code: campaignId, name: '测试券', rewardPayload: { units: totalUnits } })
  campaigns.push(campaignId)
  const [pack] = await db
    .insert(v)
    .values({
      userId,
      campaignId,
      sourceKind: 'campaign',
      grantedAt,
      activatedAt: status === 'pending_activation' ? null : grantedAt,
      expiresAt,
      totalUnits,
      status,
    })
    .returning()
  return pack.id
}
async function reserve(userId: string, now: Date, jobType: 'recipe_generate' | 'recipe_triage' = 'recipe_generate') {
  return db.transaction(async (tx) => {
    await lockUserForSync(tx, userId)
    const context = await evaluateJobPolicyContext(tx, { userId, jobType, now })
    const reservation = await prepareUsageReservation(tx, { context, userId, jobType })
    const [job] = await tx
      .insert(aiJobs)
      .values({ userId, jobType, clientRequestId: randomUUID(), inputPayload: { sourceText: '测试' } })
      .returning()
    await recordUsageReservation(tx, reservation, job.id)
    await recordUsageReservation(tx, reservation, job.id)
    return { jobId: job.id, voucherId: reservation.voucherId }
  })
}
async function pack(id: string | null) {
  assert.ok(id)
  const [row] = await db.select().from(v).where(eq(v.id, id))
  return row
}
const december = new Date('2026-12-31T04:00:00Z')
const january = new Date('2026-12-31T16:00:00Z')
test('R04 R05 F01 并发首次查额与预占只发一个月包，上海跨年后先用新客券', async () => {
  const id = await account()
  const gift = await grant(id, december, new Date('2027-01-30T04:00Z'), 15)
  const [first] = await Promise.all([
    reserve(id, december),
    getUsageSnapshot(db, id, december),
    getUsageSnapshot(db, id, december),
  ])
  assert.equal((await pack(first.voucherId)).expiresAt?.getTime(), january.getTime())
  assert.equal((await db.select().from(v).where(eq(v.userId, id))).length, 2)
  const snapshot = await getUsageSnapshot(db, id, new Date(+january - 1))
  assert.equal(snapshot.remaining, 34)
  assert.equal(snapshot.reserved, 1)
  assert.equal((await reserve(id, january)).voucherId, gift)
  assert.equal((await getUsageSnapshot(db, id, january)).remaining, 34)
  await db.transaction(async (tx) => {
    await lockUserForSync(tx, id)
    assert.equal((await getUsageSnapshot(db, id, january)).periodKey, '2027-01')
  })
})
test('R04 F02 平年和闰年二月月包均早于一月底发放的30天券到期', async () => {
  for (const year of [2027, 2028]) {
    const id = await account()
    const start = new Date(Date.UTC(year, 0, 31, 4))
    const expiry = new Date(+start + 30 * 86400000)
    assert.equal(expiry.getUTCDate(), year === 2027 ? 2 : 1)
    await grant(id, start, expiry)
    const now = new Date(Date.UTC(year, 0, 31, 16))
    const end = new Date(getShanghaiWindow(now).resetsAt)
    assert.equal(end.toISOString(), new Date(Date.UTC(year, 2, 1, -8)).toISOString())
    assert.equal((await pack((await reserve(id, now)).voucherId)).expiresAt?.getTime(), +end)
    assert.equal((await getUsageSnapshot(db, id, new Date(+end - 1))).periodKey, `${year}-02`)
    assert.equal((await getUsageSnapshot(db, id, end)).periodKey, `${year}-03`)
  }
})
test('F03 S03 跳过不可用券，按发放时间选同期限券，永久券最后使用', async () => {
  const id = await account()
  const expiry = new Date(+january + 1000)
  const later = await grant(id, january, expiry)
  const first = await grant(id, december, expiry)
  const forever = await grant(id, january, null, 3)
  for (const status of ['revoked', 'pending_activation', 'exhausted']) await grant(id, december, expiry, 1, status)
  await grant(await account(), december, expiry)
  const triage = await reserve(id, january, 'recipe_triage')
  assert.equal(triage.voucherId, null)
  assert.equal((await reserve(id, january)).voucherId, first)
  const snapshot = await getUsageSnapshot(db, id, january)
  assert.equal(snapshot.bonusLimit, 5)
  assert.equal(snapshot.remaining, 24)
  assert.deepEqual(
    snapshot.vouchers.map((x) => x.id),
    [later, forever],
  )
  assert.deepEqual(snapshot.vouchers[1], {
    id: forever,
    campaignName: '测试券',
    remainingUnits: 3,
    totalUnits: 3,
    usedUnits: 0,
    expiresAt: null,
  })
  assert.equal((await reserve(id, january)).voucherId, later)
  const monthly = await reserve(id, january)
  assert.equal((await pack(monthly.voucherId)).sourceKind, 'monthly_reset')
  await db
    .update(v)
    .set({ usedUnits: 19 })
    .where(eq(v.id, String(monthly.voucherId)))
  assert.equal((await reserve(id, january)).voucherId, forever)
  const [entry] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, triage.jobId))
  assert.equal(entry.voucherId, null)
  assert.equal(entry.units, 0)
})
test('F04 F06 到期后结算和批量退回只修改原券一次', async () => {
  for (const units of [1, 2, 3]) {
    const id = await account()
    const end = new Date(+january + 1)
    const gift = await grant(id, january, end, units)
    const a = await reserve(id, january)
    assert.equal(a.voucherId, gift)
    const b = units === 3 ? await reserve(id, january) : null
    assert.equal((await getUsageSnapshot(db, id, end)).remaining, 20)
    assert.notEqual((await reserve(id, end)).voucherId, gift)
    await db.transaction(async (tx) => {
      await lockUserForSync(tx, id)
      const ids = b ? [a.jobId, b.jobId] : [a.jobId]
      if (!b) await settleJobUsage(tx, a.jobId, end)
      await releaseJobUsage(tx, ids, 'queue_timeout', end)
      await releaseJobUsage(tx, ids, 'zombie_recovered', end)
      await settleJobUsage(tx, a.jobId, end)
    })
    const final = await pack(gift)
    assert.equal(final.status, units === 1 ? 'exhausted' : 'active')
    assert.equal(final.usedUnits, b ? 0 : 1)
    assert.equal(final.reservedUnits, 0)
    assert.equal((await getUsageSnapshot(db, id, end)).remaining, 19)
  }
})
test('R06 R07 免费结转封顶，试用升降级、到期与退款保留两档余额', async () => {
  for (const units of [0, 6, 25]) {
    const id = await account()
    if (units)
      await db
        .insert(userQuotaAdjustments)
        .values({ userId: id, kind: 'carryover_free_usage', periodKey: '2027-01', units })
    assert.equal((await getUsageSnapshot(db, id, january)).remaining, Math.max(0, 20 - units))
  }
  const id = await account()
  for (let i = 0; i < 3; i++) {
    const { jobId } = await reserve(id, january)
    await db.transaction((tx) => settleJobUsage(tx, jobId))
  }
  const end = new Date(+january + 10)
  const [sub] = await db
    .insert(subscriptions)
    .values({
      userId: id,
      provider: 'apple',
      productId: getBillingConfig().APPLE_SUBSCRIPTION_PRODUCT_IDS[0] as string,
      environment: getBillingConfig().APPLE_BILLING_ENVIRONMENT,
      originalTransactionId: randomUUID(),
      latestTransactionId: randomUUID(),
      lastSignedDate: january,
      isTrial: true,
      expiresAt: end,
      status: 'active',
    })
    .returning()
  assert.equal((await getUsageSnapshot(db, id, january)).remaining, 70)
  await reserve(id, january)
  assert.equal((await getUsageSnapshot(db, id, new Date(+end - 1))).remaining, 69)
  assert.equal((await getUsageSnapshot(db, id, end)).remaining, 17)
  await db.update(subscriptions).set({ revokedAt: january }).where(eq(subscriptions.id, sub.id))
  assert.equal((await getUsageSnapshot(db, id, january)).remaining, 17)
  await db
    .update(subscriptions)
    .set({ revokedAt: null, isTrial: false, latestTransactionId: randomUUID() })
    .where(eq(subscriptions.id, sub.id))
  assert.equal((await getUsageSnapshot(db, id, january)).remaining, 300)
  assert.equal((await db.select().from(v).where(eq(v.userId, id))).length, 3)
})
test('R08 F05 零额度规则到月生效，仅剩一次活动券时并发只允许一笔', async () => {
  const id = await account()
  const now = new Date('2099-01-31T16:00:00Z')
  const [rule] = await db
    .insert(monthlyQuotaRules)
    .values({ tier: 'free', effectivePeriodKey: '2099-02', monthlyUnits: 0, status: 'scheduled' })
    .returning()
  rules.push(rule.id)
  assert.equal((await getUsageSnapshot(db, id, new Date(+now - 1))).baseLimit, 20)
  assert.equal((await getUsageSnapshot(db, id, now)).remaining, 0)
  const gift = await grant(id, now, null)
  const results = await Promise.allSettled([reserve(id, now), reserve(id, now)])
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  const rejection = results.find((x) => x.status === 'rejected')
  assert.equal(rejection?.reason.code, 'QUOTA_EXCEEDED')
  assert.equal((await pack(gift)).reservedUnits, 1)
  await assert.rejects(db.update(v).set({ usedUnits: 1 }).where(eq(v.id, gift)))
})

test('F03 F06 分诊确认逐道选券，重复失败并发退回原券', async () => {
  const userId = await account()
  const now = new Date()
  await db.insert(subscriptions).values({
    userId,
    provider: 'apple',
    productId: getBillingConfig().APPLE_SUBSCRIPTION_PRODUCT_IDS[0] as string,
    environment: getBillingConfig().APPLE_BILLING_ENVIRONMENT,
    originalTransactionId: randomUUID(),
    latestTransactionId: randomUUID(),
    lastSignedDate: now,
    expiresAt: new Date(+now + 86400000),
    status: 'active',
  })
  const gift = await grant(userId, new Date(+now - 1000), new Date(+now + 3600000))
  const candidates = ['甲', '乙', '丙'].map((title) => ({
    candidateId: title,
    title,
    summary: title,
    relationType: 'collection_item',
    cleanedText: title,
  }))
  const [parent] = await db
    .insert(aiJobs)
    .values({
      userId,
      jobType: 'recipe_triage',
      clientRequestId: randomUUID(),
      inputPayload: { sourceText: '三道食谱' },
      status: 'succeeded',
      resultPayload: {
        isRecipe: true,
        outcome: 'needs_selection',
        rejectReason: null,
        truncated: false,
        autoDispatchedJobId: null,
        confirmedAt: null,
        confirmedClientRequestId: null,
        candidates,
      },
    })
    .returning()
  const repo = createJobRepository(db, async () => undefined)
  const input = { clientRequestId: randomUUID(), selections: candidates.map(({ candidateId }) => ({ candidateId })) }
  await repo.confirmTriage(userId, parent.id, input, 5, 2)
  await repo.confirmTriage(userId, parent.id, input, 5, 2)
  const rows = await db
    .select({ id: aiJobs.id, candidate: aiJobs.parentCandidateId, voucherId: aiUsageLedger.voucherId })
    .from(aiJobs)
    .innerJoin(aiUsageLedger, eq(aiJobs.id, aiUsageLedger.jobId))
    .where(eq(aiJobs.parentJobId, parent.id))
  assert.equal(rows.length, 3)
  const first = rows.find((r) => r.candidate === '甲')
  assert.ok(first)
  assert.equal(first.voucherId, gift)
  for (const row of rows.filter((r) => r !== first)) assert.equal((await pack(row.voucherId)).reservedUnits, 2)
  await db.update(aiJobs).set({ status: 'processing', attemptCount: 1 }).where(eq(aiJobs.id, first.id))
  const worker = createWorkerJobRepository(db)
  const fail = () =>
    worker.markJobFailed({ jobId: first.id, attemptCount: 1, errorCode: 'AI_UPSTREAM_ERROR', errorMessage: '失败' })
  await Promise.all([fail(), fail()])
  assert.equal((await pack(gift)).reservedUnits, 0)
  assert.equal((await pack(gift)).usedUnits, 0)
})

test('R07 免费开关关闭后隐藏活动券和预占，拒绝计费任务', async () => {
  const id = await account()
  await grant(id, january, null, 15)
  await reserve(id, january)
  const initial = process.env.FREE_AI_ENABLED
  try {
    process.env.FREE_AI_ENABLED = 'false'
    const snapshot = await getUsageSnapshot(db, id, january)
    for (const key of ['limit', 'baseLimit', 'bonusLimit', 'used', 'reserved', 'remaining'] as const)
      assert.equal(snapshot[key], 0)
    assert.deepEqual(snapshot.vouchers, [])
    await assert.rejects(reserve(id, january), { code: 'FREE_AI_DISABLED' })
  } finally {
    if (initial === undefined) delete process.env.FREE_AI_ENABLED
    else process.env.FREE_AI_ENABLED = initial
  }
})

test('M02 S01 活动暂停、修改、恢复与结束仅影响后续发放，原券仍能结算', async () => {
  const repo = createAdminMarketingRepository(db)
  const admin = createAdminMarketingService(repo, { now: () => january })
  const [campaign] = await db
    .insert(marketingCampaigns)
    .values({
      code: randomUUID(),
      name: '新客礼',
      rewardPayload: { units: 5 },
      rewardValidityDays: 30,
      status: 'published',
      publishedAt: december,
    })
    .returning()
  campaigns.push(campaign.id)
  const register = async () => {
    const userId = await account()
    await db.transaction((tx) =>
      marketingService.onUserRegisteredInTx(tx, { userId, identityHash: randomUUID(), now: january }),
    )
    const [voucher] = await db.select().from(v).where(eq(v.userId, userId))
    return voucher
  }
  const original = await register()
  await admin.updateCampaign(campaign.id, { status: 'paused' })
  assert.equal(await register(), undefined)
  await admin.updateCampaign(campaign.id, { rewardValidityDays: 7, rewardPayload: { units: 2 } })
  const restored = await admin.updateCampaign(campaign.id, { status: 'published' })
  assert.equal(restored.campaign.publishedAt, december.toISOString())
  const second = await register()
  assert.equal(second.totalUnits, 2)
  assert.equal(second.expiresAt?.getTime(), +january + 7 * 86400000)
  await admin.updateCampaign(campaign.id, { status: 'ended' })
  assert.equal(await register(), undefined)
  assert.deepEqual(await pack(original.id), original)
  for (const userId of [original.userId, second.userId]) {
    const job = await reserve(userId, january)
    await db.transaction((tx) => settleJobUsage(tx, job.jobId))
  }
  const summary = await admin.getCampaignVouchers(campaign.id, { page: 1, pageSize: 1, q: '' })
  assert.equal(summary.summary.totalSettledUnits, 2)
  assert.equal(summary.summary.totalGrantedUnits, 7)
  assert.equal(summary.pagination.total, 2)
  assert.equal(summary.items[0].succeededCount, 1)
  await assert.rejects(admin.updateCampaign(campaign.id, { status: 'published' }), { code: 'CAMPAIGN_STATE_CONFLICT' })
  await assert.rejects(db.delete(marketingCampaigns).where(eq(marketingCampaigns.id, campaign.id)))
})

test('24a 25a 试用包用尽保留活动券，未转付费时 20 加 8 等于 28', async () => {
  const userId = await account()
  const gift = await grant(userId, december, new Date('2027-02-14T00:00Z'), 15)
  await db.update(v).set({ usedUnits: 7 }).where(eq(v.id, gift))
  const end = new Date(+january + 7 * 86400000)
  await db.insert(subscriptions).values({
    userId,
    provider: 'apple',
    productId: 'com.guqinghua.bita.pro.yearly',
    environment: getBillingConfig().APPLE_BILLING_ENVIRONMENT,
    originalTransactionId: randomUUID(),
    latestTransactionId: randomUUID(),
    lastSignedDate: january,
    expiresAt: end,
    status: 'active',
    isTrial: true,
  })
  const first = await getUsageSnapshot(db, userId, january)
  assert.equal(first.remaining, 78)
  assert.equal(first.resetsAt, end.toISOString())
  const job = await reserve(userId, january)
  assert.equal((await pack(job.voucherId)).sourceKind, 'trial')
  await db.transaction((tx) => settleJobUsage(tx, job.jobId))
  assert.ok(job.voucherId)
  await db.update(v).set({ usedUnits: 70 }).where(eq(v.id, job.voucherId))
  assert.equal((await getUsageSnapshot(db, userId, january)).remaining, 8)
  for (let i = 0; i < 2; i++) {
    const after = await getUsageSnapshot(db, userId, end)
    assert.deepEqual([after.quotaTier, after.baseRemaining, after.bonusRemaining, after.remaining], ['free', 20, 8, 28])
  }
})

test('11 12 月卡跨月不重置，续费生效时只发一个周期包', async () => {
  const userId = await account()
  const start = new Date('2027-01-15T06:20:00Z')
  const end = new Date('2027-02-15T06:20:00Z')
  const next = new Date('2027-03-15T06:20:00Z')
  await db.insert(subscriptions).values({
    userId,
    provider: 'apple',
    productId: 'com.guqinghua.bita.pro.monthly',
    environment: getBillingConfig().APPLE_BILLING_ENVIRONMENT,
    originalTransactionId: randomUUID(),
    latestTransactionId: randomUUID(),
    lastSignedDate: start,
    expiresAt: end,
    status: 'active',
  })
  assert.equal((await getUsageSnapshot(db, userId, start)).baseRemaining, 300)
  await db.update(v).set({ usedUnits: 300 }).where(eq(v.userId, userId))
  for (const now of [new Date('2027-01-31T16:00:00Z'), new Date(+end - 1)]) {
    const usage = await getUsageSnapshot(db, userId, now)
    assert.equal(usage.remaining, 0)
    assert.equal(usage.resetsAt, end.toISOString())
    await assert.rejects(reserve(userId, now), { code: 'QUOTA_EXCEEDED' })
  }
  await db
    .update(subscriptions)
    .set({ latestTransactionId: randomUUID(), expiresAt: next })
    .where(eq(subscriptions.userId, userId))
  const reads = await Promise.all([getUsageSnapshot(db, userId, end), getUsageSnapshot(db, userId, end)])
  for (const usage of reads) assert.equal(usage.remaining, 300)
  assert.equal((await db.select().from(v).where(eq(v.userId, userId))).length, 2)
})
