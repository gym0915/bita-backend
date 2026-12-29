/**
 * [INPUT]: 依赖计费服务与统一日志及错误契约。
 * [OUTPUT]: 导出 createNotificationRoutes(db) 路由工厂，注册公开的 POST /billing/apple/notifications Webhook。
 * [POS]: 挂载于 /api/v1，接收 Apple Server Notifications V2，委托计费服务验签和落库。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { z } from 'zod'
import type { createDatabase } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { apiLogger } from '../lib/logger.js'
import { receiveNotification } from '../services/billing-service.js'

const bodySchema = z.object({ signedPayload: z.string().trim().min(1) })
export function createNotificationRoutes(db: ReturnType<typeof createDatabase>['db']) {
  const routes = new Hono()
  routes.post('/billing/apple/notifications', async (c) => {
    try {
      const parsed = bodySchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
      await receiveNotification(db, parsed.data.signedPayload)
      return c.json({ status: 'ok' })
    } catch (error) {
      if (error instanceof AppError && error.code === 'INVALID_NOTIFICATION_PAYLOAD')
        apiLogger.warn({ event: 'apple_notification_rejected', errorCode: error.code })
      throw error
    }
  })
  return routes
}
