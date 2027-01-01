/**
 * [INPUT]: 使用 Drizzle ORM、营销活动与额度包相关表及 voucher-repository 的 effectiveStatus 派生口径。
 * [OUTPUT]: 提供活动筛选与预算核算、身份指纹原子限领、活动券幂等写入及账号注销匿名归档累加。
 * [POS]: 营销域注册发券与注销归档的数据访问层，所有写操作均在调用方事务内执行。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiUsageLedger, campaignIdentityClaims, marketingCampaigns, users, userVouchers } from '../db/schema.js'
import { effectiveStatus } from './voucher-repository.js'

type Database = ReturnType<typeof createDatabase>['db']
export type MarketingDb = Pick<Database, 'select' | 'insert' | 'update'>

export type CampaignVoucherInsert = {
  userId: string
  campaignId: string
  grantSeq: number
  grantEventKey: string
  grantedBy?: string
  grantReason?: string
  status: 'active' | 'pending_activation'
  rewardType: string
  totalUnits: number
  validityDays: number | null
  grantedAt: Date
  activatedAt: Date | null
  expiresAt: Date | null
}

// =============================================================================
// 注册触发发券仓储
// =============================================================================

export async function findEligibleRegistrationCampaigns(
  tx: MarketingDb,
  now: Date,
  event = 'user_registered',
  campaignId?: string,
) {
  return tx
    .select()
    .from(marketingCampaigns)
    .where(
      and(
        eq(marketingCampaigns.status, 'published'),
        eq(marketingCampaigns.triggerEvent, event),
        campaignId ? eq(marketingCampaigns.id, campaignId) : undefined,
        eq(marketingCampaigns.rewardType, 'ai_quota_pack'),
        or(isNull(marketingCampaigns.campaignStartsAt), lte(marketingCampaigns.campaignStartsAt, now)),
        or(isNull(marketingCampaigns.campaignEndsAt), gt(marketingCampaigns.campaignEndsAt, now)),
      ),
    )
    .orderBy(asc(marketingCampaigns.id))
    .for('update')
}

export async function grantState(tx: MarketingDb, campaignId: string, userId: string, eventKey: string) {
  const [state] = await tx
    .select({
      recipients: sql<number>`count(distinct ${userVouchers.userId})::int`,
      units: sql<number>`coalesce(sum(${userVouchers.totalUnits}),0)::int`,
      count: sql<number>`count(*) filter(where ${userVouchers.userId}=${userId})::int`,
      existing: sql<
        string | null
      >`max(${userVouchers.id}::text) filter(where ${userVouchers.userId}=${userId} and ${userVouchers.grantEventKey}=${eventKey})`,
    })
    .from(userVouchers)
    .where(eq(userVouchers.campaignId, campaignId))
  if (!state) throw new Error('无法核对发券预算')
  return state
}

export async function readShortId(tx: MarketingDb, userId: string) {
  const [account] = await tx
    .select({ shortId: users.shortId })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, 'active')))
  return account?.shortId
}

export async function claimCampaignIdentity(
  tx: MarketingDb,
  input: { campaignId: string; identityHash: string; now: Date },
): Promise<boolean> {
  const rows = await tx
    .insert(campaignIdentityClaims)
    .values({
      campaignId: input.campaignId,
      identityHash: input.identityHash,
      claimedAt: input.now,
    })
    .onConflictDoNothing({
      target: [campaignIdentityClaims.campaignId, campaignIdentityClaims.identityHash],
    })
    .returning({ campaignId: campaignIdentityClaims.campaignId })
  return rows.length > 0
}

export async function insertCampaignVoucher(
  tx: MarketingDb,
  input: CampaignVoucherInsert,
): Promise<string | undefined> {
  const rows = await tx
    .insert(userVouchers)
    .values({
      userId: input.userId,
      sourceKind: 'campaign',
      campaignId: input.campaignId,
      monthlyRuleId: null,
      tierScope: null,
      periodKey: null,
      grantSeq: input.grantSeq,
      grantEventKey: input.grantEventKey,
      grantedBy: input.grantedBy,
      grantReason: input.grantReason,
      status: input.status,
      rewardType: input.rewardType,
      totalUnits: input.totalUnits,
      reservedUnits: 0,
      usedUnits: 0,
      validityDays: input.validityDays,
      grantedAt: input.grantedAt,
      activatedAt: input.activatedAt,
      expiresAt: input.expiresAt,
      createdAt: input.grantedAt,
      updatedAt: input.grantedAt,
    })
    .onConflictDoNothing()
    .returning({ id: userVouchers.id })
  return rows[0]?.id
}

// =============================================================================
// 账号注销零 PII 匿名统计归档
// =============================================================================

export async function archiveDeletedUserCampaignVouchers(tx: MarketingDb, userId: string, now: Date): Promise<number> {
  const [owner] = await tx.select({ shortId: users.shortId }).from(users).where(eq(users.id, userId))
  if (owner)
    await tx
      .update(marketingCampaigns)
      .set({ targetShortIds: sql`array_remove(${marketingCampaigns.targetShortIds},${owner.shortId})` })
      .where(sql`${owner.shortId} = ANY(${marketingCampaigns.targetShortIds})`)
  const statusExpr = effectiveStatus(now)
  const voucherRows = await tx
    .select({
      campaignId: userVouchers.campaignId,
      grantedUsers: sql<number>`count(distinct ${userVouchers.userId})::int`,
      activatedUsers: sql<number>`count(distinct case when ${userVouchers.activatedAt} is not null then ${userVouchers.userId} end)::int`,
      grantedUnits: sql<number>`coalesce(sum(${userVouchers.totalUnits}), 0)::int`,
      exhaustedUsers: sql<number>`count(distinct case when (${statusExpr}) = 'exhausted' then ${userVouchers.userId} end)::int`,
      expiredUsers: sql<number>`count(distinct case when (${statusExpr}) = 'expired' then ${userVouchers.userId} end)::int`,
    })
    .from(userVouchers)
    .where(
      and(eq(userVouchers.userId, userId), eq(userVouchers.sourceKind, 'campaign'), isNotNull(userVouchers.campaignId)),
    )
    .groupBy(userVouchers.campaignId)

  if (voucherRows.length === 0) return 0

  const ledgerRows = await tx
    .select({
      campaignId: userVouchers.campaignId,
      settledUnits: sql<number>`coalesce(sum(case when ${aiUsageLedger.status} = 'settled' then ${aiUsageLedger.units} else 0 end), 0)::int`,
      releasedUnits: sql<number>`coalesce(sum(case when ${aiUsageLedger.status} = 'released' then ${aiUsageLedger.units} else 0 end), 0)::int`,
    })
    .from(aiUsageLedger)
    .innerJoin(userVouchers, eq(aiUsageLedger.voucherId, userVouchers.id))
    .where(
      and(
        eq(aiUsageLedger.userId, userId),
        eq(userVouchers.userId, userId),
        eq(userVouchers.sourceKind, 'campaign'),
        isNotNull(userVouchers.campaignId),
      ),
    )
    .groupBy(userVouchers.campaignId)

  const ledgerByCampaign = new Map(
    ledgerRows
      .filter((row): row is typeof row & { campaignId: string } => row.campaignId !== null)
      .map((row) => [row.campaignId, row]),
  )

  const summaries = voucherRows
    .filter((row): row is typeof row & { campaignId: string } => row.campaignId !== null)
    .sort((a, b) => a.campaignId.localeCompare(b.campaignId))

  for (const summary of summaries) {
    const ledger = ledgerByCampaign.get(summary.campaignId)
    const settledUnits = Number(ledger?.settledUnits ?? 0)
    const releasedUnits = Number(ledger?.releasedUnits ?? 0)
    await tx
      .update(marketingCampaigns)
      .set({
        deletedGrantedUsers: sql`${marketingCampaigns.deletedGrantedUsers} + ${Number(summary.grantedUsers)}`,
        deletedActivatedUsers: sql`${marketingCampaigns.deletedActivatedUsers} + ${Number(summary.activatedUsers)}`,
        deletedGrantedUnits: sql`${marketingCampaigns.deletedGrantedUnits} + ${Number(summary.grantedUnits)}`,
        deletedSettledUnits: sql`${marketingCampaigns.deletedSettledUnits} + ${settledUnits}`,
        deletedReleasedUnits: sql`${marketingCampaigns.deletedReleasedUnits} + ${releasedUnits}`,
        deletedExhaustedUsers: sql`${marketingCampaigns.deletedExhaustedUsers} + ${Number(summary.exhaustedUsers)}`,
        deletedExpiredUsers: sql`${marketingCampaigns.deletedExpiredUsers} + ${Number(summary.expiredUsers)}`,
      })
      .where(eq(marketingCampaigns.id, summary.campaignId))
  }

  return summaries.length
}

export function createMarketingRepository() {
  return {
    findEligibleRegistrationCampaigns,
    claimCampaignIdentity,
    grantState,
    readShortId,
    insertCampaignVoucher,
    archiveDeletedUserCampaignVouchers,
  }
}

export type MarketingRepository = ReturnType<typeof createMarketingRepository>
