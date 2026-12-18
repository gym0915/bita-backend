/**
 * [INPUT]: 使用设备仓储与允许的 Bundle ID 列表配置。
 * [OUTPUT]: 提供设备登记与解绑业务方法。
 * [POS]: 推送设备业务层，校验 Bundle ID 归属与跨账号访问边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { AppError } from '../lib/errors.js'
import type { DeviceRepository } from '../repositories/device-repository.js'
import type { RegisterDeviceInput } from '../schemas/devices.js'

export function createDeviceService(
  repository: DeviceRepository,
  options: { allowedBundleIds?: readonly string[] } = {},
) {
  const allowedBundleIds = options.allowedBundleIds?.length ? new Set(options.allowedBundleIds) : null

  return {
    async registerDevice(
      auth: { userId: string; sessionId: string; installationId: string },
      input: RegisterDeviceInput,
    ) {
      if (allowedBundleIds && !allowedBundleIds.has(input.bundleId)) {
        throw new AppError('VALIDATION_ERROR', '不支持的 Bundle ID')
      }
      const device = await repository.upsertDevice({
        userId: auth.userId,
        sessionId: auth.sessionId,
        installationId: auth.installationId,
        pushToken: input.pushToken,
        apnsEnvironment: input.apnsEnvironment,
        bundleId: input.bundleId,
      })
      return {
        device: {
          id: device.id,
          installationId: device.installationId,
          apnsEnvironment: device.apnsEnvironment,
          enabled: device.enabled,
          updatedAt: device.updatedAt.toISOString(),
        },
      }
    },
    async unbindDevice(userId: string, deviceId: string) {
      const removed = await repository.unbindDevice(userId, deviceId)
      if (!removed) throw new AppError('DEVICE_NOT_FOUND')
    },
  }
}

export type DeviceService = ReturnType<typeof createDeviceService>
