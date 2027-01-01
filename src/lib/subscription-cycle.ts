/**
 * [INPUT]: 使用验签交易的购买和截止时间及上海时区。
 * [OUTPUT]: 选择权益版本，返回计费子周期序号与截止时间。
 * [POS]: 供权益服务计算年卡锚点，保持月卡和试用交易完整。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { AppError } from './errors.js'
import { SHANGHAI_OFFSET_MS } from './usage-config.js'

export function subscriptionCycle(start: Date | null, expiry: Date, yearly: boolean, now: Date) {
  if (!yearly) return { index: 0, end: expiry }
  if (!start || start > now) throw new AppError('BILLING_UNAVAILABLE')
  const anchor = new Date(+start + SHANGHAI_OFFSET_MS)
  for (let index = 0; index < 11; index++) {
    const boundary = new Date(anchor)
    boundary.setUTCMonth(anchor.getUTCMonth() + index + 2, 0)
    boundary.setUTCDate(Math.min(anchor.getUTCDate(), boundary.getUTCDate()))
    const end = new Date(Math.min(+expiry, +boundary - SHANGHAI_OFFSET_MS))
    if (end > now || +end === +expiry) return { index, end }
  }
  return { index: 11, end: expiry }
}

export function selectEntitlementVersion<T extends { from: Date; until: Date | null }>(
  purchaseDate: Date,
  versions: readonly T[],
): T {
  const candidates = versions.filter((v) => v.from <= purchaseDate && (!v.until || v.until > purchaseDate))
  if (candidates.length !== 1) throw new AppError('BILLING_UNAVAILABLE')
  return candidates[0]
}
