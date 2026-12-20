/**
 * [INPUT]: 使用媒体仓储的批次查询和对象存储删除。
 * [OUTPUT]: 提供单次媒体回收和可停止的周期调度。
 * [POS]: 先标记过期孤儿资产，再补偿物理删除。Worker 停机取消对象删除并等待回收退出。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { workerLogger } from '../lib/logger.js'
import type { ObjectStorage } from '../lib/object-storage.js'
import type { createMediaRepository } from '../repositories/media-repository.js'
import { createMediaObjectCleanup } from './media-service.js'

const orphanTtlMs = 24 * 60 * 60 * 1000
const sweepIntervalMs = 15 * 60 * 1000
const batchSize = 100
const deleteTimeoutMs = 30_000

type Repository = Pick<
  ReturnType<typeof createMediaRepository>,
  'expireOrphanPendingAssets' | 'expireOrphanReadyAssets' | 'listPendingStorageDeletes' | 'markStorageDeleted'
>

export function createMediaGcService(repo: Repository, storage: Pick<ObjectStorage, 'deleteObject'>) {
  return async function sweep(now = new Date(), signal?: AbortSignal) {
    const cleanUpObject = createMediaObjectCleanup(repo, {
      deleteObject(objectKey) {
        const timeout = AbortSignal.timeout(deleteTimeoutMs)
        return storage.deleteObject(objectKey, signal ? AbortSignal.any([signal, timeout]) : timeout)
      },
    })
    const cutoff = new Date(now.getTime() - orphanTtlMs)
    while (!signal?.aborted) {
      if ((await repo.expireOrphanPendingAssets(cutoff, batchSize)) < batchSize) break
    }
    while (!signal?.aborted) {
      if ((await repo.expireOrphanReadyAssets(cutoff, batchSize)) < batchSize) break
    }

    // 按资产 ID 前进。单个失败留到下一轮，当前轮继续清理后续对象。
    let afterId: string | undefined
    while (!signal?.aborted) {
      const batch = await repo.listPendingStorageDeletes(batchSize, afterId)
      for (const { id, objectKey } of batch) {
        if (signal?.aborted) return
        await cleanUpObject(id, objectKey)
        afterId = id
      }
      if (batch.length < batchSize) return
    }
  }
}

export function startMediaGc(sweep: ReturnType<typeof createMediaGcService>, intervalMs = sweepIntervalMs) {
  const controller = new AbortController()
  let running: Promise<void> | undefined

  function run() {
    if (running) return
    running = sweep(new Date(), controller.signal)
      .catch(() => workerLogger.warn({ event: 'media_gc_sweep_failed', errorCode: 'MEDIA_GC_SWEEP_FAILED' }))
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
