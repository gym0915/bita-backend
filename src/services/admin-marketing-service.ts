/**
 * [INPUT]: 依赖营销管理仓储、上海自然月计算工具、营销校验契约与业务错误契约。
 * [OUTPUT]: 提供手动发放、身份与预算校验、营销活动状态机与字段锁定校验、自动编码、活动统计与明细汇总、月度规则动态展示态推导及下月排期编排服务。
 * [POS]: 运营后台营销管理核心业务服务层，严格执行下月生效、0-1 比例安全防除零与终态只读保护。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { randomBytes } from 'node:crypto'
import { AppError } from '../lib/errors.js'
import { formatShanghaiPeriodKey, getShanghaiWindow } from '../lib/usage-config.js'
import {
  type AdminMarketingRepository,
  CampaignCodeConflictError,
  type CampaignWithStatsRow,
  type MarketingCampaignRecord,
  type MonthlyRuleWithOperatorRow,
  type UpdateMarketingCampaignPatch,
} from '../repositories/admin-marketing-repository.js'
import type {
  AdminCampaignListQuery,
  AdminCampaignVouchersQuery,
  AdminCampaignVouchersResponseDto,
  AdminCreateCampaignInput,
  AdminEntitlementVouchersQuery,
  AdminMarketingCampaignDto,
  AdminMonthlyPeriodStatsDto,
  AdminMonthlyRuleDto,
  AdminMonthlyRulesQuery,
  AdminMonthlyRulesResponseDto,
  AdminScheduleMonthlyRuleInput,
  AdminUpdateCampaignInput,
  CampaignStatus,
  MonthlyRuleDisplayStatus,
  MonthlyRuleTier,
} from '../schemas/admin-marketing.js'
import { validCampaignOptions } from '../schemas/admin-marketing.js'

const MAX_AUTO_CODE_ATTEMPTS = 3
const SYSTEM_INIT_OPERATOR_NAME = '系统初始化'

const ALLOWED_STATUS_TRANSITIONS: Record<CampaignStatus, readonly CampaignStatus[]> = {
  draft: ['draft', 'published', 'ended'],
  published: ['published', 'paused', 'ended'],
  paused: ['paused', 'published', 'ended'],
  ended: [],
}

// =============================================================================
// 通用纯逻辑：时间窗口、有效期、上海月份与规则解析
// =============================================================================

function nextShanghaiPeriodKey(now: Date) {
  return getShanghaiWindow(now).resetsAt.slice(0, 7)
}
export function resolveEffectiveMonthlyRule<
  T extends {
    tier: string
    effectivePeriodKey: string
    status: string
  },
>(rules: readonly T[], tier: MonthlyRuleTier, periodKey: string): T | null {
  let selected: T | null = null
  for (const rule of rules) {
    if (rule.tier !== tier) continue
    if (rule.status !== 'active' && rule.status !== 'scheduled') continue
    if (rule.effectivePeriodKey > periodKey) continue
    if (selected === null || rule.effectivePeriodKey > selected.effectivePeriodKey) {
      selected = rule
    }
  }
  return selected
}

function safeRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0
  return Number((numerator / denominator).toFixed(4))
}

function generateCampaignCode(): string {
  return `camp_${randomBytes(6).toString('hex')}`
}

function sameDate(a: Date | null, b: Date | null): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return a.getTime() === b.getTime()
}

function toCampaignDto(row: CampaignWithStatsRow): AdminMarketingCampaignDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    status: row.status,
    targetTiers: row.targetTiers,
    proPlans: row.proPlans,
    targetShortIds: row.targetShortIds,
    maxRecipients: row.maxRecipients,
    maxUnits: row.maxUnits,
    grantedRecipients: row.grantedUsers,
    grantedUnits: row.totalGrantedUnits,
    remainingUnits: Math.max(0, row.maxUnits - row.totalGrantedUnits),
    audienceType: row.audienceType,
    triggerEvent: row.triggerEvent,
    activationMode: row.activationMode,
    campaignStartsAt: row.campaignStartsAt?.toISOString() ?? null,
    campaignEndsAt: row.campaignEndsAt?.toISOString() ?? null,
    rewardType: row.rewardType,
    rewardPayload: { units: row.rewardPayload.units },
    rewardValidityDays: row.rewardValidityDays,
    perUserLimit: row.perUserLimit,
    antiAbuseScope: row.antiAbuseScope,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    grantedUsers: row.grantedUsers,
    activatedUsers: row.activatedUsers,
    totalGrantedUnits: row.totalGrantedUnits,
    totalUsedUnits: row.totalSettledUnits,
    totalReleasedUnits: row.totalReleasedUnits,
    exhaustedUsers: row.exhaustedUsers,
    expiredUsers: row.expiredUsers,
  }
}

function deriveRuleDisplayStatus(
  rule: MonthlyRuleWithOperatorRow,
  currentPeriodKey: string,
  activeRuleIdByTier: Record<MonthlyRuleTier, string | null>,
): MonthlyRuleDisplayStatus {
  if (rule.status === 'cancelled') return 'cancelled'
  if (rule.status === 'superseded') return 'superseded'
  if (rule.effectivePeriodKey > currentPeriodKey) return 'scheduled'
  if (activeRuleIdByTier[rule.tier] === rule.id) return 'active'
  return 'historical'
}

function toMonthlyRuleDto(
  rule: MonthlyRuleWithOperatorRow,
  displayStatus: MonthlyRuleDisplayStatus,
): AdminMonthlyRuleDto {
  const operatorName =
    rule.createdBy === null ? SYSTEM_INIT_OPERATOR_NAME : (rule.operatorName ?? SYSTEM_INIT_OPERATOR_NAME)
  return {
    id: rule.id,
    tier: rule.tier,
    effectivePeriodKey: rule.effectivePeriodKey,
    monthlyUnits: rule.monthlyUnits,
    status: rule.status,
    displayStatus,
    note: rule.note,
    createdBy: rule.createdBy,
    operatorName,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  }
}

function assertLockedFieldsUnchanged(existing: MarketingCampaignRecord, input: AdminUpdateCampaignInput): void {
  const lockedChanged =
    (input.code !== undefined && input.code !== existing.code) ||
    (input.audienceType !== undefined && input.audienceType !== existing.audienceType) ||
    (input.triggerEvent !== undefined && input.triggerEvent !== existing.triggerEvent) ||
    (input.activationMode !== undefined && input.activationMode !== existing.activationMode) ||
    (input.campaignStartsAt !== undefined && !sameDate(input.campaignStartsAt, existing.campaignStartsAt)) ||
    (input.rewardType !== undefined && input.rewardType !== existing.rewardType) ||
    (input.perUserLimit !== undefined && input.perUserLimit !== existing.perUserLimit) ||
    (input.antiAbuseScope !== undefined && input.antiAbuseScope !== existing.antiAbuseScope)

  if (lockedChanged) {
    throw new AppError('CAMPAIGN_FIELD_LOCKED', '已发布或暂停的活动不允许修改锁定字段')
  }
}

// =============================================================================
// 运营后台营销管理服务
// =============================================================================

export function createAdminMarketingService(repository: AdminMarketingRepository, options: { now?: () => Date } = {}) {
  const nowFn = options.now ?? (() => new Date())

  function validateScheduleAfterLock(periodKey: string) {
    if (nextShanghaiPeriodKey(nowFn()) !== periodKey) throw new AppError('VALIDATION_ERROR', '月份已切换，请刷新排期')
  }
  return {
    async listCampaigns(query: AdminCampaignListQuery): Promise<{ items: AdminMarketingCampaignDto[] }> {
      const rows = await repository.listCampaigns({
        status: query.status,
        q: query.q,
        now: nowFn(),
      })
      return {
        items: rows.map(toCampaignDto),
      }
    },

    async grantRecipient(shortId: string) {
      return { recipient: await repository.grantRecipient(shortId, nowFn()) }
    },
    async grantCampaign(
      adminId: string,
      campaignId: string,
      input: { shortId: string; requestId: string; reason: string },
    ) {
      const voucherId = await repository.grantCampaign({ ...input, adminId, campaignId, now: nowFn() })
      if (!voucherId) throw new AppError('CAMPAIGN_STATE_CONFLICT', '账号不符合活动条件、活动不可用或已达限额')
      return { voucherId }
    },
    async createCampaign(
      adminId: string,
      input: AdminCreateCampaignInput,
    ): Promise<{ campaign: AdminMarketingCampaignDto }> {
      const now = nowFn()
      const publishedAt = input.status === 'published' ? now : null
      const maxAttempts = input.code ? 1 : MAX_AUTO_CODE_ATTEMPTS

      let created: MarketingCampaignRecord | undefined
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const code = input.code ?? generateCampaignCode()
        try {
          created = await repository.createCampaign({
            code,
            name: input.name,
            description: input.description,
            status: input.status,
            targetTiers: input.targetTiers,
            proPlans: input.proPlans,
            targetShortIds: input.targetShortIds,
            maxRecipients: input.maxRecipients,
            maxUnits: input.maxUnits,
            audienceType: input.audienceType,
            triggerEvent: input.triggerEvent,
            activationMode: input.activationMode,
            campaignStartsAt: input.campaignStartsAt,
            campaignEndsAt: input.campaignEndsAt,
            rewardType: input.rewardType,
            rewardPayload: { units: input.rewardPayload.units },
            rewardValidityDays: input.rewardValidityDays,
            perUserLimit: input.perUserLimit,
            antiAbuseScope: input.antiAbuseScope,
            publishedAt,
            createdBy: adminId,
            createdAt: now,
            updatedAt: now,
          })
          break
        } catch (error) {
          if (error instanceof CampaignCodeConflictError) {
            if (input.code || attempt === maxAttempts - 1) {
              throw new AppError('CAMPAIGN_CODE_CONFLICT', '活动编码已存在')
            }
            continue
          }
          throw error
        }
      }

      if (!created) throw new Error('营销活动创建失败')
      const withStats = await repository.findCampaignWithStatsById(created.id, now)
      if (!withStats) throw new Error('营销活动回读失败')
      return { campaign: toCampaignDto(withStats) }
    },

    async updateCampaign(
      id: string,
      input: AdminUpdateCampaignInput,
    ): Promise<{ campaign: AdminMarketingCampaignDto }> {
      const existing = await repository.findCampaignById(id)
      if (!existing) throw new AppError('NOT_FOUND', '营销活动不存在')

      const currentStatus = existing.status as CampaignStatus
      if (currentStatus === 'ended') {
        throw new AppError('CAMPAIGN_STATE_CONFLICT', '已结束的活动为只读终态，不可编辑或重新发布')
      }

      if (input.status !== undefined && !ALLOWED_STATUS_TRANSITIONS[currentStatus].includes(input.status)) {
        throw new AppError('CAMPAIGN_STATE_CONFLICT', '非法活动状态流转')
      }

      if (currentStatus !== 'draft') {
        assertLockedFieldsUnchanged(existing, input)
      }

      if (!validCampaignOptions({ ...existing, ...input }))
        throw new AppError('VALIDATION_ERROR', '请核对活动身份、名单、套餐和预算')
      const nextStartsAt = input.campaignStartsAt !== undefined ? input.campaignStartsAt : existing.campaignStartsAt
      const nextEndsAt = input.campaignEndsAt !== undefined ? input.campaignEndsAt : existing.campaignEndsAt
      if (nextStartsAt !== null && nextEndsAt !== null && nextEndsAt.getTime() <= nextStartsAt.getTime()) {
        throw new AppError('VALIDATION_ERROR', '活动结束时间不能早于开始时间')
      }

      const now = nowFn()
      const nextStatus = input.status ?? currentStatus
      const patch: UpdateMarketingCampaignPatch = {
        updatedAt: now,
      }

      if (
        currentStatus !== 'draft' &&
        (input.targetTiers || input.proPlans || input.targetShortIds || input.maxRecipients || input.maxUnits)
      )
        throw new AppError('CAMPAIGN_STATE_CONFLICT', '仅草稿可修改投放范围和上限')
      if (input.name !== undefined) patch.name = input.name
      if (input.description !== undefined) patch.description = input.description
      if (input.campaignEndsAt !== undefined) patch.campaignEndsAt = input.campaignEndsAt
      if (input.rewardPayload !== undefined) patch.rewardPayload = { units: input.rewardPayload.units }
      if (input.rewardValidityDays !== undefined) patch.rewardValidityDays = input.rewardValidityDays
      if (input.status !== undefined) patch.status = input.status

      if (currentStatus === 'draft') {
        if (input.targetTiers !== undefined) patch.targetTiers = input.targetTiers
        if (input.proPlans !== undefined) patch.proPlans = input.proPlans
        if (input.targetShortIds !== undefined) patch.targetShortIds = input.targetShortIds
        if (input.maxRecipients !== undefined) patch.maxRecipients = input.maxRecipients
        if (input.maxUnits !== undefined) patch.maxUnits = input.maxUnits
        if (input.code !== undefined) patch.code = input.code
        if (input.audienceType !== undefined) patch.audienceType = input.audienceType
        if (input.triggerEvent !== undefined) patch.triggerEvent = input.triggerEvent
        if (input.activationMode !== undefined) patch.activationMode = input.activationMode
        if (input.campaignStartsAt !== undefined) patch.campaignStartsAt = input.campaignStartsAt
        if (input.rewardType !== undefined) patch.rewardType = input.rewardType
        if (input.perUserLimit !== undefined) patch.perUserLimit = input.perUserLimit
        if (input.antiAbuseScope !== undefined) patch.antiAbuseScope = input.antiAbuseScope
      }

      if (nextStatus === 'published' && existing.publishedAt === null) {
        patch.publishedAt = now
      }

      try {
        const updated = await repository.updateCampaign(id, patch, existing)
        if (!updated) throw new AppError('CAMPAIGN_STATE_CONFLICT')
      } catch (error) {
        if (error instanceof CampaignCodeConflictError) {
          throw new AppError('CAMPAIGN_CODE_CONFLICT', '活动编码已存在')
        }
        throw error
      }

      const withStats = await repository.findCampaignWithStatsById(id, now)
      if (!withStats) throw new AppError('NOT_FOUND', '营销活动不存在')
      return { campaign: toCampaignDto(withStats) }
    },

    async getCampaignVouchers(
      campaignId: string,
      query: AdminCampaignVouchersQuery,
    ): Promise<AdminCampaignVouchersResponseDto> {
      const now = nowFn()
      const campaign = await repository.findCampaignWithStatsById(campaignId, now)
      if (!campaign) throw new AppError('NOT_FOUND', '营销活动不存在')

      const pageData = await repository.listCampaignVouchers({
        campaignId,
        page: query.page,
        pageSize: query.pageSize,
        status: query.status,
        q: query.q,
        now,
      })

      return {
        summary: {
          grantedUsers: campaign.grantedUsers,
          activatedUsers: campaign.activatedUsers,
          activationRate: safeRate(campaign.activatedUsers, campaign.grantedUsers),
          totalGrantedUnits: campaign.totalGrantedUnits,
          totalSettledUnits: campaign.totalSettledUnits,
          totalReleasedUnits: campaign.totalReleasedUnits,
          redemptionRate: safeRate(campaign.totalSettledUnits, campaign.totalGrantedUnits),
          exhaustedUsers: campaign.exhaustedUsers,
          expiredUsers: campaign.expiredUsers,
          deletedUsersCount: campaign.deletedGrantedUsers,
        },
        items: pageData.items.map((item) => ({
          id: item.id,
          userId: item.userId,
          userShortId: item.userShortId,
          displayName: item.displayName,
          status: item.status,
          totalUnits: item.totalUnits,
          usedUnits: item.usedUnits,
          reservedUnits: item.reservedUnits,
          succeededCount: item.succeededCount,
          failedCount: item.failedCount,
          grantedAt: item.grantedAt.toISOString(),
          activatedAt: item.activatedAt?.toISOString() ?? null,
          expiresAt: item.expiresAt?.toISOString() ?? null,
        })),
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total: pageData.total,
        },
      }
    },

    async getEntitlementVouchers(query: AdminEntitlementVouchersQuery): Promise<AdminCampaignVouchersResponseDto> {
      const now = nowFn()
      const resolvedPeriodKey =
        query.sourceKind === 'monthly_reset' ? (query.periodKey ?? formatShanghaiPeriodKey(now)) : undefined

      const pageData = await repository.listEntitlementVouchers({
        sourceKind: query.sourceKind,
        periodKey: resolvedPeriodKey,
        page: query.page,
        pageSize: query.pageSize,
        status: query.status,
        q: query.q,
        now,
      })

      return {
        summary: {
          grantedUsers: pageData.summary.grantedUsers,
          activatedUsers: pageData.summary.activatedUsers,
          activationRate: safeRate(pageData.summary.activatedUsers, pageData.summary.grantedUsers),
          totalGrantedUnits: pageData.summary.totalGrantedUnits,
          totalSettledUnits: pageData.summary.totalSettledUnits,
          totalReleasedUnits: pageData.summary.totalReleasedUnits,
          redemptionRate: safeRate(pageData.summary.totalSettledUnits, pageData.summary.totalGrantedUnits),
          exhaustedUsers: pageData.summary.exhaustedUsers,
          expiredUsers: pageData.summary.expiredUsers,
          deletedUsersCount: 0,
        },
        items: pageData.items.map((item) => ({
          id: item.id,
          userId: item.userId,
          userShortId: item.userShortId,
          displayName: item.displayName,
          status: item.status,
          totalUnits: item.totalUnits,
          usedUnits: item.usedUnits,
          reservedUnits: item.reservedUnits,
          succeededCount: item.succeededCount,
          failedCount: item.failedCount,
          grantedAt: item.grantedAt.toISOString(),
          activatedAt: item.activatedAt?.toISOString() ?? null,
          expiresAt: item.expiresAt?.toISOString() ?? null,
        })),
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total: pageData.total,
        },
      }
    },

    async getMonthlyRules(query: AdminMonthlyRulesQuery): Promise<AdminMonthlyRulesResponseDto> {
      const now = nowFn()
      const currentPeriodKey = formatShanghaiPeriodKey(now)
      const nextPeriodKey = nextShanghaiPeriodKey(now)
      const statsPeriodKey = query.periodKey ?? currentPeriodKey

      const [rules, rawStats] = await Promise.all([
        repository.listMonthlyRules(),
        repository.queryMonthlyPeriodStats(statsPeriodKey),
      ])

      const activeFree = resolveEffectiveMonthlyRule(rules, 'free', currentPeriodKey)
      const activeRuleIdByTier: Record<MonthlyRuleTier, string | null> = {
        free: activeFree?.id ?? null,
        pro: null,
      }

      const history = rules.map((rule) =>
        toMonthlyRuleDto(rule, deriveRuleDisplayStatus(rule, currentPeriodKey, activeRuleIdByTier)),
      )
      const dtoById = new Map(history.map((item) => [item.id, item]))

      const statsByTier = new Map<MonthlyRuleTier, AdminMonthlyPeriodStatsDto>()
      for (const row of rawStats) {
        statsByTier.set(row.tier, {
          activatedUsers: row.activatedUsers,
          totalGrantedUnits: row.totalGrantedUnits,
          totalUsedUnits: row.totalUsedUnits,
          redemptionRate: safeRate(row.totalUsedUnits, row.totalGrantedUnits),
        })
      }

      const emptyStats = (): AdminMonthlyPeriodStatsDto => ({
        activatedUsers: 0,
        totalGrantedUnits: 0,
        totalUsedUnits: 0,
        redemptionRate: 0,
      })

      const findScheduled = (tier: MonthlyRuleTier): AdminMonthlyRuleDto | null =>
        history.find(
          (item) => item.tier === tier && item.effectivePeriodKey === nextPeriodKey && item.status === 'scheduled',
        ) ?? null

      return {
        currentPeriodKey,
        nextPeriodKey,
        statsPeriodKey,
        tiers: {
          free: {
            currentRule: activeFree ? (dtoById.get(activeFree.id) ?? null) : null,
            scheduledRule: findScheduled('free'),
            periodStats: statsByTier.get('free') ?? emptyStats(),
          },
        },
        history,
      }
    },

    async scheduleMonthlyRule(
      adminId: string,
      tier: MonthlyRuleTier,
      input: AdminScheduleMonthlyRuleInput,
    ): Promise<{ rule: AdminMonthlyRuleDto }> {
      const now = nowFn()
      const nextPeriodKey = nextShanghaiPeriodKey(now)

      if (input.effectivePeriodKey !== undefined && input.effectivePeriodKey !== nextPeriodKey) {
        throw new AppError('VALIDATION_ERROR', '月度重置规则仅支持配置下月生效排期')
      }

      const created = await repository.scheduleMonthlyRule({
        tier,
        effectivePeriodKey: nextPeriodKey,
        validateScheduleAfterLock,
        monthlyUnits: input.monthlyUnits,
        note: input.note ?? null,
        adminId,
        now,
      })

      return {
        rule: toMonthlyRuleDto(created, 'scheduled'),
      }
    },

    async cancelScheduledMonthlyRule(tier: MonthlyRuleTier): Promise<{ rule: AdminMonthlyRuleDto }> {
      const now = nowFn()
      const nextPeriodKey = nextShanghaiPeriodKey(now)
      const cancelled = await repository.cancelScheduledMonthlyRule({
        tier,
        effectivePeriodKey: nextPeriodKey,
        validateScheduleAfterLock,
        now,
      })
      if (!cancelled) {
        throw new AppError('NOT_FOUND', '当前没有可撤销的下月待生效排期')
      }
      return {
        rule: toMonthlyRuleDto(cancelled, 'cancelled'),
      }
    },
  }
}

export type AdminMarketingService = ReturnType<typeof createAdminMarketingService>
