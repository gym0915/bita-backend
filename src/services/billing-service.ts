/**
 * [INPUT]: 使用 Apple 验签、计费仓储和权益服务。
 * [OUTPUT]: 提供 syncTransaction 和 receiveNotification。
 * [POS]: 为客户端交易、显式恢复和 Apple 通知校验签名，再提交原子状态更新。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getBillingConfig } from '../config.js'
import { AppError } from '../lib/errors.js'
import { apiLogger } from '../lib/logger.js'
import { applyBillingEvent, type BillingDatabase, type BillingEvent } from '../repositories/billing-repository.js'
import { verifyNotification, verifyRenewal, verifyTransaction } from './apple-billing-verifier.js'
import { getEntitlements } from './entitlement-service.js'

export async function syncTransaction(
  db: BillingDatabase,
  userId: string,
  data: { restore?: boolean; signedTransactionInfo: string; signedRenewalInfo?: string },
) {
  const config = getBillingConfig()
  if (config.APPLE_BILLING_MODE === 'disabled') {
    throw new AppError('BILLING_UNAVAILABLE')
  }

  const transaction = await verifyTransaction(data.signedTransactionInfo)
  const renewal = data.signedRenewalInfo ? await verifyRenewal(data.signedRenewalInfo) : undefined

  await applyBillingEvent(db, {
    transaction,
    renewal,
    userId,
    restore: data.restore === true,
    source: 'client_sync',
  })

  const snapshot = await getEntitlements(db, userId)
  apiLogger.info({
    event: 'billing_transaction_synced',
    userId,

    productId: transaction.productId,
    environment: config.APPLE_BILLING_ENVIRONMENT,
    tier: snapshot.tier,
    status: snapshot.status,
    isTrial: snapshot.isTrial,
  })

  return snapshot
}

export async function receiveNotification(db: BillingDatabase, signedPayload: string) {
  if (getBillingConfig().APPLE_BILLING_MODE === 'disabled') throw new AppError('BILLING_UNAVAILABLE')
  let event: BillingEvent
  try {
    const notification = await verifyNotification(signedPayload)
    const data = notification.data
    const transaction = data?.signedTransactionInfo ? await verifyTransaction(data.signedTransactionInfo) : undefined
    const renewal = data?.signedRenewalInfo ? await verifyRenewal(data.signedRenewalInfo) : undefined
    if (notification.notificationType !== 'TEST' && !transaction) throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    event = { notification, transaction, renewal, source: 'notification' as const }
  } catch (error) {
    if (error instanceof AppError && error.code === 'BILLING_UNAVAILABLE') throw error
    throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
  }
  return applyBillingEvent(db, event)
}
