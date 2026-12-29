/**
 * [INPUT]: 依赖订阅配置、Apple 计费验签器、计费仓储与统一日志及错误契约。
 * [OUTPUT]: 导出 createNotificationRoutes(db) 路由工厂，注册公开的 POST /billing/apple/notifications Webhook。
 * [POS]: 挂载于 /api/v1，接收 Apple Server Notifications V2，强制验签后委托计费仓储执行幂等与状态机落库。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { getBillingConfig } from '../config.js'
import type { createDatabase } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { apiLogger, type Logger } from '../lib/logger.js'
import { applyBillingEvent } from '../repositories/billing-repository.js'
import { verifyNotification, verifyRenewal, verifyTransaction } from '../services/apple-billing-verifier.js'

type Database = ReturnType<typeof createDatabase>['db']

const appleNotificationBodySchema = z.object({
  signedPayload: z.string().trim().min(1),
})

export type NotificationRouteDeps = {
  getBillingConfig?: typeof getBillingConfig
  verifyNotification?: typeof verifyNotification
  verifyTransaction?: typeof verifyTransaction
  verifyRenewal?: typeof verifyRenewal
  applyBillingEvent?: typeof applyBillingEvent
  logger?: Logger
}

function logRejectedNotification(logger: Logger, stage: string, error?: unknown) {
  logger.warn({
    event: 'apple_notification_rejected',
    errorCode: 'INVALID_NOTIFICATION_PAYLOAD',
    stage,
    ...(error instanceof Error ? { errorName: error.name } : {}),
    ...(error instanceof AppError ? { innerErrorCode: error.code } : {}),
  })
}

export function createNotificationRoutes(db: Database, deps: NotificationRouteDeps = {}) {
  const readBillingConfig = deps.getBillingConfig ?? getBillingConfig
  const decodeNotification = deps.verifyNotification ?? verifyNotification
  const decodeTransaction = deps.verifyTransaction ?? verifyTransaction
  const decodeRenewal = deps.verifyRenewal ?? verifyRenewal
  const persistBillingEvent = deps.applyBillingEvent ?? applyBillingEvent
  const logger = deps.logger ?? apiLogger

  const routes = new Hono()

  routes.post('/billing/apple/notifications', async (c) => {
    const billingConfig = readBillingConfig()
    if (billingConfig.APPLE_BILLING_MODE === 'disabled') {
      throw new AppError('BILLING_UNAVAILABLE')
    }

    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch (error) {
      logRejectedNotification(logger, 'parse_json', error)
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }

    const parsedBody = appleNotificationBodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      logRejectedNotification(logger, 'validate_body')
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }

    let notification: Awaited<ReturnType<typeof verifyNotification>>
    try {
      notification = await decodeNotification(parsedBody.data.signedPayload)
    } catch (error) {
      if (error instanceof AppError && error.code === 'BILLING_UNAVAILABLE') throw error
      logRejectedNotification(logger, 'verify_notification', error)
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }

    if (
      !notification.notificationUUID?.trim() ||
      !notification.notificationType?.trim() ||
      typeof notification.signedDate !== 'number' ||
      !Number.isFinite(notification.signedDate)
    ) {
      logRejectedNotification(logger, 'validate_notification_fields')
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }

    if (notification.notificationType === 'TEST') {
      await persistBillingEvent(db, {
        source: 'notification',
        notification,
      })
      logger.info({
        event: 'apple_notification_processed',
        notificationUuid: notification.notificationUUID,
        notificationType: notification.notificationType,
        ...(notification.data?.environment ? { environment: notification.data.environment } : {}),
      })
      return c.json({ status: 'ok' }, 200)
    }

    const signedTransactionInfo = notification.data?.signedTransactionInfo?.trim()
    if (!signedTransactionInfo) {
      logRejectedNotification(logger, 'missing_signed_transaction')
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }

    let transaction: Awaited<ReturnType<typeof verifyTransaction>>
    try {
      transaction = await decodeTransaction(signedTransactionInfo)
    } catch (error) {
      if (error instanceof AppError && error.code === 'BILLING_UNAVAILABLE') throw error
      logRejectedNotification(logger, 'verify_transaction', error)
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }

    let renewal: Awaited<ReturnType<typeof verifyRenewal>> | undefined
    const signedRenewalInfo = notification.data?.signedRenewalInfo?.trim()
    if (signedRenewalInfo) {
      try {
        renewal = await decodeRenewal(signedRenewalInfo)
      } catch (error) {
        if (error instanceof AppError && error.code === 'BILLING_UNAVAILABLE') throw error
        logRejectedNotification(logger, 'verify_renewal', error)
        throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
      }
    }

    await persistBillingEvent(db, {
      source: 'notification',
      notification,
      transaction,
      ...(renewal ? { renewal } : {}),
    })

    logger.info({
      event: 'apple_notification_processed',
      notificationUuid: notification.notificationUUID,
      notificationType: notification.notificationType,
      ...(notification.subtype ? { subtype: notification.subtype } : {}),
      ...(notification.data?.environment ? { environment: notification.data.environment } : {}),
    })

    return c.json({ status: 'ok' }, 200)
  })

  return routes
}
