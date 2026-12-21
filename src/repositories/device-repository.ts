/**
 * [INPUT]: 使用账号锁、Drizzle 连接、userDevices 表及设备停用原因类型。
 * [OUTPUT]: 提供设备登记 Upsert（含同机切号抢占停用）、解绑、查询活跃设备及按账号停用方法。
 * [POS]: 推送设备数据访问层。被 device-service 和 push-dispatcher-service 调用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, ne } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { userDevices } from '../db/schema.js'
import type { ApnsEnvironment, DeviceDisabledReason } from '../schemas/devices.js'

import { lockUserForSync } from './sync-account-lock.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export async function disableAllUserDevices(
  tx: Transaction | Database,
  userId: string,
  reason: DeviceDisabledReason,
  now = new Date(),
) {
  await tx
    .update(userDevices)
    .set({
      enabled: false,
      disabledReason: reason,
      disabledAt: now,
      updatedAt: now,
    })
    .where(and(eq(userDevices.userId, userId), eq(userDevices.enabled, true)))
}

export function createDeviceRepository(db: Database) {
  return {
    upsertDevice(input: {
      userId: string
      sessionId: string
      installationId: string
      pushToken: string
      apnsEnvironment: ApnsEnvironment
      bundleId: string
    }) {
      return db.transaction(async (tx) => {
        await lockUserForSync(tx, input.userId)
        const now = new Date()
        await tx
          .update(userDevices)
          .set({
            enabled: false,
            disabledReason: 'token_reassigned',
            disabledAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(userDevices.pushToken, input.pushToken),
              eq(userDevices.enabled, true),
              ne(userDevices.userId, input.userId),
            ),
          )

        const [device] = await tx
          .insert(userDevices)
          .values({
            userId: input.userId,
            sessionId: input.sessionId,
            installationId: input.installationId,
            platform: 'ios',
            apnsEnvironment: input.apnsEnvironment,
            bundleId: input.bundleId,
            pushToken: input.pushToken,
            enabled: true,
            disabledReason: null,
            lastSeenAt: now,
            disabledAt: null,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [userDevices.userId, userDevices.installationId],
            set: {
              sessionId: input.sessionId,
              apnsEnvironment: input.apnsEnvironment,
              bundleId: input.bundleId,
              pushToken: input.pushToken,
              enabled: true,
              disabledReason: null,
              lastSeenAt: now,
              disabledAt: null,
              updatedAt: now,
            },
          })
          .returning()
        return device
      })
    },
    async unbindDevice(userId: string, deviceId: string) {
      const [existing] = await db
        .select({ id: userDevices.id, enabled: userDevices.enabled })
        .from(userDevices)
        .where(and(eq(userDevices.id, deviceId), eq(userDevices.userId, userId)))
        .limit(1)
      if (!existing) return false
      if (existing.enabled) {
        const now = new Date()
        await db
          .update(userDevices)
          .set({
            enabled: false,
            disabledReason: 'user_unbind',
            disabledAt: now,
            updatedAt: now,
          })
          .where(and(eq(userDevices.id, deviceId), eq(userDevices.userId, userId)))
      }
      return true
    },
    listEnabledDevices(userId: string) {
      return db
        .select()
        .from(userDevices)
        .where(and(eq(userDevices.userId, userId), eq(userDevices.enabled, true)))
    },
    async disableDevice(deviceId: string, reason: DeviceDisabledReason) {
      const now = new Date()
      await db
        .update(userDevices)
        .set({
          enabled: false,
          disabledReason: reason,
          disabledAt: now,
          updatedAt: now,
        })
        .where(and(eq(userDevices.id, deviceId), eq(userDevices.enabled, true)))
    },
    disableAllUserDevices(tx: Transaction | Database, userId: string, reason: DeviceDisabledReason) {
      return disableAllUserDevices(tx, userId, reason)
    },
  }
}

export type DeviceRepository = ReturnType<typeof createDeviceRepository>
