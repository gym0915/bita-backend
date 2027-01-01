/**
 * [INPUT]: 使用产品权益版本仓储、营销发券服务、Drizzle 数据库事务、订阅/交易/通知/用户表与 Apple SDK 解码类型。
 * [OUTPUT]: 导出 applyBillingEvent 及事件与结果类型，覆盖客户端同步、V2 通知状态机、幂等与对账写入。
 * [POS]: 计费状态持久化唯一入口，验证注销后恢复归属，保证跨账号保护、通知去重、签名时间单调性与退款强制生效。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  AutoRenewStatus,
  type JWSRenewalInfoDecodedPayload,
  type JWSTransactionDecodedPayload,
  NotificationTypeV2,
  OfferType,
  type ResponseBodyV2DecodedPayload,
  Status,
  Subtype,
} from '@apple/app-store-server-library'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { getBillingConfig } from '../config.js'
import type { createDatabase } from '../db/client.js'
import { appStoreNotifications, appStoreTransactions, subscriptions, users, userVouchers } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import { normalizeAppleEnvironment } from '../services/apple-billing-verifier.js'

import { marketingService } from '../services/marketing-service.js'

import { freezeProductTerms } from './entitlement-repository.js'
export type BillingDatabase = ReturnType<typeof createDatabase>['db']
export type BillingEventSource = 'client_sync' | 'notification' | 'reconcile'
export type SubscriptionStatus = 'active' | 'grace_period' | 'billing_retry' | 'expired' | 'revoked'
export type NotificationProcessStatus = 'processed' | 'ignored_stale' | 'ignored_unknown_user' | 'failed'

export type BillingEvent = {
  restore?: boolean
  transaction?: JWSTransactionDecodedPayload
  renewal?: JWSRenewalInfoDecodedPayload
  userId?: string
  source: BillingEventSource
  notification?: ResponseBodyV2DecodedPayload
  status?: Status | number
  now?: Date
}

export type ApplyBillingEventResult = {
  applied: boolean
  duplicateNotification: boolean
  notificationStatus?: NotificationProcessStatus
  userId: string | null
  subscriptionStatus?: SubscriptionStatus | null
}

type ExistingSubscription = typeof subscriptions.$inferSelect

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function maxDate(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b
}

function resolveAutoRenewFromRenewal(renewal?: JWSRenewalInfoDecodedPayload): boolean | undefined {
  if (renewal?.autoRenewStatus === undefined) return undefined
  return Number(renewal.autoRenewStatus) === AutoRenewStatus.ON
}

function resolveGracePeriodExpiresAt(renewal?: JWSRenewalInfoDecodedPayload): Date | undefined {
  if (renewal?.gracePeriodExpiresDate === undefined) return undefined
  return new Date(renewal.gracePeriodExpiresDate)
}

type SubscriptionMutation = {
  status: SubscriptionStatus
  isTrial: boolean
  autoRenewStatus: boolean
  expiresAt: Date
  gracePeriodExpiresAt: Date | null
  revokedAt: Date | null
  latestTransactionId: string
  productId: string
}

function computeNextSubscriptionState(params: {
  event: BillingEvent
  existing?: ExistingSubscription
  now: Date
  eventSignedDate: Date
  transactionId?: string
  productId?: string
  offerType: number | null
  expiresDate: Date | null
  revocationDate: Date | null
}): SubscriptionMutation {
  const { event, existing, now, eventSignedDate, offerType, expiresDate, revocationDate } = params
  const renewalAutoRenew = resolveAutoRenewFromRenewal(event.renewal)
  const renewalGraceExpiresAt = resolveGracePeriodExpiresAt(event.renewal)
  const isTxTrial =
    offerType === OfferType.INTRODUCTORY_OFFER &&
    revocationDate === null &&
    (event.transaction?.offerDiscountType === 'FREE_TRIAL' ||
      (event.transaction?.offerDiscountType == null && event.transaction?.price === 0))
  const latestTransactionId = params.transactionId ?? existing?.latestTransactionId ?? ''
  const productId = params.productId ?? event.renewal?.productId ?? existing?.productId ?? ''
  const effectiveExpiresAt = expiresDate ?? existing?.expiresAt ?? eventSignedDate

  // ---------------------------------------------------------------------------
  // 1. App Store Server Notifications V2 状态机
  // ---------------------------------------------------------------------------
  if (event.notification) {
    const type = event.notification.notificationType
    const subtype = event.notification.subtype

    if (type === NotificationTypeV2.REFUND || type === NotificationTypeV2.REVOKE) {
      return {
        status: 'revoked',
        isTrial: false,
        autoRenewStatus: false,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: revocationDate ?? existing?.revokedAt ?? eventSignedDate,
        latestTransactionId,
        productId,
      }
    }

    if (type === NotificationTypeV2.SUBSCRIBED) {
      if (revocationDate !== null) {
        return {
          status: 'revoked',
          isTrial: false,
          autoRenewStatus: false,
          expiresAt: effectiveExpiresAt,
          gracePeriodExpiresAt: null,
          revokedAt: revocationDate,
          latestTransactionId,
          productId,
        }
      }
      return {
        status: 'active',
        isTrial: isTxTrial,
        autoRenewStatus: renewalAutoRenew ?? true,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: null,
        latestTransactionId,
        productId,
      }
    }

    if (type === NotificationTypeV2.DID_RENEW) {
      if (revocationDate !== null) {
        return {
          status: 'revoked',
          isTrial: false,
          autoRenewStatus: false,
          expiresAt: effectiveExpiresAt,
          gracePeriodExpiresAt: null,
          revokedAt: revocationDate,
          latestTransactionId,
          productId,
        }
      }
      return {
        status: 'active',
        isTrial: false,
        autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: null,
        latestTransactionId,
        productId,
      }
    }

    if (type === NotificationTypeV2.DID_FAIL_TO_RENEW) {
      if (subtype === Subtype.GRACE_PERIOD) {
        return {
          status: 'grace_period',
          isTrial: existing?.isTrial ?? isTxTrial,
          autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
          expiresAt: effectiveExpiresAt,
          gracePeriodExpiresAt: renewalGraceExpiresAt ?? existing?.gracePeriodExpiresAt ?? null,
          revokedAt: existing?.revokedAt ?? null,
          latestTransactionId,
          productId,
        }
      }
      return {
        status: 'billing_retry',
        isTrial: existing?.isTrial ?? isTxTrial,
        autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: existing?.revokedAt ?? null,
        latestTransactionId,
        productId,
      }
    }

    if (type === NotificationTypeV2.GRACE_PERIOD_EXPIRED) {
      const nextStatus: SubscriptionStatus = effectiveExpiresAt.getTime() <= now.getTime() ? 'expired' : 'billing_retry'
      return {
        status: nextStatus,
        isTrial: nextStatus === 'expired' ? false : (existing?.isTrial ?? false),
        autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? false,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: existing?.revokedAt ?? null,
        latestTransactionId,
        productId,
      }
    }

    if (type === NotificationTypeV2.EXPIRED) {
      return {
        status: 'expired',
        isTrial: false,
        autoRenewStatus: false,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: existing?.revokedAt ?? null,
        latestTransactionId,
        productId,
      }
    }

    if (type === NotificationTypeV2.DID_CHANGE_RENEWAL_STATUS) {
      const autoRenewStatus =
        subtype === Subtype.AUTO_RENEW_ENABLED
          ? true
          : subtype === Subtype.AUTO_RENEW_DISABLED
            ? false
            : (renewalAutoRenew ?? existing?.autoRenewStatus ?? true)
      const fallbackStatus: SubscriptionStatus =
        revocationDate !== null ? 'revoked' : effectiveExpiresAt.getTime() > now.getTime() ? 'active' : 'expired'
      return {
        status: (existing?.status as SubscriptionStatus | undefined) ?? fallbackStatus,
        isTrial: existing?.isTrial ?? isTxTrial,
        autoRenewStatus,
        expiresAt: existing?.expiresAt ?? effectiveExpiresAt,
        gracePeriodExpiresAt: existing?.gracePeriodExpiresAt ?? null,
        revokedAt: existing?.revokedAt ?? revocationDate,
        latestTransactionId: existing?.latestTransactionId ?? latestTransactionId,
        productId: existing?.productId ?? productId,
      }
    }

    if (type === NotificationTypeV2.REFUND_REVERSED) {
      const nextStatus: SubscriptionStatus = effectiveExpiresAt.getTime() > now.getTime() ? 'active' : 'expired'
      return {
        status: nextStatus,
        isTrial: nextStatus === 'active' ? isTxTrial : false,
        autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? nextStatus === 'active',
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: null,
        latestTransactionId,
        productId,
      }
    }

    // 其他通知类型（如 RENEWAL_EXTENDED / OFFER_REDEEMED / DID_CHANGE_RENEWAL_PREF）保持当前状态并刷新最新字段
    const defaultStatus: SubscriptionStatus =
      revocationDate !== null ? 'revoked' : effectiveExpiresAt.getTime() > now.getTime() ? 'active' : 'expired'
    return {
      status: (existing?.status as SubscriptionStatus | undefined) ?? defaultStatus,
      isTrial: existing?.isTrial ?? isTxTrial,
      autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
      expiresAt: effectiveExpiresAt,
      gracePeriodExpiresAt: existing?.gracePeriodExpiresAt ?? null,
      revokedAt: revocationDate ?? existing?.revokedAt ?? null,
      latestTransactionId,
      productId,
    }
  }

  // ---------------------------------------------------------------------------
  // 2. 主动对账（App Store Server API 数字状态）
  // ---------------------------------------------------------------------------
  if (event.source === 'reconcile' && event.status !== undefined) {
    const appleStatus = Number(event.status)
    if (revocationDate !== null || appleStatus === Status.REVOKED) {
      return {
        status: 'revoked',
        isTrial: false,
        autoRenewStatus: false,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: revocationDate ?? existing?.revokedAt ?? eventSignedDate,
        latestTransactionId,
        productId,
      }
    }
    if (appleStatus === Status.ACTIVE) {
      return {
        status: 'active',
        isTrial: isTxTrial,
        autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: null,
        latestTransactionId,
        productId,
      }
    }
    if (appleStatus === Status.BILLING_GRACE_PERIOD) {
      return {
        status: 'grace_period',
        isTrial: isTxTrial,
        autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: renewalGraceExpiresAt ?? existing?.gracePeriodExpiresAt ?? null,
        revokedAt: null,
        latestTransactionId,
        productId,
      }
    }
    if (appleStatus === Status.BILLING_RETRY) {
      return {
        status: 'billing_retry',
        isTrial: false,
        autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
        expiresAt: effectiveExpiresAt,
        gracePeriodExpiresAt: null,
        revokedAt: null,
        latestTransactionId,
        productId,
      }
    }
    return {
      status: 'expired',
      isTrial: false,
      autoRenewStatus: renewalAutoRenew ?? false,
      expiresAt: effectiveExpiresAt,
      gracePeriodExpiresAt: null,
      revokedAt: null,
      latestTransactionId,
      productId,
    }
  }

  // ---------------------------------------------------------------------------
  // 3. 客户端交易同步（及无数字状态的对账兜底）
  // ---------------------------------------------------------------------------
  if (revocationDate !== null) {
    return {
      status: 'revoked',
      isTrial: false,
      autoRenewStatus: false,
      expiresAt: effectiveExpiresAt,
      gracePeriodExpiresAt: null,
      revokedAt: revocationDate,
      latestTransactionId,
      productId,
    }
  }
  if (
    renewalGraceExpiresAt !== undefined &&
    renewalGraceExpiresAt.getTime() > now.getTime() &&
    effectiveExpiresAt.getTime() <= now.getTime()
  ) {
    return {
      status: 'grace_period',
      isTrial: isTxTrial,
      autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
      expiresAt: effectiveExpiresAt,
      gracePeriodExpiresAt: renewalGraceExpiresAt,
      revokedAt: null,
      latestTransactionId,
      productId,
    }
  }
  if (event.renewal?.isInBillingRetryPeriod === true && effectiveExpiresAt.getTime() <= now.getTime()) {
    return {
      status: 'billing_retry',
      isTrial: false,
      autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
      expiresAt: effectiveExpiresAt,
      gracePeriodExpiresAt: null,
      revokedAt: null,
      latestTransactionId,
      productId,
    }
  }
  if (effectiveExpiresAt.getTime() > now.getTime()) {
    return {
      status: 'active',
      isTrial: isTxTrial,
      autoRenewStatus: renewalAutoRenew ?? existing?.autoRenewStatus ?? true,
      expiresAt: effectiveExpiresAt,
      gracePeriodExpiresAt: null,
      revokedAt: null,
      latestTransactionId,
      productId,
    }
  }
  return {
    status: 'expired',
    isTrial: false,
    autoRenewStatus: renewalAutoRenew ?? false,
    expiresAt: effectiveExpiresAt,
    gracePeriodExpiresAt: null,
    revokedAt: null,
    latestTransactionId,
    productId,
  }
}

export async function applyBillingEvent(db: BillingDatabase, event: BillingEvent): Promise<ApplyBillingEventResult> {
  const now = event.now ?? new Date()
  const { renewal, transaction: purchase, notification } = event
  const invalid = notification ? 'INVALID_NOTIFICATION_PAYLOAD' : 'INVALID_TRANSACTION_PAYLOAD'
  if (
    purchase &&
    ((renewal?.originalTransactionId && renewal.originalTransactionId !== purchase.originalTransactionId) ||
      (renewal?.appAccountToken &&
        purchase.appAccountToken &&
        renewal.appAccountToken.toLowerCase() !== purchase.appAccountToken.toLowerCase()) ||
      (notification?.data?.bundleId && purchase.bundleId && purchase.bundleId !== notification.data.bundleId))
  )
    throw new AppError(invalid)

  return db.transaction(async (tx) => {
    let notificationRowId: string | undefined

    // -------------------------------------------------------------------------
    // 1. 通知幂等占位与 TEST 连通性通知快速通道
    // -------------------------------------------------------------------------
    if (event.notification) {
      const notificationUuid = event.notification.notificationUUID?.trim()
      const notificationType = event.notification.notificationType?.trim()
      if (!notificationUuid || !notificationType) {
        throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
      }

      const rawNotificationEnv =
        event.notification.data?.environment ??
        event.transaction?.environment ??
        event.renewal?.environment ??
        getBillingConfig().APPLE_BILLING_ENVIRONMENT
      const notificationEnv = normalizeAppleEnvironment(rawNotificationEnv)
      if (!notificationEnv) throw new AppError('INVALID_NOTIFICATION_PAYLOAD')

      const notificationSignedDate = new Date(
        event.notification.signedDate ?? event.transaction?.signedDate ?? now.getTime(),
      )
      const originalTransactionId =
        event.transaction?.originalTransactionId ?? event.renewal?.originalTransactionId ?? null

      const inserted = await tx
        .insert(appStoreNotifications)
        .values({
          notificationUuid,
          notificationType,
          subtype: event.notification.subtype ?? null,
          environment: notificationEnv,
          originalTransactionId,
          signedDate: notificationSignedDate,
          status: 'processed',
        })
        .onConflictDoNothing({ target: appStoreNotifications.notificationUuid })
        .returning({ id: appStoreNotifications.id })

      if (inserted.length === 0) {
        return {
          applied: false,
          duplicateNotification: true,
          userId: null,
        }
      }

      notificationRowId = inserted[0].id

      if (notificationType === NotificationTypeV2.TEST) {
        return {
          applied: false,
          duplicateNotification: false,
          notificationStatus: 'processed',
          userId: null,
        }
      }
    }

    const transaction = event.transaction
    const originalTransactionId = transaction?.originalTransactionId ?? event.renewal?.originalTransactionId
    if (!originalTransactionId) {
      if (notificationRowId) {
        await tx
          .update(appStoreNotifications)
          .set({ status: 'ignored_unknown_user' })
          .where(eq(appStoreNotifications.id, notificationRowId))
        return {
          applied: false,
          duplicateNotification: false,
          notificationStatus: 'ignored_unknown_user',
          userId: null,
        }
      }
      throw new AppError('INVALID_TRANSACTION_PAYLOAD')
    }

    // 同一 originalTransactionId 的并发事件串行化，防止首笔购买客户端同步与 Webhook 竞态建行
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${originalTransactionId}))`)

    const [existingSub] = await tx
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.originalTransactionId, originalTransactionId))

    // -------------------------------------------------------------------------
    // 2. 账号归属解析与跨账号防转移校验
    // -------------------------------------------------------------------------
    let resolvedUserId: string | null = null
    const payloadAppAccountToken = transaction?.appAccountToken ?? event.renewal?.appAccountToken

    if (event.source === 'client_sync') {
      if (!event.userId) throw new AppError('SESSION_REVOKED')
      const [activeUser] = await tx
        .select({ id: users.id, appAccountToken: users.appAccountToken })
        .from(users)
        .where(and(eq(users.id, event.userId), eq(users.status, 'active'), isNull(users.deletedAt)))
        .for('update')
      if (!activeUser) throw new AppError('SESSION_REVOKED')

      if (
        payloadAppAccountToken &&
        payloadAppAccountToken.trim().toLowerCase() !== activeUser.appAccountToken.toLowerCase()
      ) {
        const [previousOwner] = await tx
          .select({ deletedAt: users.deletedAt })
          .from(users)
          .where(and(eq(users.appAccountToken, payloadAppAccountToken.toLowerCase()), eq(users.status, 'deleted')))
        const bound = existingSub?.userId === activeUser.id
        const canRestore =
          event.restore &&
          !existingSub &&
          previousOwner?.deletedAt &&
          transaction?.signedDate &&
          transaction.signedDate >= previousOwner.deletedAt.getTime() &&
          transaction.expiresDate &&
          transaction.expiresDate > now.getTime() &&
          !transaction.revocationDate
        if (!previousOwner || (!bound && !canRestore)) throw new AppError('TRANSACTION_ACCOUNT_MISMATCH')
      }

      if (existingSub && existingSub.userId !== activeUser.id) {
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, existingSub.userId), eq(users.status, 'active'), isNull(users.deletedAt)))
        if (owner) {
          throw new AppError('TRANSACTION_OWNED_BY_ANOTHER_ACCOUNT')
        }
      }

      resolvedUserId = activeUser.id
    } else {
      // 反查顺序：已有订阅 user_id -> 显式传入 userId（对账）-> appAccountToken 活跃账号
      if (existingSub) {
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, existingSub.userId), eq(users.status, 'active'), isNull(users.deletedAt)))
          .for('update')
        if (owner) resolvedUserId = owner.id
      }
      if (!resolvedUserId && event.userId) {
        const [candidate] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, event.userId), eq(users.status, 'active'), isNull(users.deletedAt)))
          .for('update')
        if (candidate) resolvedUserId = candidate.id
      }
      if (!resolvedUserId && payloadAppAccountToken && UUID_REGEX.test(payloadAppAccountToken.trim())) {
        const [tokenUser] = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.appAccountToken, payloadAppAccountToken.trim().toLowerCase()),
              eq(users.status, 'active'),
              isNull(users.deletedAt),
            ),
          )
          .for('update')
        if (tokenUser) resolvedUserId = tokenUser.id
      }

      if (!resolvedUserId) {
        if (notificationRowId) {
          await tx
            .update(appStoreNotifications)
            .set({ status: 'ignored_unknown_user' })
            .where(eq(appStoreNotifications.id, notificationRowId))
          return {
            applied: false,
            duplicateNotification: false,
            notificationStatus: 'ignored_unknown_user',
            userId: null,
          }
        }
        return {
          applied: false,
          duplicateNotification: false,
          userId: null,
        }
      }
    }

    // -------------------------------------------------------------------------
    // 3. 交易流水幂等写入
    // -------------------------------------------------------------------------
    const rawEnvironment =
      transaction?.environment ??
      event.notification?.data?.environment ??
      event.renewal?.environment ??
      existingSub?.environment ??
      getBillingConfig().APPLE_BILLING_ENVIRONMENT
    const environment = normalizeAppleEnvironment(rawEnvironment)
    if (!environment || (existingSub && existingSub.environment !== environment)) {
      throw new AppError(event.notification ? 'INVALID_NOTIFICATION_PAYLOAD' : 'INVALID_TRANSACTION_PAYLOAD')
    }

    let newTransaction = false
    const offerType = transaction?.offerType !== undefined ? Number(transaction.offerType) : null
    const expiresDate = transaction?.expiresDate !== undefined ? new Date(transaction.expiresDate) : null
    const revocationDate = transaction?.revocationDate !== undefined ? new Date(transaction.revocationDate) : null
    const revocationReason = transaction?.revocationReason !== undefined ? Number(transaction.revocationReason) : null

    if (transaction) {
      if (!transaction.transactionId || !transaction.productId) {
        throw new AppError(event.notification ? 'INVALID_NOTIFICATION_PAYLOAD' : 'INVALID_TRANSACTION_PAYLOAD')
      }
      await freezeProductTerms(tx, environment, transaction.productId)
      const purchaseDate = new Date(transaction.purchaseDate ?? now.getTime())
      const txSignedDate = new Date(transaction.signedDate ?? event.notification?.signedDate ?? now.getTime())

      const insertedTransaction = await tx
        .insert(appStoreTransactions)
        .values({
          userId: resolvedUserId,
          originalTransactionId,
          transactionId: transaction.transactionId,
          productId: transaction.productId,
          environment,
          offerType,
          purchaseDate,
          expiresDate,
          revocationDate,
          revocationReason,
          signedDate: txSignedDate,
          source: event.source,
        })
        .onConflictDoNothing({ target: appStoreTransactions.transactionId })
        .returning({ id: appStoreTransactions.id })
      newTransaction = insertedTransaction.length > 0
      if (!newTransaction) {
        const [previous] = await tx
          .select()
          .from(appStoreTransactions)
          .where(eq(appStoreTransactions.transactionId, transaction.transactionId))
        if (
          !previous ||
          previous.userId !== resolvedUserId ||
          previous.originalTransactionId !== originalTransactionId ||
          previous.environment !== environment ||
          previous.productId !== transaction.productId
        )
          throw new AppError(invalid)
      }
    }

    // -------------------------------------------------------------------------
    // 4. 签名时间单调性校验与退款强制生效
    // -------------------------------------------------------------------------
    const eventSignedDate =
      event.notification?.signedDate !== undefined
        ? new Date(event.notification.signedDate)
        : event.source !== 'client_sync' &&
            event.renewal?.signedDate !== undefined &&
            transaction?.signedDate !== undefined
          ? new Date(Math.max(transaction.signedDate, event.renewal.signedDate))
          : new Date(transaction?.signedDate ?? event.renewal?.signedDate ?? now.getTime())

    const isForcedRevocation =
      revocationDate !== null &&
      (event.source !== 'notification' ||
        event.notification?.notificationType === NotificationTypeV2.REFUND ||
        event.notification?.notificationType === NotificationTypeV2.REVOKE)

    // 客户端重放同周期交易不能清除退款或覆盖通知状态。
    const clientReplay =
      event.source === 'client_sync' &&
      existingSub &&
      ((existingSub.latestTransactionId === transaction?.transactionId &&
        (existingSub.status === 'revoked' ||
          existingSub.status === 'grace_period' ||
          existingSub.status === 'billing_retry')) ||
        (expiresDate && expiresDate < existingSub.expiresAt) ||
        (eventSignedDate <= existingSub.lastSignedDate &&
          existingSub.latestTransactionId === transaction?.transactionId))
    if (existingSub && (clientReplay || eventSignedDate < existingSub.lastSignedDate) && !isForcedRevocation) {
      if (notificationRowId) {
        await tx
          .update(appStoreNotifications)
          .set({ status: 'ignored_stale' })
          .where(eq(appStoreNotifications.id, notificationRowId))
      }
      return {
        applied: false,
        duplicateNotification: false,
        ...(notificationRowId ? { notificationStatus: 'ignored_stale' as const } : {}),
        userId: resolvedUserId,
        subscriptionStatus: existingSub.status as SubscriptionStatus,
      }
    }

    if (!existingSub && !transaction) {
      if (notificationRowId) {
        await tx
          .update(appStoreNotifications)
          .set({ status: 'ignored_unknown_user' })
          .where(eq(appStoreNotifications.id, notificationRowId))
        return {
          applied: false,
          duplicateNotification: false,
          notificationStatus: 'ignored_unknown_user',
          userId: resolvedUserId,
        }
      }
      throw new AppError('INVALID_TRANSACTION_PAYLOAD')
    }

    // -------------------------------------------------------------------------
    // 5. 状态机计算并写入 subscriptions 主表
    // -------------------------------------------------------------------------
    const next = computeNextSubscriptionState({
      event,
      existing: existingSub,
      now,
      eventSignedDate,
      transactionId: transaction?.transactionId,
      productId: transaction?.productId,
      offerType,
      expiresDate,
      revocationDate,
    })

    if (existingSub) {
      await tx
        .update(subscriptions)
        .set({
          userId: resolvedUserId,
          environment,
          latestTransactionId: next.latestTransactionId,
          productId: next.productId,
          status: next.status,
          isTrial: next.isTrial,
          autoRenewStatus: next.autoRenewStatus,
          expiresAt: next.expiresAt,
          gracePeriodExpiresAt: next.gracePeriodExpiresAt,
          revokedAt: next.revokedAt,
          lastSignedDate: maxDate(existingSub.lastSignedDate, eventSignedDate),
          updatedAt: now,
        })
        .where(eq(subscriptions.id, existingSub.id))
    } else {
      await tx.insert(subscriptions).values({
        userId: resolvedUserId,
        provider: 'apple',
        environment,
        originalTransactionId,
        latestTransactionId: next.latestTransactionId,
        productId: next.productId,
        status: next.status,
        isTrial: next.isTrial,
        autoRenewStatus: next.autoRenewStatus,
        expiresAt: next.expiresAt,
        gracePeriodExpiresAt: next.gracePeriodExpiresAt,
        revokedAt: next.revokedAt,
        lastSignedDate: eventSignedDate,
        updatedAt: now,
      })
    }

    if (next.status === 'grace_period' && next.gracePeriodExpiresAt) {
      await tx
        .update(userVouchers)
        .set({ expiresAt: next.gracePeriodExpiresAt })
        .where(
          and(
            eq(userVouchers.userId, resolvedUserId),
            eq(userVouchers.sourceKind, 'pro_subscription_cycle'),
            eq(userVouchers.expiresAt, next.expiresAt),
          ),
        )
    }

    if (
      newTransaction &&
      transaction?.transactionId &&
      !event.restore &&
      next.status === 'active' &&
      next.expiresAt > now &&
      next.latestTransactionId === transaction.transactionId
    ) {
      const firstPaid = existingSub?.isTrial || transaction.transactionId === originalTransactionId
      await marketingService.onEventInTx(tx, {
        userId: resolvedUserId,
        now,
        eventKey: transaction.transactionId,
        event: next.isTrial ? 'trial_started' : firstPaid ? 'first_paid' : 'paid_renewal',
      })
    }

    return {
      applied: true,
      duplicateNotification: false,
      ...(notificationRowId ? { notificationStatus: 'processed' as const } : {}),
      userId: resolvedUserId,
      subscriptionStatus: next.status,
    }
  })
}
