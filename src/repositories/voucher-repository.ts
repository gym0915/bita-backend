/**
 * [INPUT]: 使用月度规则、额度包、活动和免费结转记录。
 * [OUTPUT]: 查询有效规则、派生券状态，按到期时间读取额度包并物化免费月包及订阅包。
 * [POS]: 为权益、额度、运营统计和注销归档提供统一口径。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, desc, eq, inArray, isNotNull, lte, or, sql } from 'drizzle-orm'
import {
  userQuotaAdjustments as adjustments,
  marketingCampaigns,
  monthlyQuotaRules as rules,
  userVouchers as v,
} from '../db/schema.js'
import type { AiUsageTier } from '../schemas/usage.js'
import type { UsageDb } from './usage-repository.js'

export function effectiveStatus(now: Date) {
  return sql<string>`case when ${v.status} <> 'active' then ${v.status}
 when ${v.usedUnits} >= ${v.totalUnits} and ${v.reservedUnits}=0 then 'exhausted'
 when ${v.expiresAt} <= ${now} then 'expired' else 'active' end`
}

export async function resolveMonthlyRule(db: Pick<UsageDb, 'select'>, tier: AiUsageTier, periodKey: string) {
  const [rule] = await db
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.tier, tier),
        inArray(rules.status, ['active', 'scheduled']),
        lte(rules.effectivePeriodKey, periodKey),
      ),
    )
    .orderBy(desc(rules.effectivePeriodKey))
    .limit(1)
  if (!rule) throw new Error('缺少月度额度规则')
  return rule
}

type SubscriptionPack = { sourceKind: string; subscriptionCycleKey: string; expiresAt: Date; totalUnits: number }

export async function readPacks(
  db: UsageDb,
  userId: string,
  periodKey: string,
  now: Date,
  cycle: SubscriptionPack | null,
) {
  const expiry = cycle
    ? sql`case when ${v.subscriptionCycleKey}=${cycle.subscriptionCycleKey} then ${cycle.expiresAt}::timestamptz else ${v.expiresAt} end`
    : v.expiresAt
  return db
    .select({ pack: v, campaignName: marketingCampaigns.name })
    .from(v)
    .leftJoin(marketingCampaigns, eq(v.campaignId, marketingCampaigns.id))
    .where(
      and(
        eq(v.userId, userId),
        eq(v.rewardType, 'ai_quota_pack'),
        or(
          cycle
            ? eq(v.subscriptionCycleKey, cycle.subscriptionCycleKey)
            : and(eq(v.sourceKind, 'monthly_reset'), eq(v.periodKey, periodKey), eq(v.tierScope, 'free')),
          and(eq(v.sourceKind, 'campaign'), isNotNull(v.activatedAt), eq(effectiveStatus(now), 'active')),
        ),
      ),
    )
    .orderBy(sql`${expiry} asc nulls last`, v.grantedAt, v.id)
}

export async function createBasePack(
  db: UsageDb,
  userId: string,
  cycle: SubscriptionPack | null,
  periodKey: string,
  resetsAt: string,
  now: Date,
) {
  if (cycle) {
    await db
      .insert(v)
      .values({ ...cycle, userId, tierScope: 'pro', status: 'active', grantedAt: now, activatedAt: now })
      .onConflictDoNothing()
    return
  }
  const rule = await resolveMonthlyRule(db, 'free', periodKey)
  const [row] = await db
    .select({ units: sql<number>`coalesce(sum(${adjustments.units}),0)::int` })
    .from(adjustments)
    .where(
      and(
        eq(adjustments.userId, userId),
        eq(adjustments.kind, 'carryover_free_usage'),
        eq(adjustments.periodKey, periodKey),
      ),
    )
  const usedUnits = Math.min(rule.monthlyUnits, row.units)
  await db
    .insert(v)
    .values({
      userId,
      sourceKind: 'monthly_reset',
      monthlyRuleId: rule.id,
      tierScope: 'free',
      periodKey,
      status: 'active',
      totalUnits: rule.monthlyUnits,
      usedUnits,
      grantedAt: now,
      activatedAt: now,
      expiresAt: new Date(resetsAt),
    })
    .onConflictDoNothing()
}
