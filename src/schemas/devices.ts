/**
 * [INPUT]: 使用 Zod 校验设备登记与解绑参数，定义推送设备与发件箱枚举及载荷契约。
 * [OUTPUT]: 导出设备平台、APNs 环境、停用原因、发件箱事件/状态常量、PushPayload 类型与 Zod Schema。
 * [POS]: 供数据库表定义、设备路由、设备服务、APNs 发送器与 Worker 发件箱共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const DEVICE_PLATFORMS = ['ios'] as const
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number]

export const APNS_ENVIRONMENTS = ['sandbox', 'production'] as const
export type ApnsEnvironment = (typeof APNS_ENVIRONMENTS)[number]

export const DEVICE_DISABLED_REASONS = [
  'logout',
  'session_revoked',
  'token_reassigned',
  'apns_unregistered',
  'bad_token',
  'user_unbind',
  'account_deleted',
] as const
export type DeviceDisabledReason = (typeof DEVICE_DISABLED_REASONS)[number]

export const PUSH_EVENT_TYPES = ['recipe_generate_succeeded', 'meal_analysis_succeeded'] as const
export type PushEventType = (typeof PUSH_EVENT_TYPES)[number]

export const PUSH_TARGET_ENTITY_TYPES = ['recipe', 'meal'] as const
export type PushTargetEntityType = (typeof PUSH_TARGET_ENTITY_TYPES)[number]

export const PUSH_OUTBOX_STATUSES = ['pending', 'sent', 'skipped', 'failed'] as const
export type PushOutboxStatus = (typeof PUSH_OUTBOX_STATUSES)[number]

export type PushPayload = {
  title: string
  body: string
  route: {
    entityType: PushTargetEntityType
    entityId: string
    jobId: string
    mealLocalDate?: string
  }
}

export const registerDeviceSchema = z
  .object({
    pushToken: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{64,256}$/, 'pushToken 必须为 64-256 位十六进制字符串')
      .transform((value) => value.toLowerCase()),
    apnsEnvironment: z.enum(APNS_ENVIRONMENTS),
    bundleId: z.string().trim().min(1).max(200),
  })
  .strict()

export const deviceIdParamSchema = z
  .object({
    id: z.uuid(),
  })
  .strict()

export type RegisterDeviceInput = z.infer<typeof registerDeviceSchema>
