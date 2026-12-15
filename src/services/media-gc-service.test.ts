/**
 * [INPUT]: 使用模拟媒体仓储、对象存储及计时器。
 * [OUTPUT]: 验证孤儿资产过期时点、物理删除、批次推进和停机等待。
 * [POS]: 无需数据库、S3 和 Worker 进程即可验证调度。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMediaGcService, startMediaGc } from './media-gc-service.js'

test('GC 按 24 小时阈值扫过多批次，失败对象留给下一轮', async (t) => {
  const now = new Date('2026-12-15T00:00:00Z')
  const objects = new Map(
    Array.from({ length: 101 }, (_, index) => {
      const id = String(index).padStart(3, '0')
      return [id, { id, objectKey: `对象-${id}` }]
    }),
  )
  const orphanReady = { id: '101', objectKey: '对象-101' }
  const steps: string[] = []
  const warn = t.mock.method(console, 'warn', () => {})
  const expirePending = t.mock.fn(async (_cutoff: Date, limit: number) => {
    steps.push('pending')
    return expirePending.mock.callCount() === 0 ? limit : 0
  })
  const expireReady = t.mock.fn(async (_cutoff: Date, limit: number) => {
    steps.push('ready')
    if (expireReady.mock.callCount() === 0) return limit
    objects.set(orphanReady.id, orphanReady)
    return 1
  })
  const list = t.mock.fn(async (limit: number, afterId?: string) => {
    steps.push('list')
    return [...objects.values()].filter(({ id }) => afterId === undefined || id > afterId).slice(0, limit)
  })
  const deleteObject = t.mock.fn(async (key: string) => {
    if (key === '对象-000') throw new Error(key)
  })
  const sweep = createMediaGcService(
    {
      expireOrphanPendingAssets: expirePending,
      expireOrphanReadyAssets: expireReady,
      listPendingStorageDeletes: list,
      async markStorageDeleted(id) {
        objects.delete(id)
      },
    },
    { deleteObject },
  )
  await sweep(now)
  assert.deepEqual(steps, ['pending', 'pending', 'ready', 'ready', 'list', 'list'])
  for (const call of [...expirePending.mock.calls, ...expireReady.mock.calls]) {
    assert.equal(call.arguments[0].toISOString(), '2026-12-14T00:00:00.000Z')
  }
  assert.equal(list.mock.callCount(), 2)
  assert.ok(deleteObject.mock.calls.some(({ arguments: [key] }) => key === orphanReady.objectKey))
  assert.deepEqual([...objects.keys()], ['000'])
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /对象-000/)
})

test('GC 启动即运行，周期任务不重叠，停机清理计时器并等待当前任务', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let finish: () => void = () => {}
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  let signal: AbortSignal | undefined
  const sweep = t.mock.fn(async (_now?: Date, currentSignal?: AbortSignal) => {
    signal = currentSignal
    await pending
  })
  const stop = startMediaGc(sweep, 100)
  assert.equal(sweep.mock.callCount(), 1)
  t.mock.timers.tick(300)
  assert.equal(sweep.mock.callCount(), 1)

  let stopped = false
  const stopping = stop().then(() => {
    stopped = true
  })
  assert.equal(signal?.aborted, true)
  await Promise.resolve()
  assert.equal(stopped, false)
  finish()
  await stopping
  t.mock.timers.tick(300)
  assert.equal(sweep.mock.callCount(), 1)
})
