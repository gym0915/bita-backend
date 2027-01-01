/**
 * [INPUT]: 使用月度额度规则、订阅配置和账号订阅快照。
 * [OUTPUT]: 解析订阅策略，按试用交易、订阅周期和免费规则计算权益。
 * [POS]: 交易同步、权益查询与任务预占共用同一档位判定。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { env, getBillingConfig } from '../config.js'
import { AppError } from '../lib/errors.js'
import { computeQuotaIdentityHash, resolveQuotaFingerprintSecret } from '../lib/quota-fingerprint.js'
import { selectEntitlementVersion, subscriptionCycle } from '../lib/subscription-cycle.js'
import { formatShanghaiPeriodKey } from '../lib/usage-config.js'
import { initialTerms, readProductTerms, readSubscriptions } from '../repositories/entitlement-repository.js'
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
  const row = rows.find(
    ({ subscription: s, purchaseDate }) =>
      s &&
      (!purchaseDate || purchaseDate <= now) &&
      !s.revokedAt &&
      ((s.status === 'active' && s.expiresAt > now) ||
        (s.status === 'grace_period' && (s.gracePeriodExpiresAt ?? s.expiresAt) > now)),
  )
  const current = row?.subscription
  const stored = current ? await readProductTerms(db, current.environment, current.productId) : []
  const version = selectEntitlementVersion(
    row?.purchaseDate ?? now,
    stored.length
      ? stored
      : [{ version: 'v1', from: new Date(0), until: null, ...initialTerms(current?.productId ?? '') }],
  )
  const pro = !!current
  const isTrial = current?.isTrial ?? false
  const historical = account.subscription?.status ?? 'none'
  const tier = pro ? ('pro' as const) : ('free' as const)
  const enabled = c.FREE_AI_ENABLED
  return {
    subscription: current
      ? {
          ...current,
          version: version.version,
          cycle: version.cycle,
          totalUnits: isTrial ? version.trialQuota : version.paidQuota,
          purchaseDate: row?.purchaseDate ?? null,
        }
      : null,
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
      trialAiQuota: version.trialQuota,
      maxActiveRecipeJobs: pro ? version.maxJobs : c.FREE_MAX_ACTIVE_RECIPE_JOBS,
      maxRecipeSelectionCount: pro ? version.maxSelection : c.FREE_MAX_RECIPE_SELECTION,
      maxMealPhotoBurstCount: pro ? version.maxBurst : c.FREE_MAX_MEAL_PHOTO_BURST,
      freeMealEditBonusPerMeal: !pro && enabled ? c.FREE_MEAL_EDIT_BONUS_PER_MEAL : 0,
      proDailyMealEditSoftLimit: pro ? version.dailyEdits : null,
    },
    features: {
      nutritionStatsScope: pro ? version.nutritionStatsScope : 'today_only',
      plateSkins: pro ? version.plateSkins : 'basic',
    },
  }
}

export async function getEntitlements(db: Parameters<typeof readSubscriptions>[0], userId: string, now = new Date()) {
  const { subscription, ...policy } = await getSubscriptionPolicy(db, userId, now)
  const monthlyAiQuota = subscription
    ? subscription.totalUnits
    : policy.freeAiEnabled
      ? (await resolveMonthlyRule(db, 'free', formatShanghaiPeriodKey(now))).monthlyUnits
      : 0
  return { ...policy, limits: { ...policy.limits, monthlyAiQuota, firstMonthBonusQuota: 0 } }
}

export function subscriptionPack(policy: Awaited<ReturnType<typeof getSubscriptionPolicy>>, now: Date) {
  const s = policy.subscription
  if (!s) return null
  const yearly = !s.isTrial && s.cycle === 'yearly'
  const { index, end } = subscriptionCycle(s.purchaseDate, s.expiresAt, yearly, now)
  const expiresAt =
    s.status === 'grace_period' && s.gracePeriodExpiresAt && +end === +s.expiresAt ? s.gracePeriodExpiresAt : end
  const settings = env()
  const secret = resolveQuotaFingerprintSecret({
    quotaFingerprintSecret: settings.QUOTA_FINGERPRINT_SECRET,
    jwtSecret: settings.JWT_SECRET,
  })
  const sourceKind = s.isTrial ? 'trial' : 'pro_subscription_cycle'
  const subscriptionCycleKey = computeQuotaIdentityHash(
    'subscription:v1',
    JSON.stringify([s.environment, s.productId, sourceKind, s.latestTransactionId, index]),
    secret,
  )
  return { sourceKind, subscriptionCycleKey, expiresAt, totalUnits: s.totalUnits }
}
