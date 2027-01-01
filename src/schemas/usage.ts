/**
 * [INPUT]: 依赖 Zod 校验器。
 * [OUTPUT]: 定义 AI 额度账本状态、权益档位、释放原因与 GET /api/v1/usage 基础余额、赠券余额和试用档位契约。
 * [POS]: 供额度仓储、额度服务、usage 路由和集成测试共用的强类型契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const AI_USAGE_TIERS = ['free', 'pro'] as const
export type AiUsageTier = (typeof AI_USAGE_TIERS)[number]

export const AI_USAGE_LEDGER_STATUSES = ['reserved', 'settled', 'released'] as const
export type AiUsageLedgerStatus = (typeof AI_USAGE_LEDGER_STATUSES)[number]

export const AI_USAGE_RELEASE_REASONS = ['job_failed', 'queue_timeout', 'zombie_recovered'] as const
export type AiUsageReleaseReason = (typeof AI_USAGE_RELEASE_REASONS)[number]

export const USER_QUOTA_ADJUSTMENT_KINDS = ['revoke_first_month_bonus', 'carryover_free_usage'] as const
export type UserQuotaAdjustmentKind = (typeof USER_QUOTA_ADJUSTMENT_KINDS)[number]

export const usageResponseSchema = z.object({
  tier: z.enum(AI_USAGE_TIERS),
  isTrial: z.boolean(),
  quotaTier: z.enum(['free', 'trial', 'pro']),
  baseRemaining: z.number().int().nonnegative(),
  bonusRemaining: z.number().int().nonnegative(),
  gracePeriodExpiresAt: z.iso.datetime({ offset: true }).nullable(),
  freeAiEnabled: z.boolean(),
  periodKey: z.string().regex(/^\d{4}-\d{2}$/),
  used: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  baseLimit: z.number().int().nonnegative(),
  bonusLimit: z.number().int().nonnegative(),
  vouchers: z.array(
    z.object({
      id: z.uuid(),
      campaignName: z.string(),
      totalUnits: z.number().int().nonnegative(),
      usedUnits: z.number().int().nonnegative(),
      remainingUnits: z.number().int().positive(),
      expiresAt: z.iso.datetime({ offset: true }).nullable(),
    }),
  ),
  resetsAt: z.iso.datetime({ offset: true }),
  activeRecipeJobs: z.number().int().nonnegative(),
  maxActiveRecipeJobs: z.number().int().nonnegative(),
  mealEditDailyUsed: z.number().int().nonnegative(),
  mealEditDailyLimit: z.number().int().nonnegative().nullable(),
})

export type UsageSnapshot = z.infer<typeof usageResponseSchema>
