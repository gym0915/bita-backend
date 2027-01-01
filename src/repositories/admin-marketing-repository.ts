/**
 * [INPUT]: 使用 Drizzle 连接、营销活动/月度规则/用户额度包/账本与管理员表，复用 voucher-repository.ts 的 effectiveStatus 派生口径。
 * [OUTPUT]: 提供发券对象核对、手动发放、营销活动读写、活动实时汇总与持券分页查询、月度重置规则咨询锁排期/撤销及按月按档统计查询仓储。
 * [POS]: 运营后台营销管理服务的 PostgreSQL 数据访问层，先按 voucher_id 预聚合账本再关联，杜绝联表翻倍。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, desc, eq, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { adminUsers, marketingCampaigns, monthlyQuotaRules, users, userVouchers } from '../db/schema.js'
import type {
  CampaignActivationMode,
  CampaignAntiAbuseScope,
  CampaignAudienceType,
  CampaignRewardType,
  CampaignStatus,
  CampaignTriggerEvent,
  MonthlyRuleStatus,
  MonthlyRuleTier,
  VoucherEffectiveStatus,
} from '../schemas/admin-marketing.js'
import { getSubscriptionPolicy } from '../services/entitlement-service.js'
import { marketingService } from '../services/marketing-service.js'
import { effectiveStatus } from './voucher-repository.js'

type Database = ReturnType<typeof createDatabase>['db']

export type MarketingCampaignRecord = typeof marketingCampaigns.$inferSelect
export type NewMarketingCampaignInput = typeof marketingCampaigns.$inferInsert
export type UpdateMarketingCampaignPatch = Partial<
  Pick<
    MarketingCampaignRecord,
    | 'code'
    | 'name'
    | 'description'
    | 'status'
    | 'targetTiers'
    | 'proPlans'
    | 'targetShortIds'
    | 'maxRecipients'
    | 'maxUnits'
    | 'audienceType'
    | 'triggerEvent'
    | 'activationMode'
    | 'campaignStartsAt'
    | 'campaignEndsAt'
    | 'rewardType'
    | 'rewardPayload'
    | 'rewardValidityDays'
    | 'perUserLimit'
    | 'antiAbuseScope'
    | 'publishedAt'
    | 'updatedAt'
  >
>

export type CampaignWithStatsRow = {
  id: string
  code: string
  name: string
  description: string | null
  status: CampaignStatus
  targetTiers: string[]
  proPlans: string[]
  targetShortIds: string[]
  maxRecipients: number
  maxUnits: number
  audienceType: CampaignAudienceType
  triggerEvent: CampaignTriggerEvent
  activationMode: CampaignActivationMode
  campaignStartsAt: Date | null
  campaignEndsAt: Date | null
  rewardType: CampaignRewardType
  rewardPayload: { units: number }
  rewardValidityDays: number | null
  perUserLimit: number
  antiAbuseScope: CampaignAntiAbuseScope
  publishedAt: Date | null
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
  deletedGrantedUsers: number
  grantedUsers: number
  activatedUsers: number
  totalGrantedUnits: number
  totalSettledUnits: number
  totalReleasedUnits: number
  exhaustedUsers: number
  expiredUsers: number
}

export type CampaignVoucherDetailRow = {
  id: string
  userId: string
  userShortId: string
  displayName: string
  status: VoucherEffectiveStatus
  totalUnits: number
  usedUnits: number
  reservedUnits: number
  succeededCount: number
  failedCount: number
  grantedAt: Date
  activatedAt: Date | null
  expiresAt: Date | null
}

export type MonthlyRuleWithOperatorRow = {
  id: string
  tier: MonthlyRuleTier
  effectivePeriodKey: string
  monthlyUnits: number
  status: MonthlyRuleStatus
  note: string | null
  createdBy: string | null
  operatorName: string | null
  createdAt: Date
  updatedAt: Date
}

export type MonthlyPeriodTierStatsRow = {
  tier: MonthlyRuleTier
  activatedUsers: number
  totalGrantedUnits: number
  totalUsedUnits: number
}

export class CampaignCodeConflictError extends Error {
  constructor() {
    super('活动编码已存在')
  }
}

export interface AdminMarketingRepository {
  grantRecipient(shortId: string, now: Date): Promise<{ displayName: string; tier: string } | null>
  grantCampaign(input: {
    shortId: string
    campaignId: string
    requestId: string
    adminId: string
    reason: string
    now: Date
  }): Promise<string | undefined>
  listCampaigns(input: { status?: CampaignStatus; q: string; now: Date }): Promise<CampaignWithStatsRow[]>
  findCampaignById(id: string): Promise<MarketingCampaignRecord | undefined>
  findCampaignWithStatsById(id: string, now: Date): Promise<CampaignWithStatsRow | undefined>
  createCampaign(values: NewMarketingCampaignInput): Promise<MarketingCampaignRecord>
  updateCampaign(
    id: string,
    patch: UpdateMarketingCampaignPatch,
    existing: MarketingCampaignRecord,
  ): Promise<MarketingCampaignRecord | undefined>
  listCampaignVouchers(input: {
    campaignId: string
    page: number
    pageSize: number
    status?: VoucherEffectiveStatus
    q: string
    now: Date
  }): Promise<{ total: number; items: CampaignVoucherDetailRow[] }>
  listMonthlyRules(): Promise<MonthlyRuleWithOperatorRow[]>
  listEntitlementVouchers(input: {
    sourceKind: 'monthly_reset' | 'pro_trial' | 'pro_subscription_cycle'
    periodKey?: string
    page: number
    pageSize: number
    status?: VoucherEffectiveStatus
    q?: string
    now: Date
  }): Promise<{
    summary: {
      grantedUsers: number
      activatedUsers: number
      totalGrantedUnits: number
      totalSettledUnits: number
      totalReleasedUnits: number
      exhaustedUsers: number
      expiredUsers: number
    }
    total: number
    items: CampaignVoucherDetailRow[]
  }>
  queryMonthlyPeriodStats(periodKey: string): Promise<MonthlyPeriodTierStatsRow[]>
  scheduleMonthlyRule(input: {
    tier: MonthlyRuleTier
    effectivePeriodKey: string
    validateScheduleAfterLock: (periodKey: string) => void
    monthlyUnits: number
    note: string | null
    adminId: string
    now: Date
  }): Promise<MonthlyRuleWithOperatorRow>
  cancelScheduledMonthlyRule(input: {
    tier: MonthlyRuleTier
    effectivePeriodKey: string
    validateScheduleAfterLock: (periodKey: string) => void
    now: Date
  }): Promise<MonthlyRuleWithOperatorRow | undefined>
}

// =============================================================================
// SQL 辅助与类型转换
// =============================================================================

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const direct = (error as { code?: string }).code
  const cause = (error.cause as { code?: string } | undefined)?.code
  return direct === '23505' || cause === '23505'
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&')
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function toNullableDate(value: Date | string | null): Date | null {
  return value === null ? null : toDate(value)
}

type RawCampaignWithStatsRow = {
  id: string
  code: string
  name: string
  description: string | null
  status: string
  target_tiers: string[]
  pro_plans: string[]
  target_short_ids: string[]
  max_recipients: number
  max_units: number
  audience_type: string
  trigger_event: string
  activation_mode: string
  campaign_starts_at: Date | string | null
  campaign_ends_at: Date | string | null
  reward_type: string
  reward_payload: { units: number } | string
  reward_validity_days: number | null
  per_user_limit: number
  anti_abuse_scope: string
  published_at: Date | string | null
  created_by: string | null
  created_at: Date | string
  updated_at: Date | string
  deleted_granted_users: number
  granted_users: number
  activated_users: number
  total_granted_units: number
  total_settled_units: number
  total_released_units: number
  exhausted_users: number
  expired_users: number
}

function parseRewardPayload(raw: { units: number } | string): { units: number } {
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw) as { units: number }
    return { units: Number(parsed.units) }
  }
  return { units: Number(raw.units) }
}

function mapCampaignWithStatsRow(row: RawCampaignWithStatsRow): CampaignWithStatsRow {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    status: row.status as CampaignStatus,
    targetTiers: row.target_tiers,
    proPlans: row.pro_plans,
    targetShortIds: row.target_short_ids,
    maxRecipients: row.max_recipients,
    maxUnits: row.max_units,
    audienceType: row.audience_type as CampaignAudienceType,
    triggerEvent: row.trigger_event as CampaignTriggerEvent,
    activationMode: row.activation_mode as CampaignActivationMode,
    campaignStartsAt: toNullableDate(row.campaign_starts_at),
    campaignEndsAt: toNullableDate(row.campaign_ends_at),
    rewardType: row.reward_type as CampaignRewardType,
    rewardPayload: parseRewardPayload(row.reward_payload),
    rewardValidityDays: row.reward_validity_days === null ? null : Number(row.reward_validity_days),
    perUserLimit: Number(row.per_user_limit),
    antiAbuseScope: row.anti_abuse_scope as CampaignAntiAbuseScope,
    publishedAt: toNullableDate(row.published_at),
    createdBy: row.created_by,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
    deletedGrantedUsers: Number(row.deleted_granted_users),
    grantedUsers: Number(row.granted_users),
    activatedUsers: Number(row.activated_users),
    totalGrantedUnits: Number(row.total_granted_units),
    totalSettledUnits: Number(row.total_settled_units),
    totalReleasedUnits: Number(row.total_released_units),
    exhaustedUsers: Number(row.exhausted_users),
    expiredUsers: Number(row.expired_users),
  }
}

// =============================================================================
// 仓储实现
// =============================================================================

export function createAdminMarketingRepository(db: Database): AdminMarketingRepository {
  async function queryCampaignsWithStats(whereClause: ReturnType<typeof sql>, now: Date) {
    const statusExpr = effectiveStatus(now)
    const result = await db.execute<RawCampaignWithStatsRow>(sql`
      WITH ledger_agg AS (
        SELECT
          l.voucher_id,
          COALESCE(SUM(l.units) FILTER (WHERE l.status = 'settled' AND l.units > 0), 0)::int AS settled_units,
          COALESCE(SUM(l.units) FILTER (WHERE l.status = 'released' AND l.units > 0), 0)::int AS released_units
        FROM ai_usage_ledger l
        JOIN user_vouchers target ON target.id=l.voucher_id
        JOIN marketing_campaigns c ON c.id=target.campaign_id
        WHERE ${whereClause}
        GROUP BY l.voucher_id
      ),
      voucher_agg AS (
        SELECT
          user_vouchers.campaign_id,
          COUNT(DISTINCT user_vouchers.user_id)::int AS granted_users,
          COUNT(DISTINCT CASE WHEN user_vouchers.activated_at IS NOT NULL THEN user_vouchers.user_id END)::int AS activated_users,
          COALESCE(SUM(user_vouchers.total_units), 0)::int AS granted_units,
          COALESCE(SUM(COALESCE(la.settled_units, 0)), 0)::int AS settled_units,
          COALESCE(SUM(COALESCE(la.released_units, 0)), 0)::int AS released_units,
          COUNT(DISTINCT CASE WHEN (${statusExpr}) = 'exhausted' THEN user_vouchers.user_id END)::int AS exhausted_users,
          COUNT(DISTINCT CASE WHEN (${statusExpr}) = 'expired' THEN user_vouchers.user_id END)::int AS expired_users
        FROM user_vouchers
        LEFT JOIN ledger_agg la ON la.voucher_id = user_vouchers.id
        WHERE user_vouchers.source_kind = 'campaign'
          AND user_vouchers.campaign_id IN (SELECT c.id FROM marketing_campaigns c WHERE ${whereClause})
        GROUP BY user_vouchers.campaign_id
      )
      SELECT
        c.id,
        c.code,
        c.name,
        c.description,
        c.status,
        c.target_tiers,
        c.pro_plans,
        c.target_short_ids,
        c.max_recipients,
        c.max_units,
        c.audience_type,
        c.trigger_event,
        c.activation_mode,
        c.campaign_starts_at,
        c.campaign_ends_at,
        c.reward_type,
        c.reward_payload,
        c.reward_validity_days,
        c.per_user_limit,
        c.anti_abuse_scope,
        c.published_at,
        c.created_by,
        c.created_at,
        c.updated_at,
        c.deleted_granted_users,
        (c.deleted_granted_users + COALESCE(va.granted_users, 0))::int AS granted_users,
        (c.deleted_activated_users + COALESCE(va.activated_users, 0))::int AS activated_users,
        (c.deleted_granted_units + COALESCE(va.granted_units, 0))::int AS total_granted_units,
        (c.deleted_settled_units + COALESCE(va.settled_units, 0))::int AS total_settled_units,
        (c.deleted_released_units + COALESCE(va.released_units, 0))::int AS total_released_units,
        (c.deleted_exhausted_users + COALESCE(va.exhausted_users, 0))::int AS exhausted_users,
        (c.deleted_expired_users + COALESCE(va.expired_users, 0))::int AS expired_users
      FROM marketing_campaigns c
      LEFT JOIN voucher_agg va ON va.campaign_id = c.id
      WHERE ${whereClause}
      ORDER BY c.created_at DESC, c.id DESC
    `)
    return result.rows.map(mapCampaignWithStatsRow)
  }

  async function findMonthlyRuleWithOperator(
    executor: Pick<Database, 'select'>,
    id: string,
  ): Promise<MonthlyRuleWithOperatorRow | undefined> {
    const [row] = await executor
      .select({
        id: monthlyQuotaRules.id,
        tier: monthlyQuotaRules.tier,
        effectivePeriodKey: monthlyQuotaRules.effectivePeriodKey,
        monthlyUnits: monthlyQuotaRules.monthlyUnits,
        status: monthlyQuotaRules.status,
        note: monthlyQuotaRules.note,
        createdBy: monthlyQuotaRules.createdBy,
        operatorName: adminUsers.displayName,
        createdAt: monthlyQuotaRules.createdAt,
        updatedAt: monthlyQuotaRules.updatedAt,
      })
      .from(monthlyQuotaRules)
      .leftJoin(adminUsers, eq(monthlyQuotaRules.createdBy, adminUsers.id))
      .where(eq(monthlyQuotaRules.id, id))
      .limit(1)
    if (!row) return undefined
    return {
      ...row,
      tier: row.tier as MonthlyRuleTier,
      status: row.status as MonthlyRuleStatus,
    }
  }

  return {
    async listCampaigns({ status, q, now }) {
      const conditions = [sql`TRUE`]
      if (status) conditions.push(sql`c.status = ${status}`)
      if (q) {
        const pattern = `%${escapeIlikePattern(q)}%`
        conditions.push(sql`(c.name ILIKE ${pattern} ESCAPE '\\' OR c.code ILIKE ${pattern} ESCAPE '\\')`)
      }
      return queryCampaignsWithStats(sql.join(conditions, sql` AND `), now)
    },

    async findCampaignById(id) {
      const [row] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, id)).limit(1)
      return row
    },

    async findCampaignWithStatsById(id, now) {
      const rows = await queryCampaignsWithStats(sql`c.id = ${id}`, now)
      return rows[0]
    },

    async grantRecipient(shortId, now) {
      const [user] = await db
        .select({ id: users.id, displayName: users.displayName })
        .from(users)
        .where(and(eq(users.shortId, shortId), eq(users.status, 'active')))
      if (!user) return null
      const policy = await getSubscriptionPolicy(db, user.id, now)
      return {
        displayName: user.displayName,
        tier: policy.isTrial
          ? '试用'
          : policy.tier === 'free'
            ? '免费'
            : policy.productId?.endsWith('.yearly')
              ? 'Pro 年卡'
              : 'Pro 月卡',
      }
    },
    async grantCampaign(input) {
      return db.transaction(async (tx) => {
        const [user] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.shortId, input.shortId), eq(users.status, 'active')))
          .for('update')
        if (!user) return undefined
        const [previous] = await tx
          .select({ id: userVouchers.id })
          .from(userVouchers)
          .where(
            and(
              eq(userVouchers.userId, user.id),
              eq(userVouchers.campaignId, input.campaignId),
              eq(userVouchers.grantEventKey, input.requestId),
              eq(userVouchers.grantedBy, input.adminId),
            ),
          )
        if (previous) return previous.id
        const result = await marketingService.onEventInTx(tx, {
          ...input,
          userId: user.id,
          event: 'admin_grant',
          eventKey: input.requestId,
        })
        return result.voucherId
      })
    },
    async createCampaign(values) {
      try {
        const [created] = await db.insert(marketingCampaigns).values(values).returning()
        if (!created) throw new Error('营销活动写入失败')
        return created
      } catch (error) {
        if (isUniqueViolation(error)) throw new CampaignCodeConflictError()
        throw error
      }
    },

    async updateCampaign(id, patch, existing) {
      try {
        const [updated] = await db
          .update(marketingCampaigns)
          .set(patch)
          .where(
            and(
              eq(marketingCampaigns.id, id),
              eq(marketingCampaigns.status, existing.status),
              sql`date_trunc('milliseconds',${marketingCampaigns.updatedAt})=${existing.updatedAt}`,
            ),
          )
          .returning()
        return updated
      } catch (error) {
        if (isUniqueViolation(error)) throw new CampaignCodeConflictError()
        throw error
      }
    },

    async listCampaignVouchers({ campaignId, page, pageSize, status, q, now }) {
      const statusExpr = effectiveStatus(now)
      const statusClause = status ? sql`(${statusExpr}) = ${status}` : sql`TRUE`
      const searchPattern = q ? `%${escapeIlikePattern(q)}%` : null
      const searchClause = searchPattern
        ? sql`(u.short_id = ${q} OR u.display_name ILIKE ${searchPattern} ESCAPE '\\')`
        : sql`TRUE`
      const offset = (page - 1) * pageSize

      const [countResult, itemsResult] = await Promise.all([
        db.execute<{ total: number }>(sql`
          SELECT COUNT(*)::int AS total
          FROM user_vouchers
          INNER JOIN users u ON u.id = user_vouchers.user_id AND u.status = 'active'
          WHERE user_vouchers.source_kind = 'campaign'
            AND user_vouchers.campaign_id = ${campaignId}
            AND ${statusClause}
            AND ${searchClause}
        `),
        db.execute<{
          id: string
          user_id: string
          user_short_id: string
          display_name: string
          effective_status: string
          total_units: number
          used_units: number
          reserved_units: number
          succeeded_count: number
          failed_count: number
          granted_at: Date | string
          activated_at: Date | string | null
          expires_at: Date | string | null
        }>(sql`
          WITH ledger_agg AS (
            SELECT
              l.voucher_id,
              COUNT(*) FILTER (WHERE l.status = 'settled' AND l.units > 0)::int AS succeeded_count,
              COUNT(*) FILTER (WHERE l.status = 'released' AND l.units > 0)::int AS failed_count
            FROM ai_usage_ledger l
            JOIN user_vouchers target ON target.id=l.voucher_id AND target.campaign_id=${campaignId}
            WHERE l.voucher_id IS NOT NULL
            GROUP BY l.voucher_id
          )
          SELECT
            user_vouchers.id,
            user_vouchers.user_id,
            u.short_id AS user_short_id,
            u.display_name,
            (${statusExpr})::text AS effective_status,
            user_vouchers.total_units,
            user_vouchers.used_units,
            user_vouchers.reserved_units,
            COALESCE(la.succeeded_count, 0)::int AS succeeded_count,
            COALESCE(la.failed_count, 0)::int AS failed_count,
            user_vouchers.granted_at,
            user_vouchers.activated_at,
            user_vouchers.expires_at
          FROM user_vouchers
          INNER JOIN users u ON u.id = user_vouchers.user_id AND u.status = 'active'
          LEFT JOIN ledger_agg la ON la.voucher_id = user_vouchers.id
          WHERE user_vouchers.source_kind = 'campaign'
            AND user_vouchers.campaign_id = ${campaignId}
            AND ${statusClause}
            AND ${searchClause}
          ORDER BY user_vouchers.granted_at DESC, user_vouchers.id DESC
          LIMIT ${pageSize}
          OFFSET ${offset}
        `),
      ])

      return {
        total: Number(countResult.rows[0]?.total ?? 0),
        items: itemsResult.rows.map((row) => ({
          id: row.id,
          userId: row.user_id,
          userShortId: row.user_short_id,
          displayName: row.display_name,
          status: row.effective_status as VoucherEffectiveStatus,
          totalUnits: Number(row.total_units),
          usedUnits: Number(row.used_units),
          reservedUnits: Number(row.reserved_units),
          succeededCount: Number(row.succeeded_count),
          failedCount: Number(row.failed_count),
          grantedAt: toDate(row.granted_at),
          activatedAt: toNullableDate(row.activated_at),
          expiresAt: toNullableDate(row.expires_at),
        })),
      }
    },

    async listMonthlyRules() {
      const rows = await db
        .select({
          id: monthlyQuotaRules.id,
          tier: monthlyQuotaRules.tier,
          effectivePeriodKey: monthlyQuotaRules.effectivePeriodKey,
          monthlyUnits: monthlyQuotaRules.monthlyUnits,
          status: monthlyQuotaRules.status,
          note: monthlyQuotaRules.note,
          createdBy: monthlyQuotaRules.createdBy,
          operatorName: adminUsers.displayName,
          createdAt: monthlyQuotaRules.createdAt,
          updatedAt: monthlyQuotaRules.updatedAt,
        })
        .from(monthlyQuotaRules)
        .leftJoin(adminUsers, eq(monthlyQuotaRules.createdBy, adminUsers.id))
        .where(eq(monthlyQuotaRules.tier, 'free'))
        .orderBy(desc(monthlyQuotaRules.createdAt), desc(monthlyQuotaRules.id))

      return rows.map((row) => ({
        ...row,
        tier: row.tier as MonthlyRuleTier,
        status: row.status as MonthlyRuleStatus,
      }))
    },

    async listEntitlementVouchers({ sourceKind, periodKey, page, pageSize, status, q, now }) {
      const statusExpr = effectiveStatus(now)
      const statusClause = status ? sql`(${statusExpr}) = ${status}` : sql`TRUE`
      const periodClause =
        sourceKind === 'monthly_reset' && periodKey
          ? sql`user_vouchers.period_key = ${periodKey} AND user_vouchers.tier_scope = 'free'`
          : sourceKind === 'monthly_reset'
            ? sql`user_vouchers.tier_scope = 'free'`
            : sql`TRUE`
      const targetPeriodClause =
        sourceKind === 'monthly_reset' && periodKey
          ? sql`target.period_key = ${periodKey} AND target.tier_scope = 'free'`
          : sourceKind === 'monthly_reset'
            ? sql`target.tier_scope = 'free'`
            : sql`TRUE`
      const searchPattern = q ? `%${escapeIlikePattern(q)}%` : null
      const searchClause = searchPattern
        ? sql`(u.short_id = ${q} OR u.display_name ILIKE ${searchPattern} ESCAPE '\\')`
        : sql`TRUE`
      const offset = (page - 1) * pageSize

      const [summaryResult, countResult, itemsResult] = await Promise.all([
        db.execute<{
          granted_users: number
          activated_users: number
          total_granted_units: number
          total_settled_units: number
          total_released_units: number
          exhausted_users: number
          expired_users: number
        }>(sql`
          WITH ledger_agg AS (
            SELECT
              l.voucher_id,
              COALESCE(SUM(l.units) FILTER (WHERE l.status = 'settled' AND l.units > 0), 0)::int AS settled_units,
              COALESCE(SUM(l.units) FILTER (WHERE l.status = 'released' AND l.units > 0), 0)::int AS released_units
            FROM ai_usage_ledger l
            JOIN user_vouchers target
              ON target.id = l.voucher_id
              AND target.source_kind = ${sourceKind}
              AND ${targetPeriodClause}
            WHERE l.voucher_id IS NOT NULL
            GROUP BY l.voucher_id
          )
          SELECT
            COUNT(DISTINCT user_vouchers.user_id)::int AS granted_users,
            COUNT(DISTINCT CASE WHEN user_vouchers.activated_at IS NOT NULL THEN user_vouchers.user_id END)::int AS activated_users,
            COALESCE(SUM(user_vouchers.total_units), 0)::int AS total_granted_units,
            COALESCE(SUM(COALESCE(la.settled_units, 0)), 0)::int AS total_settled_units,
            COALESCE(SUM(COALESCE(la.released_units, 0)), 0)::int AS total_released_units,
            COUNT(DISTINCT CASE WHEN (${statusExpr}) = 'exhausted' THEN user_vouchers.user_id END)::int AS exhausted_users,
            COUNT(DISTINCT CASE WHEN (${statusExpr}) = 'expired' THEN user_vouchers.user_id END)::int AS expired_users
          FROM user_vouchers
          INNER JOIN users u ON u.id = user_vouchers.user_id AND u.status = 'active'
          LEFT JOIN ledger_agg la ON la.voucher_id = user_vouchers.id
          WHERE user_vouchers.source_kind = ${sourceKind}
            AND ${periodClause}
        `),
        db.execute<{ total: number }>(sql`
          SELECT COUNT(*)::int AS total
          FROM user_vouchers
          INNER JOIN users u ON u.id = user_vouchers.user_id AND u.status = 'active'
          WHERE user_vouchers.source_kind = ${sourceKind}
            AND ${periodClause}
            AND ${statusClause}
            AND ${searchClause}
        `),
        db.execute<{
          id: string
          user_id: string
          user_short_id: string
          display_name: string
          effective_status: string
          total_units: number
          used_units: number
          reserved_units: number
          succeeded_count: number
          failed_count: number
          granted_at: Date | string
          activated_at: Date | string | null
          expires_at: Date | string | null
        }>(sql`
          WITH ledger_agg AS (
            SELECT
              l.voucher_id,
              COUNT(*) FILTER (WHERE l.status = 'settled' AND l.units > 0)::int AS succeeded_count,
              COUNT(*) FILTER (WHERE l.status = 'released' AND l.units > 0)::int AS failed_count
            FROM ai_usage_ledger l
            JOIN user_vouchers target
              ON target.id = l.voucher_id
              AND target.source_kind = ${sourceKind}
              AND ${targetPeriodClause}
            WHERE l.voucher_id IS NOT NULL
            GROUP BY l.voucher_id
          )
          SELECT
            user_vouchers.id,
            user_vouchers.user_id,
            u.short_id AS user_short_id,
            u.display_name,
            (${statusExpr})::text AS effective_status,
            user_vouchers.total_units,
            user_vouchers.used_units,
            user_vouchers.reserved_units,
            COALESCE(la.succeeded_count, 0)::int AS succeeded_count,
            COALESCE(la.failed_count, 0)::int AS failed_count,
            user_vouchers.granted_at,
            user_vouchers.activated_at,
            user_vouchers.expires_at
          FROM user_vouchers
          INNER JOIN users u ON u.id = user_vouchers.user_id AND u.status = 'active'
          LEFT JOIN ledger_agg la ON la.voucher_id = user_vouchers.id
          WHERE user_vouchers.source_kind = ${sourceKind}
            AND ${periodClause}
            AND ${statusClause}
            AND ${searchClause}
          ORDER BY user_vouchers.granted_at DESC, user_vouchers.id DESC
          LIMIT ${pageSize}
          OFFSET ${offset}
        `),
      ])

      const s = summaryResult.rows[0]
      return {
        summary: {
          grantedUsers: Number(s?.granted_users ?? 0),
          activatedUsers: Number(s?.activated_users ?? 0),
          totalGrantedUnits: Number(s?.total_granted_units ?? 0),
          totalSettledUnits: Number(s?.total_settled_units ?? 0),
          totalReleasedUnits: Number(s?.total_released_units ?? 0),
          exhaustedUsers: Number(s?.exhausted_users ?? 0),
          expiredUsers: Number(s?.expired_users ?? 0),
        },
        total: Number(countResult.rows[0]?.total ?? 0),
        items: itemsResult.rows.map((row) => ({
          id: row.id,
          userId: row.user_id,
          userShortId: row.user_short_id,
          displayName: row.display_name,
          status: row.effective_status as VoucherEffectiveStatus,
          totalUnits: Number(row.total_units),
          usedUnits: Number(row.used_units),
          reservedUnits: Number(row.reserved_units),
          succeededCount: Number(row.succeeded_count),
          failedCount: Number(row.failed_count),
          grantedAt: toDate(row.granted_at),
          activatedAt: toNullableDate(row.activated_at),
          expiresAt: toNullableDate(row.expires_at),
        })),
      }
    },

    async queryMonthlyPeriodStats(periodKey) {
      const result = await db.execute<{
        tier: string
        activated_users: number
        total_granted_units: number
        total_used_units: number
      }>(sql`
        WITH ledger_agg AS (
          SELECT
            l.voucher_id,
            COALESCE(SUM(l.units) FILTER (WHERE l.status = 'settled' AND l.units > 0), 0)::int AS settled_units
          FROM ai_usage_ledger l
          JOIN user_vouchers target ON target.id=l.voucher_id AND target.period_key=${periodKey}
          WHERE l.voucher_id IS NOT NULL
          GROUP BY l.voucher_id
        )
        SELECT
          user_vouchers.tier_scope AS tier,
          COUNT(DISTINCT CASE WHEN user_vouchers.activated_at IS NOT NULL THEN user_vouchers.user_id END)::int AS activated_users,
          COALESCE(SUM(user_vouchers.total_units), 0)::int AS total_granted_units,
          COALESCE(SUM(COALESCE(la.settled_units, 0)), 0)::int AS total_used_units
        FROM user_vouchers
        LEFT JOIN ledger_agg la ON la.voucher_id = user_vouchers.id
        WHERE user_vouchers.source_kind = 'monthly_reset'
          AND user_vouchers.period_key = ${periodKey}
          AND user_vouchers.tier_scope='free'
        GROUP BY user_vouchers.tier_scope
      `)

      return result.rows.map((row) => ({
        tier: row.tier as MonthlyRuleTier,
        activatedUsers: Number(row.activated_users),
        totalGrantedUnits: Number(row.total_granted_units),
        totalUsedUnits: Number(row.total_used_units),
      }))
    },

    async scheduleMonthlyRule({
      validateScheduleAfterLock,
      tier,
      effectivePeriodKey,
      monthlyUnits,
      note,
      adminId,
      now,
    }) {
      return db.transaction(async (tx) => {
        const lockKey = `${tier}:${effectivePeriodKey}`
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('monthly_quota_rule'), hashtext(${lockKey}))`)
        validateScheduleAfterLock(effectivePeriodKey)

        await tx
          .update(monthlyQuotaRules)
          .set({ status: 'superseded', updatedAt: now })
          .where(
            and(
              eq(monthlyQuotaRules.tier, tier),
              eq(monthlyQuotaRules.effectivePeriodKey, effectivePeriodKey),
              eq(monthlyQuotaRules.status, 'scheduled'),
            ),
          )

        const [inserted] = await tx
          .insert(monthlyQuotaRules)
          .values({
            tier,
            effectivePeriodKey,
            monthlyUnits,
            status: 'scheduled',
            note,
            createdBy: adminId,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: monthlyQuotaRules.id })

        if (!inserted) throw new Error('月度重置规则写入失败')
        const record = await findMonthlyRuleWithOperator(tx, inserted.id)
        if (!record) throw new Error('月度重置规则回读失败')
        return record
      })
    },

    async cancelScheduledMonthlyRule({ validateScheduleAfterLock, tier, effectivePeriodKey, now }) {
      return db.transaction(async (tx) => {
        const lockKey = `${tier}:${effectivePeriodKey}`
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('monthly_quota_rule'), hashtext(${lockKey}))`)
        validateScheduleAfterLock(effectivePeriodKey)

        const [cancelled] = await tx
          .update(monthlyQuotaRules)
          .set({ status: 'cancelled', updatedAt: now })
          .where(
            and(
              eq(monthlyQuotaRules.tier, tier),
              eq(monthlyQuotaRules.effectivePeriodKey, effectivePeriodKey),
              eq(monthlyQuotaRules.status, 'scheduled'),
            ),
          )
          .returning({ id: monthlyQuotaRules.id })

        if (!cancelled) return undefined
        return findMonthlyRuleWithOperator(tx, cancelled.id)
      })
    },
  }
}
