/**
 * [INPUT]: 依赖订阅周期、额度配置与时间窗口、权益服务、额度包与账本仓储与统一业务错误契约。
 * [OUTPUT]: 提供 GET /api/v1/usage 额度快照、差异化入谱并发判定、任务预占前置校验与账本预占/结算/释放能力。
 * [POS]: 全系统唯一的 AI 额度与入谱并发策略真源，供 usage 路由、任务提交、分诊确认、Worker 与超时收口复用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getBillingConfig } from '../config.js'
import type { createDatabase } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { getShanghaiWindow, getUsageConfig } from '../lib/usage-config.js'
import { lockUserForSync } from '../repositories/sync-account-lock.js'
import {
  countActiveRecipeJobs,
  countFreeMealEditsForMeal,
  countGlobalDailyAiInvocations,
  countProDailyMealEdits,
  insertUsageReservation,
  releaseUsageLedger,
  settleUsageLedger,
  type UsageDb,
} from '../repositories/usage-repository.js'
import { createBasePack, readPacks } from '../repositories/voucher-repository.js'
import type { AiJobType } from '../schemas/jobs.js'
import type { AiUsageReleaseReason, AiUsageTier, UsageSnapshot } from '../schemas/usage.js'
import { getSubscriptionPolicy, subscriptionPack } from './entitlement-service.js'

type SubscriptionPolicy = Awaited<ReturnType<typeof getSubscriptionPolicy>>
type Database = ReturnType<typeof createDatabase>['db']

export type JobPolicyContext = {
  entitlements: SubscriptionPolicy
  window: ReturnType<typeof getShanghaiWindow>
  now: Date
}

export type PreparedUsageReservation = {
  userId: string
  jobType: AiJobType
  targetMealId: string | null
  periodKey: string
  dayKey: string
  tier: AiUsageTier
} & ({ units: 0; voucherId: null } | { units: 1; voucherId: string })

// =============================================================================
// 额度计算与快照查询
// =============================================================================

async function quota(db: UsageDb, userId: string, entitlements: SubscriptionPolicy, now: Date, materialize: boolean) {
  const { tier } = entitlements
  const { periodKey, resetsAt } = getShanghaiWindow(now)
  const disabled = tier === 'free' && !entitlements.freeAiEnabled
  const cycle = subscriptionPack(entitlements, now)
  const load = () => readPacks(db, userId, periodKey, now, cycle)
  let rows = disabled ? [] : await load()
  if (!disabled && !rows.some(({ pack }) => pack.sourceKind !== 'campaign')) {
    if (!materialize) return null
    await createBasePack(db, userId, cycle, periodKey, resetsAt, now)
    rows = await load()
  }
  let baseRemaining = 0,
    bonusRemaining = 0,
    baseLimit = 0,
    bonusLimit = 0,
    used = 0,
    reserved = 0
  let voucherId: string | null = null
  const vouchers: UsageSnapshot['vouchers'] = []
  for (const { pack, campaignName } of rows) {
    const { totalUnits, usedUnits, reservedUnits, id } = pack
    const expiresAt = pack.subscriptionCycleKey && cycle ? cycle.expiresAt : pack.expiresAt
    const remainingUnits = totalUnits - usedUnits - reservedUnits
    if (pack.status === 'active' && pack.activatedAt && (!expiresAt || expiresAt > now) && remainingUnits > 0) {
      voucherId ??= id
      if (pack.sourceKind === 'campaign') bonusRemaining += remainingUnits
      else baseRemaining += remainingUnits
      if (campaignName)
        vouchers.push({
          id,
          campaignName,
          totalUnits,
          usedUnits,
          remainingUnits,
          expiresAt: expiresAt?.toISOString() ?? null,
        })
    }
    if (pack.sourceKind !== 'campaign') baseLimit = totalUnits
    else bonusLimit += totalUnits
    used += usedUnits
    reserved += reservedUnits
  }
  const limit = baseLimit + bonusLimit
  return {
    baseLimit,
    bonusLimit,
    limit,
    used,
    reserved,
    remaining: baseRemaining + bonusRemaining,
    baseRemaining,
    bonusRemaining,
    resetsAt: cycle?.expiresAt.toISOString() ?? resetsAt,
    vouchers,
    voucherId,
  }
}

export async function getUsageSnapshot(db: Database, userId: string, now = new Date()): Promise<UsageSnapshot> {
  const existing = await db.transaction((tx) => readUsage(tx, userId, now, false), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  })
  if (existing) return existing
  return db.transaction(
    async (tx) => {
      await lockUserForSync(tx, userId)
      const result = await readUsage(tx, userId, now, true)
      if (!result) throw new Error('基础额度包创建失败')
      return result
    },
    { isolationLevel: 'read committed' },
  )
}

async function readUsage(db: UsageDb, userId: string, now: Date, materialize: boolean): Promise<UsageSnapshot | null> {
  const entitlements = await getSubscriptionPolicy(db, userId, now)
  const window = getShanghaiWindow(now)
  const result = await quota(db, userId, entitlements, now, materialize)
  if (!result) return null
  const { used, reserved, remaining, limit, baseLimit, bonusLimit, vouchers } = result
  const activeRecipeJobs = await countActiveRecipeJobs(db, userId)
  const mealEditDailyUsed = entitlements.tier === 'pro' ? await countProDailyMealEdits(db, userId, window.dayKey) : 0
  return {
    vouchers,
    tier: entitlements.tier,
    quotaTier: entitlements.isTrial ? 'trial' : entitlements.tier,
    baseRemaining: result.baseRemaining,
    bonusRemaining: result.bonusRemaining,
    gracePeriodExpiresAt: entitlements.gracePeriodExpiresAt,
    isTrial: entitlements.isTrial,
    freeAiEnabled: entitlements.freeAiEnabled,
    periodKey: window.periodKey,
    used,
    reserved,
    remaining,
    limit,
    baseLimit,
    bonusLimit,
    resetsAt: result.resetsAt,
    activeRecipeJobs,
    maxActiveRecipeJobs: entitlements.limits.maxActiveRecipeJobs,
    mealEditDailyUsed: entitlements.tier === 'pro' ? mealEditDailyUsed : 0,
    mealEditDailyLimit: entitlements.tier === 'pro' ? entitlements.limits.proDailyMealEditSoftLimit : null,
  }
}

// =============================================================================
// 差异化入谱并发策略
// =============================================================================

export async function resolveRecipeConcurrencyPolicy(db: UsageDb, userId: string, now = new Date()) {
  const entitlements = await getSubscriptionPolicy(db, userId, now)
  return {
    tier: entitlements.tier,
    maxActiveRecipeJobs: entitlements.limits.maxActiveRecipeJobs,
    maxRecipeSelectionCount: entitlements.limits.maxRecipeSelectionCount,
  }
}

export function throwRecipeConcurrencyLimit(tier: AiUsageTier, details?: Record<string, unknown>): never {
  if (tier === 'free') {
    throw new AppError('FREE_CONCURRENCY_LIMIT', undefined, details, { upgradeRequired: true })
  }
  throw new AppError('SUBSCRIBER_CONCURRENCY_LIMIT', undefined, details, { upgradeRequired: false })
}

// =============================================================================
// 任务提交前置策略、软上限与月度额度校验
// =============================================================================

function isBillableAiJob(jobType: AiJobType): boolean {
  return jobType !== 'plating_recognition'
}

export async function evaluateJobPolicyContext(
  tx: UsageDb,
  {
    userId,
    jobType,
    now = new Date(),
  }: {
    userId: string
    jobType: AiJobType
    now?: Date
  },
): Promise<JobPolicyContext> {
  const entitlements = await getSubscriptionPolicy(tx, userId, now)
  const window = getShanghaiWindow(now)
  const usageConfig = getUsageConfig()

  // 1. 免费版 AI 总开关校验
  if (isBillableAiJob(jobType) && entitlements.tier === 'free' && !entitlements.freeAiEnabled) {
    throw new AppError('FREE_AI_DISABLED', undefined, undefined, {
      tier: 'free',
      upgradeRequired: true,
    })
  }

  // 2. 全局每日安全预算护栏（沿用 prompt_invocations 统计）
  if (usageConfig.globalDailyAiJobLimit !== null) {
    const todayInvocations = await countGlobalDailyAiInvocations(tx, window.dayStart, window.dayEnd)
    if (todayInvocations >= usageConfig.globalDailyAiJobLimit) {
      throw new AppError('AI_DAILY_BUDGET_EXCEEDED')
    }
  }

  return { entitlements, window, now }
}

function throwQuotaExceeded({
  tier,
  isTrial,
  used,
  reserved,
  limit,
  resetsAt,
}: {
  tier: AiUsageTier
  isTrial: boolean
  used: number
  reserved: number
  limit: number
  resetsAt: string
}): never {
  throw new AppError('QUOTA_EXCEEDED', undefined, undefined, {
    tier,
    isTrial,
    used,
    reserved,
    limit,
    resetsAt,
    upgradeRequired: tier === 'free',
  })
}

export async function prepareUsageReservation(
  tx: UsageDb,
  {
    context,
    userId,
    jobType,
    targetMealId = null,
  }: {
    context: JobPolicyContext
    userId: string
    jobType: AiJobType
    targetMealId?: string | null
  },
): Promise<PreparedUsageReservation> {
  const { entitlements, window, now } = context
  const baseReservation = {
    voucherId: null,
    userId,
    jobType,
    targetMealId,
    periodKey: window.periodKey,
    dayKey: window.dayKey,
    tier: entitlements.tier,
  }

  // 摆盘定位附属步骤恒定消耗 0 单位
  if (jobType === 'plating_recognition') {
    return { ...baseReservation, units: 0 }
  }

  // Pro 语音修改不消耗月池，但校验自然日软上限
  if (jobType === 'meal_edit' && entitlements.tier === 'pro') {
    const dailyLimit =
      entitlements.limits.proDailyMealEditSoftLimit ?? getBillingConfig().PRO_DAILY_MEAL_EDIT_SOFT_LIMIT
    const usedToday = await countProDailyMealEdits(tx, userId, window.dayKey)
    if (usedToday >= dailyLimit) {
      throw new AppError('PRO_MEAL_EDIT_DAILY_LIMIT', undefined, undefined, {
        usedToday,
        dailyLimit,
        upgradeRequired: false,
      })
    }
    return { ...baseReservation, units: 0 }
  }

  // 免费用户单条食记免费语音微调减免（失败释放不占名额）
  if (jobType === 'meal_edit' && entitlements.tier === 'free') {
    if (targetMealId && entitlements.limits.freeMealEditBonusPerMeal > 0) {
      const freeEditsUsed = await countFreeMealEditsForMeal(tx, userId, targetMealId)
      if (freeEditsUsed < entitlements.limits.freeMealEditBonusPerMeal) {
        return { ...baseReservation, units: 0 }
      }
    }
  }

  // 分诊任务本身记 0 单位，但预检至少够 1 次入谱生成额度以快速失败
  const result = await quota(tx, userId, entitlements, now, true)
  if (!result) throw new Error('基础额度包创建失败')
  const { used, reserved, limit, voucherId } = result
  if (!voucherId)
    throwQuotaExceeded({
      tier: entitlements.tier,
      isTrial: entitlements.isTrial,
      used,
      reserved,
      limit,
      resetsAt: result.resetsAt,
    })
  return jobType === 'recipe_triage' ? { ...baseReservation, units: 0 } : { ...baseReservation, units: 1, voucherId }
}

// =============================================================================
// 账本预占、结算与释放写入
// =============================================================================

export async function recordUsageReservation(
  tx: UsageDb,
  reservation: PreparedUsageReservation,
  jobId: string,
): Promise<void> {
  await insertUsageReservation(tx, {
    ...reservation,
    jobId,
  })
}

export async function settleJobUsage(tx: UsageDb, jobId: string, now?: Date): Promise<void> {
  await settleUsageLedger(tx, jobId, now)
}

export async function releaseJobUsage(
  tx: UsageDb,
  jobIds: readonly string[],
  reason: AiUsageReleaseReason,
  now?: Date,
): Promise<void> {
  await releaseUsageLedger(tx, jobIds, reason, now)
}
