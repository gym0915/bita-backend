/**
 * [INPUT]: 使用 getSubscriptionPolicy 和 marketing-repository 的活动查询、指纹限领、活动券写入与匿名归档方法。
 * [OUTPUT]: 提供登录、订阅、手动和新客注册同事务原子发券 onUserRegisteredInTx 与注销清理匿名归档 archiveDeletedUserCampaignVouchersInTx。
 * [POS]: 营销发券与注销归档业务层，供认证、订阅、后台与注销任务共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  createMarketingRepository,
  type MarketingDb,
  type MarketingRepository,
} from '../repositories/marketing-repository.js'

import { getSubscriptionPolicy } from './entitlement-service.js'

export type GrantEvent = OnUserRegisteredInput & {
  event: 'user_registered' | 'user_login' | 'trial_started' | 'first_paid' | 'paid_renewal' | 'admin_grant'
  eventKey: string
  campaignId?: string
  adminId?: string
  reason?: string
}
const DAY_MS = 24 * 60 * 60 * 1000

export type OnUserRegisteredInput = {
  userId: string
  identityHash?: string | null
  now?: Date
}

export function createMarketingService(repository: MarketingRepository = createMarketingRepository()) {
  async function onEventInTx(tx: MarketingDb, input: GrantEvent) {
    const now = input.now ?? new Date()
    const campaigns = await repository.findEligibleRegistrationCampaigns(tx, now, input.event, input.campaignId)
    let grantedCount = 0
    let voucherId: string | undefined
    if (!campaigns.length) return { grantedCount, voucherId }
    const shortId = await repository.readShortId(tx, input.userId)
    if (!shortId) return { grantedCount, voucherId }
    const policy = input.event === 'user_registered' ? null : await getSubscriptionPolicy(tx, input.userId, now)
    const tier = policy?.isTrial ? 'trial' : (policy?.tier ?? 'free')
    const plan = policy?.productId?.endsWith('.yearly') ? 'yearly' : 'monthly'
    for (const campaign of campaigns) {
      if (!campaign.targetTiers.includes(tier)) continue
      if (tier === 'pro' && campaign.proPlans.length && !campaign.proPlans.includes(plan)) continue
      if (campaign.audienceType === 'specific_users' && !campaign.targetShortIds.includes(shortId)) continue
      if (campaign.audienceType === 'new_user' && input.event !== 'user_registered') continue
      if (campaign.audienceType === 'returning') continue
      const state = await repository.grantState(tx, campaign.id, input.userId, input.eventKey)
      if (state.existing) {
        voucherId = state.existing
        continue
      }
      if (
        state.count >= campaign.perUserLimit ||
        (state.count === 0 && state.recipients + campaign.deletedGrantedUsers >= campaign.maxRecipients)
      )
        continue
      if (state.units + campaign.deletedGrantedUnits + campaign.rewardPayload.units > campaign.maxUnits) continue
      const units = campaign.rewardPayload?.units
      if (!Number.isInteger(units) || units < 1) continue

      if (input.event === 'user_registered' && campaign.antiAbuseScope === 'identity_fingerprint') {
        if (!input.identityHash) continue
        const claimed = await repository.claimCampaignIdentity(tx, {
          campaignId: campaign.id,
          identityHash: input.identityHash,
          now,
        })
        if (!claimed) continue
      }

      const autoActivate = campaign.activationMode === 'auto_on_grant'
      const activatedAt = autoActivate ? now : null
      const expiresAt =
        autoActivate && campaign.rewardValidityDays !== null
          ? new Date(now.getTime() + campaign.rewardValidityDays * DAY_MS)
          : null

      const inserted = await repository.insertCampaignVoucher(tx, {
        userId: input.userId,
        campaignId: campaign.id,
        grantSeq: state.count + 1,
        grantEventKey: input.eventKey,
        grantedBy: input.adminId,
        grantReason: input.reason,
        status: autoActivate ? 'active' : 'pending_activation',
        rewardType: campaign.rewardType,
        totalUnits: units,
        validityDays: campaign.rewardValidityDays,
        grantedAt: now,
        activatedAt,
        expiresAt,
      })
      if (!inserted) throw new Error('发券记录冲突')
      voucherId = inserted
      grantedCount += 1
    }

    return { grantedCount, voucherId }
  }
  return {
    onEventInTx,
    async onUserRegisteredInTx(tx: MarketingDb, input: OnUserRegisteredInput) {
      const { grantedCount } = await onEventInTx(tx, { ...input, event: 'user_registered', eventKey: 'registration' })
      return { grantedCount }
    },

    archiveDeletedUserCampaignVouchersInTx(tx: MarketingDb, userId: string, now = new Date()): Promise<number> {
      return repository.archiveDeletedUserCampaignVouchers(tx, userId, now)
    },
  }
}

export type MarketingService = ReturnType<typeof createMarketingService>

export const marketingService = createMarketingService()
