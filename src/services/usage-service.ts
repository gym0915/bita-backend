/**
 * [INPUT]: 依赖订阅配置、额度配置与时间窗口、权益服务、额度仓储与统一业务错误契约。
 * [OUTPUT]: 提供 GET /api/v1/usage 额度快照、差异化入谱并发判定、任务预占前置校验与账本预占/结算/释放能力。
 * [POS]: 全系统唯一的 AI 额度与入谱并发策略真源，供 usage 路由、任务提交、分诊确认、Worker 与超时收口复用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getBillingConfig } from '../config.js'
import type { createDatabase } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { formatShanghaiPeriodKey, getShanghaiWindow, getUsageConfig, type UsageConfig } from '../lib/usage-config.js'
import {
  countActiveRecipeJobs,
  countFreeMealEditsForMeal,
  countGlobalDailyAiInvocations,
  countProDailyMealEdits,
  insertUsageReservation,
  readActiveUserCreatedAt,
  readMonthlyUsageTotals,
  readUserQuotaAdjustments,
  releaseUsageLedger,
  settleUsageLedger,
  type UsageDb,
} from '../repositories/usage-repository.js'
import type { AiJobType } from '../schemas/jobs.js'
import type { AiUsageReleaseReason, AiUsageTier, UsageSnapshot } from '../schemas/usage.js'
import { type EntitlementSnapshot, getEntitlements } from './entitlement-service.js'

type Database = ReturnType<typeof createDatabase>['db']

export type JobPolicyContext = {
  entitlements: EntitlementSnapshot
  window: ReturnType<typeof getShanghaiWindow>
  usageConfig: UsageConfig
}

export type PreparedUsageReservation = {
  userId: string
  jobType: AiJobType
  targetMealId: string | null
  periodKey: string
  dayKey: string
  units: number
  tier: AiUsageTier
}

// =============================================================================
// 额度计算与快照查询
// =============================================================================

function computeEffectiveMonthlyLimits(
  entitlements: EntitlementSnapshot,
  userCreatedAt: Date,
  periodKey: string,
  firstMonthBonusRevoked: boolean,
): { baseLimit: number; bonusLimit: number; limit: number } {
  const baseLimit = entitlements.limits.monthlyAiQuota
  const isFirstMonth = formatShanghaiPeriodKey(userCreatedAt) === periodKey
  const bonusLimit =
    entitlements.tier === 'free' && entitlements.freeAiEnabled && isFirstMonth && !firstMonthBonusRevoked
      ? entitlements.limits.firstMonthBonusQuota
      : 0
  return {
    baseLimit,
    bonusLimit,
    limit: baseLimit + bonusLimit,
  }
}

export async function getUsageSnapshot(db: Database, userId: string, now = new Date()): Promise<UsageSnapshot> {
  return db.transaction((tx) => readUsage(tx, userId, now), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  })
}

async function readUsage(db: UsageDb, userId: string, now: Date): Promise<UsageSnapshot> {
  const entitlements = await getEntitlements(db, userId, now)
  const userCreatedAt = await readActiveUserCreatedAt(db, userId)
  if (!userCreatedAt) throw new AppError('SESSION_REVOKED')

  const window = getShanghaiWindow(now)
  const [{ used: ledgerUsed, reserved }, adjustments, activeRecipeJobs, mealEditDailyUsed] = await Promise.all([
    readMonthlyUsageTotals(db, userId, window.periodKey),
    readUserQuotaAdjustments(db, userId, window.periodKey),
    countActiveRecipeJobs(db, userId),
    entitlements.tier === 'pro' ? countProDailyMealEdits(db, userId, window.dayKey) : Promise.resolve(0),
  ])

  const { baseLimit, bonusLimit, limit } = computeEffectiveMonthlyLimits(
    entitlements,
    userCreatedAt,
    window.periodKey,
    adjustments.firstMonthBonusRevoked,
  )
  const used = entitlements.tier === 'free' ? ledgerUsed + adjustments.carriedOverFreeUsed : ledgerUsed
  const remaining = Math.max(0, limit - used - reserved)

  return {
    tier: entitlements.tier,
    isTrial: entitlements.isTrial,
    freeAiEnabled: entitlements.freeAiEnabled,
    periodKey: window.periodKey,
    used,
    reserved,
    remaining,
    limit,
    baseLimit,
    bonusLimit,
    resetsAt: window.resetsAt,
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
  const entitlements = await getEntitlements(db, userId, now)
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
  const entitlements = await getEntitlements(tx, userId, now)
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

  return { entitlements, window, usageConfig }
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
  const proMonthlyAiQuota = getBillingConfig().PRO_MONTHLY_AI_QUOTA
  const message =
    tier === 'pro' && isTrial
      ? `试用期 AI 体验额度已用完，转为正式会员后立即解锁每月 ${proMonthlyAiQuota} 次额度`
      : undefined
  throw new AppError('QUOTA_EXCEEDED', message, undefined, {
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
    batchCount = 1,
  }: {
    context: JobPolicyContext
    userId: string
    jobType: AiJobType
    targetMealId?: string | null
    batchCount?: number
  },
): Promise<PreparedUsageReservation> {
  const { entitlements, window, usageConfig } = context
  const baseReservation = {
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
  const unitWeight = jobType === 'recipe_triage' ? usageConfig.weights.recipe_generate : usageConfig.weights[jobType]
  const requiredUnits = unitWeight * batchCount

  if (requiredUnits > 0) {
    const userCreatedAt = await readActiveUserCreatedAt(tx, userId)
    if (!userCreatedAt) throw new AppError('SESSION_REVOKED')
    const [{ used: ledgerUsed, reserved }, adjustments] = await Promise.all([
      readMonthlyUsageTotals(tx, userId, window.periodKey),
      readUserQuotaAdjustments(tx, userId, window.periodKey),
    ])
    const { limit } = computeEffectiveMonthlyLimits(
      entitlements,
      userCreatedAt,
      window.periodKey,
      adjustments.firstMonthBonusRevoked,
    )
    const used = entitlements.tier === 'free' ? ledgerUsed + adjustments.carriedOverFreeUsed : ledgerUsed
    if (used + reserved + requiredUnits > limit) {
      throwQuotaExceeded({
        tier: entitlements.tier,
        isTrial: entitlements.isTrial,
        used,
        reserved,
        limit,
        resetsAt: window.resetsAt,
      })
    }
  }

  return {
    ...baseReservation,
    units: jobType === 'recipe_triage' ? 0 : unitWeight,
  }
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
