/**
 * [INPUT]: 使用模拟任务仓储、计时器和日志间谍。
 * [OUTPUT]: 验证单用户懒判定日志、多批次扫盘停止条件与周期调度停机行为。
 * [POS]: 无需数据库和队列即可验证超时扫盘的调度边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type ExpiredJobRecord, JOB_TIMEOUT_ERRORS } from '../repositories/job-repository.js'
import { createJobTimeoutSweeper, startJobTimeoutSweeper } from './job-timeout-sweeper.js'

const thresholds = { queueTimeoutMs: 120_000, processingStaleMs: 480_000 }

test('单用户懒判定按超时类型输出结构化日志', async (t) => {
  const logs: string[] = []
  t.mock.method(console, 'log', (line: string) => logs.push(line))
  const expired: ExpiredJobRecord[] = [
    { jobId: 'job-1', jobType: 'recipe_generate', kind: 'queued', errorCode: JOB_TIMEOUT_ERRORS.queued.code },
    { jobId: 'job-2', jobType: 'meal_edit', kind: 'processing', errorCode: JOB_TIMEOUT_ERRORS.processing.code },
  ]
  const expireUserTimedOutJobs = t.mock.fn(async () => expired)
  const sweeper = createJobTimeoutSweeper(
    {
      expireUserTimedOutJobs,
      expireTimedOutJobs: async () => ({ scannedCount: 0, expired: [] }),
    },
    thresholds,
  )

  const now = new Date('2026-12-17T04:00:00Z')
  const result = await sweeper.expireUser('user-1', now)
  assert.deepEqual(result, expired)
  assert.equal(expireUserTimedOutJobs.mock.callCount(), 1)
  assert.deepEqual(expireUserTimedOutJobs.mock.calls[0].arguments, ['user-1', thresholds, now])
  assert.equal(logs.length, 2)
  const parsed = logs.map((line) => JSON.parse(line))
  for (const entry of parsed) {
    assert.ok(entry.ts)
    assert.equal(entry.level, 'info')
    assert.equal(entry.service, 'api')
  }
  assert.deepEqual(
    parsed.map(({ event, jobId, jobType, status, errorCode, source }) => ({
      event,
      jobId,
      jobType,
      status,
      errorCode,
      source,
    })),
    [
      {
        event: 'job_queue_timed_out',
        jobId: 'job-1',
        jobType: 'recipe_generate',
        status: 'failed',
        errorCode: 'JOB_QUEUE_TIMEOUT',
        source: 'lazy',
      },
      {
        event: 'job_processing_timed_out',
        jobId: 'job-2',
        jobType: 'meal_edit',
        status: 'failed',
        errorCode: 'JOB_PROCESSING_TIMEOUT',
        source: 'lazy',
      },
    ],
  )
})

test('定时扫盘循环处理完整批次，不足批次上限、无实际更新或收到中止信号时停止', async (t) => {
  const logs: string[] = []
  t.mock.method(console, 'log', (line: string) => logs.push(line))
  const item = (jobId: string): ExpiredJobRecord => ({
    jobId,
    jobType: 'recipe_generate',
    kind: 'queued',
    errorCode: JOB_TIMEOUT_ERRORS.queued.code,
  })
  const batches = [
    { scannedCount: 2, expired: [item('job-1'), item('job-2')] },
    { scannedCount: 1, expired: [item('job-3')] },
  ]
  const expireTimedOutJobs = t.mock.fn(async () => batches.shift() ?? { scannedCount: 0, expired: [] })
  const sweeper = createJobTimeoutSweeper(
    {
      expireUserTimedOutJobs: async () => [],
      expireTimedOutJobs,
    },
    thresholds,
    2,
  )

  const expired = await sweeper.sweep(new Date('2026-12-17T04:00:00Z'))
  assert.equal(expireTimedOutJobs.mock.callCount(), 2)
  assert.deepEqual(
    expired.map((row) => row.jobId),
    ['job-1', 'job-2', 'job-3'],
  )
  assert.equal(logs.length, 3)
  assert.equal(JSON.parse(logs[0]).source, 'sweeper')

  const controller = new AbortController()
  controller.abort()
  const aborted = await sweeper.sweep(new Date('2026-12-17T04:00:00Z'), controller.signal)
  assert.deepEqual(aborted, [])
  assert.equal(expireTimedOutJobs.mock.callCount(), 2)
})

test('周期调度支持 intervalMs=0 禁用，启用时防重入并优雅停机', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const disabledSweep = t.mock.fn(async () => [])
  const stopDisabled = startJobTimeoutSweeper(disabledSweep, 0)
  t.mock.timers.tick(60_000)
  await stopDisabled()
  assert.equal(disabledSweep.mock.callCount(), 0)

  let finish: () => void = () => {}
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  let signal: AbortSignal | undefined
  const sweep = t.mock.fn(async (_now?: Date, currentSignal?: AbortSignal) => {
    signal = currentSignal
    await pending
    return []
  })
  const stop = startJobTimeoutSweeper(sweep, 100)
  assert.equal(sweep.mock.callCount(), 1)
  t.mock.timers.tick(350)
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
  t.mock.timers.tick(350)
  assert.equal(sweep.mock.callCount(), 1)
})

test('周期扫盘抛出异常时记告警且不影响下一轮', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const warn = t.mock.method(console, 'warn', () => {})
  let calls = 0
  const sweep = t.mock.fn(async () => {
    calls += 1
    if (calls === 1) throw new Error('db down')
    return []
  })
  const stop = startJobTimeoutSweeper(sweep, 100)
  await Promise.resolve()
  await Promise.resolve()
  t.mock.timers.tick(100)
  await stop()
  assert.equal(sweep.mock.callCount(), 2)
  assert.equal(warn.mock.callCount(), 1)
})
