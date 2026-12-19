/**
 * [INPUT]: 使用任务仓储的超时收口方法与排队/处理中超时阈值。
 * [OUTPUT]: 提供单用户懒判定、全库分批扫盘和可停止的周期调度。
 * [POS]: 由 API 进程挂载，兜底 Worker 停止或崩溃导致的排队超时和僵尸处理中任务。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { apiLogger } from '../lib/logger.js'
import {
  type createJobRepository,
  type ExpiredJobRecord,
  JOB_TIMEOUT_ERRORS,
  type JobTimeoutThresholds,
} from '../repositories/job-repository.js'

const defaultBatchSize = 100
const maxBatchesPerSweep = 100

type TimeoutSource = 'lazy' | 'sweeper'
type Repository = Pick<ReturnType<typeof createJobRepository>, 'expireUserTimedOutJobs' | 'expireTimedOutJobs'>

export function logJobTimeoutEvents(expired: ExpiredJobRecord[], source: TimeoutSource) {
  for (const item of expired) {
    apiLogger.info({
      event: JOB_TIMEOUT_ERRORS[item.kind].event,
      jobId: item.jobId,
      jobType: item.jobType,
      status: 'failed',
      errorCode: item.errorCode,
      source,
    })
  }
}

export function createJobTimeoutSweeper(
  repository: Repository,
  thresholds: JobTimeoutThresholds,
  batchSize = defaultBatchSize,
) {
  return {
    async expireUser(userId: string, now = new Date()) {
      const expired = await repository.expireUserTimedOutJobs(userId, thresholds, now)
      logJobTimeoutEvents(expired, 'lazy')
      return expired
    },
    async sweep(now = new Date(), signal?: AbortSignal) {
      const allExpired: ExpiredJobRecord[] = []
      for (let batch = 0; batch < maxBatchesPerSweep && !signal?.aborted; batch += 1) {
        const { scannedCount, expired } = await repository.expireTimedOutJobs(thresholds, now, batchSize)
        logJobTimeoutEvents(expired, 'sweeper')
        allExpired.push(...expired)
        if (scannedCount < batchSize || expired.length === 0) break
      }
      return allExpired
    },
  }
}

export function startJobTimeoutSweeper(sweep: ReturnType<typeof createJobTimeoutSweeper>['sweep'], intervalMs: number) {
  if (intervalMs <= 0) return async () => {}

  const controller = new AbortController()
  let running: Promise<unknown> | undefined

  function run() {
    if (running) return
    running = sweep(new Date(), controller.signal)
      .catch(() => apiLogger.warn({ event: 'job_timeout_sweep_failed', errorCode: 'JOB_TIMEOUT_SWEEP_FAILED' }))
      .finally(() => {
        running = undefined
      })
  }

  run()
  const timer = setInterval(run, intervalMs)

  return async function stop() {
    clearInterval(timer)
    controller.abort()
    await running
  }
}
