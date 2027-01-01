/**
 * [INPUT]: 使用 Zod 校验营销活动配置、持券明细查询与月度重置规则排期参数。
 * [OUTPUT]: 提供营销活动、券有效状态与月度规则枚举、请求校验契约及后台响应 DTO。
 * [POS]: 运营后台营销管理路由、服务与仓储共用的输入校验与响应契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

// =============================================================================
// 枚举与基础校验规则
// =============================================================================

export const CAMPAIGN_STATUSES = ['draft', 'published', 'paused', 'ended'] as const
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number]

export const CAMPAIGN_AUDIENCE_TYPES = ['new_user', 'all', 'returning', 'specific_users'] as const
export type CampaignAudienceType = (typeof CAMPAIGN_AUDIENCE_TYPES)[number]

export const CAMPAIGN_TRIGGER_EVENTS = [
  'user_registered',
  'user_login',
  'trial_started',
  'first_paid',
  'paid_renewal',
  'first_meal_logged',
  'first_recipe_created',
  'manual_claim',
  'admin_grant',
] as const
export type CampaignTriggerEvent = (typeof CAMPAIGN_TRIGGER_EVENTS)[number]

export const CAMPAIGN_ACTIVATION_MODES = ['auto_on_grant', 'auto_on_first_use', 'manual_claim'] as const
export type CampaignActivationMode = (typeof CAMPAIGN_ACTIVATION_MODES)[number]

export const CAMPAIGN_REWARD_TYPES = ['ai_quota_pack', 'plate_unlock', 'pro_trial'] as const
export type CampaignRewardType = (typeof CAMPAIGN_REWARD_TYPES)[number]

export const CAMPAIGN_ANTI_ABUSE_SCOPES = ['identity_fingerprint', 'user'] as const
export type CampaignAntiAbuseScope = (typeof CAMPAIGN_ANTI_ABUSE_SCOPES)[number]

export const VOUCHER_EFFECTIVE_STATUSES = ['pending_activation', 'active', 'exhausted', 'expired', 'revoked'] as const
export type VoucherEffectiveStatus = (typeof VOUCHER_EFFECTIVE_STATUSES)[number]

export const MONTHLY_RULE_TIERS = ['free', 'pro'] as const
export type MonthlyRuleTier = (typeof MONTHLY_RULE_TIERS)[number]

export const MONTHLY_RULE_STATUSES = ['active', 'scheduled', 'cancelled', 'superseded'] as const
export type MonthlyRuleStatus = (typeof MONTHLY_RULE_STATUSES)[number]

export const MONTHLY_RULE_DISPLAY_STATUSES = ['active', 'scheduled', 'historical', 'cancelled', 'superseded'] as const
export type MonthlyRuleDisplayStatus = (typeof MONTHLY_RULE_DISPLAY_STATUSES)[number]

export const CAMPAIGN_CODE_REGEX = /^[a-z0-9][a-z0-9_-]{1,63}$/
export const PERIOD_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/

export const campaignIdParamSchema = z.uuid()
export const monthlyRuleTierParamSchema = z.literal('free')
export const periodKeySchema = z.string().regex(PERIOD_KEY_REGEX)

const campaignCodeSchema = z.string().regex(CAMPAIGN_CODE_REGEX)
const campaignNameSchema = z.string().trim().min(1).max(100)
const campaignDescriptionSchema = z.string().max(500).nullable()
const rewardPayloadSchema = z.object({
  units: z.number().int().min(1).max(100000),
})
const rewardValidityDaysSchema = z.number().int().min(1).max(3650).nullable()
const nullableDateTime = z.union([z.iso.datetime({ offset: true }).transform((value) => new Date(value)), z.null()])

const positiveIntQuery = (fallback: number, min: number, max: number) =>
  z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    z.coerce.number().int().min(min).max(max).default(fallback),
  )

const optionalTrimmedQuery = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() : ''),
  z.string().max(120),
)

// =============================================================================
// 营销活动券请求契约
// =============================================================================

export const adminCampaignListQuerySchema = z.object({
  status: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    z.enum(CAMPAIGN_STATUSES).optional(),
  ),
  q: optionalTrimmedQuery,
})

export const adminGrantSchema = z.strictObject({
  shortId: z.string().regex(/^[1-9]\d{7}$/),
  requestId: z.uuid(),
  reason: z.string().trim().min(1).max(200),
})
const campaignOptions = z.object({
  targetTiers: z
    .array(z.enum(['free', 'trial', 'pro']))
    .min(1)
    .max(3),
  proPlans: z.array(z.enum(['monthly', 'yearly'])).max(2),
  targetShortIds: z.array(z.string().regex(/^[1-9]\d{7}$/)).max(1000),
  maxRecipients: z.number().int().positive().max(100000000),
  maxUnits: z.number().int().positive().max(2000000000),
})
export function validCampaignOptions(data: {
  targetTiers: string[]
  proPlans: string[]
  targetShortIds: string[]
  maxUnits: number
  rewardPayload: { units: number }
  audienceType: string
  triggerEvent: string
}) {
  return (
    (data.audienceType !== 'new_user' || data.triggerEvent === 'user_registered') &&
    data.audienceType !== 'returning' &&
    ['user_registered', 'user_login', 'first_paid', 'trial_started', 'paid_renewal', 'admin_grant'].includes(
      data.triggerEvent,
    ) &&
    data.rewardPayload.units <= data.maxUnits &&
    (data.proPlans.length === 0 || data.targetTiers.includes('pro')) &&
    (data.audienceType === 'specific_users' ? data.targetShortIds.length > 0 : data.targetShortIds.length === 0) &&
    (data.triggerEvent !== 'user_registered' || data.targetTiers.includes('free')) &&
    (data.triggerEvent !== 'trial_started' || data.targetTiers.includes('trial')) &&
    (!['first_paid', 'paid_renewal'].includes(data.triggerEvent) || data.targetTiers.includes('pro'))
  )
}
export const adminCreateCampaignSchema = z
  .strictObject({
    targetTiers: campaignOptions.shape.targetTiers.default(['free']),
    proPlans: campaignOptions.shape.proPlans.default([]),
    targetShortIds: campaignOptions.shape.targetShortIds.default([]),
    maxRecipients: campaignOptions.shape.maxRecipients.default(1000),
    maxUnits: campaignOptions.shape.maxUnits.default(100000),
    name: campaignNameSchema,
    code: z.preprocess(
      (value) => (value === undefined || value === null || value === '' ? undefined : value),
      campaignCodeSchema.optional(),
    ),
    description: campaignDescriptionSchema.optional().default(null),
    status: z.enum(['draft', 'published']).optional().default('draft'),
    audienceType: z.enum(CAMPAIGN_AUDIENCE_TYPES).optional().default('all'),
    triggerEvent: z.enum(CAMPAIGN_TRIGGER_EVENTS).optional().default('user_registered'),
    activationMode: z.enum(CAMPAIGN_ACTIVATION_MODES).optional().default('auto_on_grant'),
    campaignStartsAt: nullableDateTime.optional().default(null),
    campaignEndsAt: nullableDateTime.optional().default(null),
    rewardType: z.enum(CAMPAIGN_REWARD_TYPES).optional().default('ai_quota_pack'),
    rewardPayload: rewardPayloadSchema,
    rewardValidityDays: rewardValidityDaysSchema.optional().default(null),
    perUserLimit: z.number().int().min(1).max(10000).optional().default(1),
    antiAbuseScope: z.enum(CAMPAIGN_ANTI_ABUSE_SCOPES).optional().default('identity_fingerprint'),
  })
  .refine(validCampaignOptions, { message: '请核对活动身份、名单、套餐和预算' })
  .refine(
    (data) =>
      data.campaignStartsAt === null ||
      data.campaignEndsAt === null ||
      data.campaignEndsAt.getTime() > data.campaignStartsAt.getTime(),
    { message: '活动结束时间不能早于开始时间' },
  )

export const adminUpdateCampaignSchema = z.strictObject({
  ...campaignOptions.partial().shape,
  name: campaignNameSchema.optional(),
  code: campaignCodeSchema.optional(),
  description: campaignDescriptionSchema.optional(),
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  audienceType: z.enum(CAMPAIGN_AUDIENCE_TYPES).optional(),
  triggerEvent: z.enum(CAMPAIGN_TRIGGER_EVENTS).optional(),
  activationMode: z.enum(CAMPAIGN_ACTIVATION_MODES).optional(),
  campaignStartsAt: nullableDateTime.optional(),
  campaignEndsAt: nullableDateTime.optional(),
  rewardType: z.enum(CAMPAIGN_REWARD_TYPES).optional(),
  rewardPayload: rewardPayloadSchema.optional(),
  rewardValidityDays: rewardValidityDaysSchema.optional(),
  perUserLimit: z.number().int().min(1).max(10000).optional(),
  antiAbuseScope: z.enum(CAMPAIGN_ANTI_ABUSE_SCOPES).optional(),
})

export const adminCampaignVouchersQuerySchema = z.object({
  page: positiveIntQuery(1, 1, 10000),
  pageSize: positiveIntQuery(20, 1, 100),
  status: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    z.enum(VOUCHER_EFFECTIVE_STATUSES).optional(),
  ),
  q: optionalTrimmedQuery,
})

export const ENTITLEMENT_VOUCHER_SOURCE_KINDS = ['monthly_reset', 'pro_trial', 'pro_subscription_cycle'] as const
export type EntitlementVoucherSourceKind = (typeof ENTITLEMENT_VOUCHER_SOURCE_KINDS)[number]

export const adminEntitlementVouchersQuerySchema = z.object({
  sourceKind: z.enum(ENTITLEMENT_VOUCHER_SOURCE_KINDS),
  periodKey: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    periodKeySchema.optional(),
  ),
  page: positiveIntQuery(1, 1, 10000),
  pageSize: positiveIntQuery(20, 1, 100),
  status: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    z.enum(VOUCHER_EFFECTIVE_STATUSES).optional(),
  ),
  q: optionalTrimmedQuery,
})

// =============================================================================
// 月度重置规则请求契约
// =============================================================================

export const adminMonthlyRulesQuerySchema = z.object({
  periodKey: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    periodKeySchema.optional(),
  ),
})

export const adminScheduleMonthlyRuleSchema = z.strictObject({
  monthlyUnits: z.number().int().min(0).max(100000),
  note: z.string().max(200).nullable().optional(),
  effectivePeriodKey: periodKeySchema.optional(),
})

// =============================================================================
// 响应 DTO 类型定义
// =============================================================================

export type AdminCampaignListQuery = z.infer<typeof adminCampaignListQuerySchema>
export type AdminCreateCampaignInput = z.infer<typeof adminCreateCampaignSchema>
export type AdminUpdateCampaignInput = z.infer<typeof adminUpdateCampaignSchema>
export type AdminCampaignVouchersQuery = z.infer<typeof adminCampaignVouchersQuerySchema>
export type AdminEntitlementVouchersQuery = z.infer<typeof adminEntitlementVouchersQuerySchema>
export type AdminMonthlyRulesQuery = z.infer<typeof adminMonthlyRulesQuerySchema>
export type AdminScheduleMonthlyRuleInput = z.infer<typeof adminScheduleMonthlyRuleSchema>

export type AdminMarketingCampaignDto = {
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
  grantedRecipients: number
  grantedUnits: number
  remainingUnits: number
  audienceType: CampaignAudienceType
  triggerEvent: CampaignTriggerEvent
  activationMode: CampaignActivationMode
  campaignStartsAt: string | null
  campaignEndsAt: string | null
  rewardType: CampaignRewardType
  rewardPayload: { units: number }
  rewardValidityDays: number | null
  perUserLimit: number
  antiAbuseScope: CampaignAntiAbuseScope
  publishedAt: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  grantedUsers: number
  activatedUsers: number
  totalGrantedUnits: number
  totalUsedUnits: number
  totalReleasedUnits: number
  exhaustedUsers: number
  expiredUsers: number
}

export type AdminCampaignVoucherSummaryDto = {
  grantedUsers: number
  activatedUsers: number
  activationRate: number
  totalGrantedUnits: number
  totalSettledUnits: number
  totalReleasedUnits: number
  redemptionRate: number
  exhaustedUsers: number
  expiredUsers: number
  deletedUsersCount: number
}

export type AdminCampaignVoucherItemDto = {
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
  grantedAt: string
  activatedAt: string | null
  expiresAt: string | null
}

export type AdminCampaignVouchersResponseDto = {
  summary: AdminCampaignVoucherSummaryDto
  items: AdminCampaignVoucherItemDto[]
  pagination: {
    page: number
    pageSize: number
    total: number
  }
}

export type AdminMonthlyRuleDto = {
  id: string
  tier: MonthlyRuleTier
  effectivePeriodKey: string
  monthlyUnits: number
  status: MonthlyRuleStatus
  displayStatus: MonthlyRuleDisplayStatus
  note: string | null
  createdBy: string | null
  operatorName: string
  createdAt: string
  updatedAt: string
}

export type AdminMonthlyPeriodStatsDto = {
  activatedUsers: number
  totalGrantedUnits: number
  totalUsedUnits: number
  redemptionRate: number
}

export type AdminMonthlyRulesResponseDto = {
  currentPeriodKey: string
  nextPeriodKey: string
  statsPeriodKey: string
  tiers: {
    free: {
      currentRule: AdminMonthlyRuleDto | null
      scheduledRule: AdminMonthlyRuleDto | null
      periodStats: AdminMonthlyPeriodStatsDto
    }
  }
  history: AdminMonthlyRuleDto[]
}
