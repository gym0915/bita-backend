/**
 * [INPUT]: 使用指标收集器与模拟数据库聚合快照。
 * [OUTPUT]: 验证 HTTP 柱状图与 5m 窗口、同步冲突率 1h 窗口、DB 10s 缓存及 Prometheus 文本序列化格式。
 * [POS]: 无需数据库进程即可验证指标收集与 Prometheus 输出契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMetricsCollector, type DbMetricsSnapshot } from './metrics.js'

test('输出完整 Prometheus 文本指标并正确裁剪 5m/1h 滑动窗口', async () => {
  let dbCalls = 0
  const snapshot: DbMetricsSnapshot = {
    jobsByType: [
      {
        jobType: 'recipe_generate',
        succeededTotal: 10,
        failedTotal: 1,
        queueTimeoutTotal: 2,
        succeeded15m: 4,
        failed15m: 1,
        queueTimeout15m: 0,
        queuedCount: 3,
        queuedMaxWaitMs: 95_000,
        queueWaitBuckets: [1, 3, 5, 8, 10, 11, 13],
        queueWaitCount: 13,
        queueWaitSum: 42_000,
        workerDurationBuckets: [0, 1, 3, 6, 9, 10, 11, 11],
        workerDurationCount: 11,
        workerDurationSum: 210_000,
      },
    ],
    pushDeliveries: { sent: 8, skipped: 2, failed: 1, unregistered: 1 },
    aiUsage: { quotaExhausted15m: 2, tokens24h: 2_350_000, tokensMonth: 18_500_000 },
  }

  const metrics = createMetricsCollector({
    dbCacheTtlMs: 10_000,
    queryDbSnapshot: async () => {
      dbCalls += 1
      return snapshot
    },
  })

  const t0 = 1_700_000_000_000
  metrics.recordHttpRequest({
    method: 'POST',
    route: '/api/v1/jobs/recipe-generate',
    status: 202,
    durationMs: 42,
    nowMs: t0,
  })
  metrics.recordHttpRequest({
    method: 'POST',
    route: '/api/v1/jobs/recipe-generate',
    status: 500,
    durationMs: 180,
    nowMs: t0 + 200_000,
  })
  metrics.recordHttpRequest({ method: 'GET', route: '/health/ready', status: 200, durationMs: 3, nowMs: t0 + 200_000 })

  metrics.recordSyncPushMutation({ entityType: 'recipe', status: 'applied', nowMs: t0 })
  metrics.recordSyncPushMutation({ entityType: 'meal', status: 'conflict', nowMs: t0 + 3_000_000 })

  const text1 = await metrics.renderPrometheusMetrics(t0 + 250_000)
  assert.equal(dbCalls, 1)
  assert.match(
    text1,
    /bita_http_requests_total\{method="POST",route="\/api\/v1\/jobs\/recipe-generate",status_class="2xx"\} 1/,
  )
  assert.match(
    text1,
    /bita_http_requests_total\{method="POST",route="\/api\/v1\/jobs\/recipe-generate",status_class="5xx"\} 1/,
  )
  assert.match(text1, /bita_http_requests_5m_total\{status_class="2xx"\} 1/)
  assert.match(text1, /bita_http_requests_5m_total\{status_class="5xx"\} 1/)
  assert.match(text1, /bita_http_request_duration_ms_bucket\{route="\/api\/v1\/jobs\/recipe-generate",le="50"\} 1/)
  assert.match(text1, /bita_http_request_duration_ms_bucket\{route="\/api\/v1\/jobs\/recipe-generate",le="250"\} 2/)
  assert.match(text1, /bita_worker_jobs_total\{job_type="recipe_generate",status="queue_timeout"\} 2/)
  assert.match(text1, /bita_worker_jobs_15m_total\{status="failed"\} 1/)
  assert.match(text1, /bita_jobs_queued_max_wait_ms 95000/)
  assert.match(text1, /bita_sync_push_mutations_total\{entity_type="meal",status="conflict"\} 1/)
  assert.match(text1, /bita_sync_push_mutations_1h_total\{status="conflict"\} 1/)
  assert.match(text1, /bita_push_deliveries_total\{status="unregistered"\} 1/)
  assert.match(text1, /bita_ai_quota_exhausted_15m_total 2/)
  assert.match(text1, /bita_ai_tokens_24h_total 2350000/)
  assert.match(text1, /bita_ai_tokens_month_total 18500000/)

  // 10s 缓存期内再次渲染不重复查库
  await metrics.renderPrometheusMetrics(t0 + 255_000)
  assert.equal(dbCalls, 1)

  // t0 已滑出 5 分钟窗口，仅保留 t0 + 200s 的 5xx；t0 已滑出 1 小时窗口时 sync 1h 只剩 conflict
  const text2 = await metrics.renderPrometheusMetrics(t0 + 400_000)
  assert.match(text2, /bita_http_requests_5m_total\{status_class="2xx"\} 0/)
  assert.match(text2, /bita_http_requests_5m_total\{status_class="5xx"\} 1/)

  const text3 = await metrics.renderPrometheusMetrics(t0 + 3_700_000)
  assert.match(text3, /bita_sync_push_mutations_1h_total\{status="applied"\} 0/)
  assert.match(text3, /bita_sync_push_mutations_1h_total\{status="conflict"\} 1/)
})
