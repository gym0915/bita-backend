/**
 * [INPUT]: 使用月度额度规则、订阅配置和账号订阅快照。
 * [OUTPUT]: 解析订阅策略，公开权益快照附带当月规则。
 * [POS]: 交易同步、权益查询与任务预占共用同一档位判定。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { getBillingConfig } from '../config.js'
import { AppError } from '../lib/errors.js'
import { formatShanghaiPeriodKey } from '../lib/usage-config.js'
import { readSubscriptions } from '../repositories/entitlement-repository.js'
import { resolveMonthlyRule } from '../repositories/voucher-repository.js'

export type EntitlementSnapshot = Awaited<ReturnType<typeof getEntitlements>>
export async function getSubscriptionPolicy(
  db: Parameters<typeof readSubscriptions>[0],
  userId: string,
  now = new Date(),
) {
  const c = getBillingConfig()
  const rows = await readSubscriptions(db, userId, c.APPLE_BILLING_ENVIRONMENT)
  const account = rows[0]
  if (!account) throw new AppError('SESSION_REVOKED')
  const current = rows.find(
    ({ subscription: s }) =>
      s &&
      !s.revokedAt &&
      ((s.status === 'active' && s.expiresAt > now) ||
        (s.status === 'grace_period' && (s.gracePeriodExpiresAt ?? s.expiresAt) > now)),
  )?.subscription
  const pro = !!current
  const isTrial = current?.isTrial ?? false
  const historical = account.subscription?.status ?? 'none'
  const tier = pro ? ('pro' as const) : ('free' as const)
  const enabled = c.FREE_AI_ENABLED
  return {
    tier,
    isTrial,
    freeAiEnabled: enabled,
    appAccountToken: account.appAccountToken,
    status: current?.status ?? (['active', 'grace_period'].includes(historical) ? 'expired' : historical),
    productId: current?.productId ?? null,
    environment: current?.environment ?? null,
    expiresAt: current?.expiresAt.toISOString() ?? null,
    gracePeriodExpiresAt: current?.gracePeriodExpiresAt?.toISOString() ?? null,
    autoRenewStatus: current?.autoRenewStatus ?? false,
    limits: {
      maxActiveRecipeJobs: pro ? c.PRO_MAX_ACTIVE_RECIPE_JOBS : c.FREE_MAX_ACTIVE_RECIPE_JOBS,
      maxRecipeSelectionCount: pro ? c.PRO_MAX_RECIPE_SELECTION : c.FREE_MAX_RECIPE_SELECTION,
      maxMealPhotoBurstCount: pro ? c.PRO_MAX_MEAL_PHOTO_BURST : c.FREE_MAX_MEAL_PHOTO_BURST,
      freeMealEditBonusPerMeal: !pro && enabled ? c.FREE_MEAL_EDIT_BONUS_PER_MEAL : 0,
      proDailyMealEditSoftLimit: pro ? c.PRO_DAILY_MEAL_EDIT_SOFT_LIMIT : null,
    },
    features: { nutritionStatsScope: pro ? 'full_history' : 'today_only', plateSkins: pro ? 'all' : 'basic' },
  }
}

export async function getEntitlements(db: Parameters<typeof readSubscriptions>[0], userId: string, now = new Date()) {
  const policy = await getSubscriptionPolicy(db, userId, now)
  const monthlyAiQuota =
    policy.tier === 'pro' || policy.freeAiEnabled
      ? (await resolveMonthlyRule(db, policy.tier, formatShanghaiPeriodKey(now))).monthlyUnits
      : 0
  return { ...policy, limits: { ...policy.limits, monthlyAiQuota, firstMonthBonusQuota: 0 } }
}
