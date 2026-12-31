/**
 * [INPUT]: 使用 marketing-repository 的活动查询、指纹限领、活动券写入与匿名归档方法。
 * [OUTPUT]: 提供新客注册同事务原子发券 onUserRegisteredInTx 与注销清理匿名归档 archiveDeletedUserCampaignVouchersInTx。
 * [POS]: 营销活动注册发券与注销归档业务层，供认证建号与账号注销清理 Worker 共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  createMarketingRepository,
  type MarketingDb,
  type MarketingRepository,
} from '../repositories/marketing-repository.js'

const DAY_MS = 24 * 60 * 60 * 1000

export type OnUserRegisteredInput = {
  userId: string
  identityHash?: string | null
  now?: Date
}

export function createMarketingService(repository: MarketingRepository = createMarketingRepository()) {
  return {
    async onUserRegisteredInTx(tx: MarketingDb, input: OnUserRegisteredInput): Promise<{ grantedCount: number }> {
      const now = input.now ?? new Date()
      const campaigns = await repository.findEligibleRegistrationCampaigns(tx, now)
      let grantedCount = 0

      for (const campaign of campaigns) {
        const units = campaign.rewardPayload?.units
        if (!Number.isInteger(units) || units < 1) continue

        if (campaign.antiAbuseScope === 'identity_fingerprint') {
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
          status: autoActivate ? 'active' : 'pending_activation',
          rewardType: campaign.rewardType,
          totalUnits: units,
          validityDays: campaign.rewardValidityDays,
          grantedAt: now,
          activatedAt,
          expiresAt,
        })
        if (inserted) grantedCount += 1
      }

      return { grantedCount }
    },

    archiveDeletedUserCampaignVouchersInTx(tx: MarketingDb, userId: string, now = new Date()): Promise<number> {
      return repository.archiveDeletedUserCampaignVouchers(tx, userId, now)
    },
  }
}

export type MarketingService = ReturnType<typeof createMarketingService>

export const marketingService = createMarketingService()
