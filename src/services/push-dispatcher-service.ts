/**
 * [INPUT]: 使用 push-outbox 仓储、device 仓储与 APNs 客户端。
 * [OUTPUT]: 提供发件箱批量消费服务与定时轮询启动/停止函数。
 * [POS]: Worker 推送消费核心。负责设备自愈停用、指数退避重试与带 requestId 的脱敏结构化日志。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { workerLogger } from '../lib/logger.js'
import type { DeviceRepository } from '../repositories/device-repository.js'
import type { PushOutboxRepository } from '../repositories/push-outbox-repository.js'
import type { ApnsClient } from './apns-client.js'

const RETRY_BACKOFF_MS = [10_000, 30_000, 120_000] as const

export function getRetryDelayMs(attemptCount: number) {
  const index = Math.min(Math.max(attemptCount - 1, 0), RETRY_BACKOFF_MS.length - 1)
  return RETRY_BACKOFF_MS[index]
}

export function createPushDispatcherService(
  outboxRepo: PushOutboxRepository,
  deviceRepo: DeviceRepository,
  apnsClient: ApnsClient,
  log: (entry: { event: string; requestId?: string; [key: string]: unknown }) => void = (entry) =>
    workerLogger.info(entry),
) {
  return {
    async processBatch(limit = 20, now = new Date()) {
      const items = await outboxRepo.claimPendingBatch(limit, 60_000, now)
      for (const item of items) {
        const devices = await deviceRepo.listEnabledDevices(item.userId)
        if (devices.length === 0) {
          await outboxRepo.markSkipped(item.id, item.attemptCount, 'NO_ACTIVE_DEVICE', now)
          continue
        }

        const nextAttemptCount = item.attemptCount + 1
        let anySucceeded = false
        let anyRetryable = false
        let allInvalidToken = true
        let lastErrorCode = 'APNS_SEND_FAILED'

        for (const device of devices) {
          const result = await apnsClient.send({
            deviceToken: device.pushToken,
            apnsEnvironment: device.apnsEnvironment,
            bundleId: device.bundleId,
            payload: item.payloadJson,
          })

          log({
            event: 'push_delivery_attempt',
            requestId: item.traceId ?? undefined,
            pushId: item.id,
            jobId: item.jobId,
            apnsStatus: result.status,
            apnsReason: result.ok ? 'OK' : result.reason,
            tokenPrefix: device.pushToken.slice(0, 6),
          })

          if (result.ok) {
            anySucceeded = true
            allInvalidToken = false
            continue
          }

          lastErrorCode = result.reason
          if (result.permanentInvalidToken) {
            const disableReason = result.reason === 'Unregistered' ? 'apns_unregistered' : 'bad_token'
            await deviceRepo.disableDevice(device.id, disableReason)
          } else {
            allInvalidToken = false
            if (result.retryable) anyRetryable = true
          }
        }

        if (anySucceeded) {
          await outboxRepo.markSent(item.id, nextAttemptCount, now)
        } else if (allInvalidToken) {
          await outboxRepo.markSkipped(item.id, nextAttemptCount, lastErrorCode, now)
        } else if (anyRetryable && nextAttemptCount < item.maxAttempts) {
          const nextAttemptAt = new Date(now.getTime() + getRetryDelayMs(nextAttemptCount))
          await outboxRepo.markRetry(item.id, nextAttemptCount, lastErrorCode, nextAttemptAt, now)
        } else {
          await outboxRepo.markFailed(item.id, nextAttemptCount, lastErrorCode, now)
        }
      }
      return items.length
    },
  }
}

export type PushDispatcherService = ReturnType<typeof createPushDispatcherService>

export function startPushDispatcher(
  service: PushDispatcherService,
  pollIntervalMs = 2000,
  onError: () => void = () => {},
) {
  let stopped = false
  let running: Promise<void> | null = null
  let timer: NodeJS.Timeout | undefined

  const scheduleNext = () => {
    if (stopped) return
    timer = setTimeout(() => {
      running = service
        .processBatch()
        .then(() => undefined)
        .catch(() => {
          onError()
        })
        .finally(() => {
          running = null
          scheduleNext()
        })
    }, pollIntervalMs)
    timer.unref()
  }

  scheduleNext()

  return async () => {
    stopped = true
    if (timer) clearTimeout(timer)
    if (running) await running
  }
}
