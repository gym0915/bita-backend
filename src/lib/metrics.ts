/**
 * [INPUT]: 收集 API 进程 HTTP 与同步变更指标，并用 10 秒缓存从 PostgreSQL 汇总队列、Worker 与推送指标。
 * [OUTPUT]: 提供 createMetricsCollector，支持记录观测值并序列化为 Prometheus 文本格式。
 * [POS]: 供 app.ts (/metrics) 与 sync-service.ts 使用，避免多进程内存指标割裂。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'

type Database = Pick<ReturnType<typeof createDatabase>['db'], 'execute'>

export const HTTP_DURATION_BUCKETS_MS = [50, 100, 250, 500, 1000, 3000, 10000] as const
export const JOB_QUEUE_WAIT_BUCKETS_MS = [100, 500, 1000, 3000, 10000, 30000, 90000] as const
export const WORKER_JOB_DURATION_BUCKETS_MS = [500, 1000, 5000, 15000, 30000, 60000, 120000, 180000] as const

const FIVE_MINUTES_MS = 5 * 60 * 1000
const ONE_HOUR_MS = 60 * 60 * 1000
const DEFAULT_DB_CACHE_TTL_MS = 10_000

type StatusClass = '2xx' | '3xx' | '4xx' | '5xx' | 'other'
type SyncStatus = 'applied' | 'conflict' | 'rejected'

export type DbJobTypeMetrics = {
  jobType: string
  succeededTotal: number
  failedTotal: number
  queueTimeoutTotal: number
  succeeded15m: number
  failed15m: number
  queueTimeout15m: number
  queuedCount: number
  queuedMaxWaitMs: number
  queueWaitBuckets: number[]
  queueWaitCount: number
  queueWaitSum: number
  workerDurationBuckets: number[]
  workerDurationCount: number
  workerDurationSum: number
}

export type DbAiUsageMetrics = {
  quotaExhausted15m: number
  tokens24h: number
  tokensMonth: number
}

export type DbMetricsSnapshot = {
  jobsByType: DbJobTypeMetrics[]
  pushDeliveries: {
    sent: number
    skipped: number
    failed: number
    unregistered: number
  }
  aiUsage?: DbAiUsageMetrics
}

type HistogramState = {
  buckets: number[]
  count: number
  sum: number
}

function toStatusClass(status: number): StatusClass {
  if (status >= 200 && status < 300) return '2xx'
  if (status >= 300 && status < 400) return '3xx'
  if (status >= 400 && status < 500) return '4xx'
  if (status >= 500 && status < 600) return '5xx'
  return 'other'
}

function escapeLabelValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels)
  if (entries.length === 0) return ''
  return `{${entries.map(([key, value]) => `${key}="${escapeLabelValue(value)}"`).join(',')}}`
}

function toNum(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export async function queryDbMetricsSnapshot(db: Database): Promise<DbMetricsSnapshot> {
  const [jobsResult, pushResult, aiUsageResult] = await Promise.all([
    db.execute<Record<string, unknown>>(sql`
      SELECT
        job_type,
        COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded_total,
        COUNT(*) FILTER (WHERE status = 'failed' AND COALESCE(error_code, '') <> 'JOB_QUEUE_TIMEOUT')::int AS failed_total,
        COUNT(*) FILTER (WHERE status = 'failed' AND error_code = 'JOB_QUEUE_TIMEOUT')::int AS queue_timeout_total,
        COUNT(*) FILTER (WHERE status = 'succeeded' AND completed_at >= now() - interval '15 minutes')::int AS succeeded_15m,
        COUNT(*) FILTER (WHERE status = 'failed' AND COALESCE(error_code, '') <> 'JOB_QUEUE_TIMEOUT' AND completed_at >= now() - interval '15 minutes')::int AS failed_15m,
        COUNT(*) FILTER (WHERE status = 'failed' AND error_code = 'JOB_QUEUE_TIMEOUT' AND completed_at >= now() - interval '15 minutes')::int AS queue_timeout_15m,
        COUNT(*) FILTER (WHERE status = 'queued')::int AS queued_count,
        COALESCE(MAX(GREATEST(0, EXTRACT(EPOCH FROM (now() - created_at)) * 1000)) FILTER (WHERE status = 'queued'), 0)::double precision AS queued_max_wait_ms,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000) <= 100)::int AS qw_b_0,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000) <= 500)::int AS qw_b_1,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000) <= 1000)::int AS qw_b_2,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000) <= 3000)::int AS qw_b_3,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000) <= 10000)::int AS qw_b_4,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000) <= 30000)::int AS qw_b_5,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000) <= 90000)::int AS qw_b_6,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL)::int AS qw_count,
        COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (started_at - created_at)) * 1000)) FILTER (WHERE started_at IS NOT NULL), 0)::double precision AS qw_sum,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 500)::int AS wd_b_0,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 1000)::int AS wd_b_1,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 5000)::int AS wd_b_2,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 15000)::int AS wd_b_3,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 30000)::int AS wd_b_4,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 60000)::int AS wd_b_5,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 120000)::int AS wd_b_6,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL AND GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) <= 180000)::int AS wd_b_7,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL)::int AS wd_count,
        COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000)) FILTER (WHERE started_at IS NOT NULL AND completed_at IS NOT NULL), 0)::double precision AS wd_sum
      FROM ai_jobs
      GROUP BY job_type
      ORDER BY job_type ASC
    `),
    db.execute<Record<string, unknown>>(sql`
      SELECT
        COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
        COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
        COUNT(*) FILTER (WHERE status = 'skipped' AND last_error_code = 'Unregistered')::int AS unregistered,
        COUNT(*) FILTER (WHERE status = 'skipped' AND COALESCE(last_error_code, '') <> 'Unregistered')::int AS skipped
      FROM push_outbox
    `),
    db.execute<Record<string, unknown>>(sql`
      SELECT
        COUNT(*) FILTER (WHERE error_code = 'AI_QUOTA_EXHAUSTED' AND created_at >= now() - interval '15 minutes')::int AS quota_exhausted_15m,
        COALESCE(SUM(COALESCE(total_tokens, COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0))) FILTER (WHERE created_at >= now() - interval '24 hours'), 0)::bigint AS tokens_24h,
        COALESCE(SUM(COALESCE(total_tokens, COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0))) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai'), 0)::bigint AS tokens_month
      FROM prompt_invocations
    `),
  ])

  const jobsByType: DbJobTypeMetrics[] = jobsResult.rows.map((row) => ({
    jobType: String(row.job_type),
    succeededTotal: toNum(row.succeeded_total),
    failedTotal: toNum(row.failed_total),
    queueTimeoutTotal: toNum(row.queue_timeout_total),
    succeeded15m: toNum(row.succeeded_15m),
    failed15m: toNum(row.failed_15m),
    queueTimeout15m: toNum(row.queue_timeout_15m),
    queuedCount: toNum(row.queued_count),
    queuedMaxWaitMs: toNum(row.queued_max_wait_ms),
    queueWaitBuckets: JOB_QUEUE_WAIT_BUCKETS_MS.map((_, i) => toNum(row[`qw_b_${i}`])),
    queueWaitCount: toNum(row.qw_count),
    queueWaitSum: toNum(row.qw_sum),
    workerDurationBuckets: WORKER_JOB_DURATION_BUCKETS_MS.map((_, i) => toNum(row[`wd_b_${i}`])),
    workerDurationCount: toNum(row.wd_count),
    workerDurationSum: toNum(row.wd_sum),
  }))

  const pushRow = pushResult.rows[0] ?? {}
  const aiUsageRow = aiUsageResult.rows[0] ?? {}
  return {
    jobsByType,
    pushDeliveries: {
      sent: toNum(pushRow.sent),
      skipped: toNum(pushRow.skipped),
      failed: toNum(pushRow.failed),
      unregistered: toNum(pushRow.unregistered),
    },
    aiUsage: {
      quotaExhausted15m: toNum(aiUsageRow.quota_exhausted_15m),
      tokens24h: toNum(aiUsageRow.tokens_24h),
      tokensMonth: toNum(aiUsageRow.tokens_month),
    },
  }
}

export function createMetricsCollector(options?: {
  db?: Database
  queryDbSnapshot?: () => Promise<DbMetricsSnapshot>
  dbCacheTtlMs?: number
}) {
  const dbCacheTtlMs = options?.dbCacheTtlMs ?? DEFAULT_DB_CACHE_TTL_MS
  const queryDbSnapshot =
    options?.queryDbSnapshot ??
    (options?.db
      ? () => queryDbMetricsSnapshot(options.db as Database)
      : async (): Promise<DbMetricsSnapshot> => ({
          jobsByType: [],
          pushDeliveries: { sent: 0, skipped: 0, failed: 0, unregistered: 0 },
        }))

  const httpRequestsTotal = new Map<string, { labels: Record<string, string>; value: number }>()
  const httpDurationByRoute = new Map<string, HistogramState>()
  const httpWindowEvents: Array<{ ts: number; statusClass: StatusClass }> = []

  const syncMutationsTotal = new Map<string, { labels: Record<string, string>; value: number }>()
  const syncWindowEvents: Array<{ ts: number; status: SyncStatus }> = []

  let cachedDbSnapshot: { expiresAt: number; value: DbMetricsSnapshot } | null = null
  let pendingDbSnapshot: Promise<DbMetricsSnapshot> | null = null

  function pruneWindow<T extends { ts: number }>(items: T[], cutoff: number) {
    let removeCount = 0
    while (removeCount < items.length && items[removeCount].ts < cutoff) {
      removeCount += 1
    }
    if (removeCount > 0) items.splice(0, removeCount)
  }

  async function getDbSnapshot(nowMs: number): Promise<DbMetricsSnapshot> {
    if (cachedDbSnapshot && nowMs < cachedDbSnapshot.expiresAt) {
      return cachedDbSnapshot.value
    }
    if (!pendingDbSnapshot) {
      pendingDbSnapshot = queryDbSnapshot()
        .then((value) => {
          cachedDbSnapshot = { expiresAt: nowMs + dbCacheTtlMs, value }
          return value
        })
        .finally(() => {
          pendingDbSnapshot = null
        })
    }
    return pendingDbSnapshot
  }

  return {
    recordHttpRequest({
      method,
      route,
      status,
      durationMs,
      nowMs = Date.now(),
    }: {
      method: string
      route: string
      status: number
      durationMs: number
      nowMs?: number
    }) {
      const statusClass = toStatusClass(status)
      const reqKey = `${method}|${route}|${statusClass}`
      const existing = httpRequestsTotal.get(reqKey)
      if (existing) existing.value += 1
      else httpRequestsTotal.set(reqKey, { labels: { method, route, status_class: statusClass }, value: 1 })

      let hist = httpDurationByRoute.get(route)
      if (!hist) {
        hist = { buckets: HTTP_DURATION_BUCKETS_MS.map(() => 0), count: 0, sum: 0 }
        httpDurationByRoute.set(route, hist)
      }
      const boundedDuration = Math.max(0, durationMs)
      for (let i = 0; i < HTTP_DURATION_BUCKETS_MS.length; i += 1) {
        if (boundedDuration <= HTTP_DURATION_BUCKETS_MS[i]) hist.buckets[i] += 1
      }
      hist.count += 1
      hist.sum += boundedDuration

      if (!route.startsWith('/health/')) {
        httpWindowEvents.push({ ts: nowMs, statusClass })
        pruneWindow(httpWindowEvents, nowMs - FIVE_MINUTES_MS)
      }
    },

    recordSyncPushMutation({
      entityType,
      status,
      nowMs = Date.now(),
    }: {
      entityType: string
      status: SyncStatus
      nowMs?: number
    }) {
      const key = `${entityType}|${status}`
      const existing = syncMutationsTotal.get(key)
      if (existing) existing.value += 1
      else syncMutationsTotal.set(key, { labels: { entity_type: entityType, status }, value: 1 })

      syncWindowEvents.push({ ts: nowMs, status })
      pruneWindow(syncWindowEvents, nowMs - ONE_HOUR_MS)
    },

    async renderPrometheusMetrics(nowMs = Date.now()): Promise<string> {
      pruneWindow(httpWindowEvents, nowMs - FIVE_MINUTES_MS)
      pruneWindow(syncWindowEvents, nowMs - ONE_HOUR_MS)
      const dbSnapshot = await getDbSnapshot(nowMs)
      const lines: string[] = []

      lines.push('# HELP bita_http_requests_total Total HTTP requests by method, route, and status class.')
      lines.push('# TYPE bita_http_requests_total counter')
      for (const key of [...httpRequestsTotal.keys()].sort()) {
        const item = httpRequestsTotal.get(key)
        if (item) lines.push(`bita_http_requests_total${formatLabels(item.labels)} ${item.value}`)
      }

      const http5mCounts: Record<StatusClass, number> = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 }
      for (const item of httpWindowEvents) http5mCounts[item.statusClass] += 1
      lines.push('# HELP bita_http_requests_5m_total HTTP business requests in the last 5 minutes by status class.')
      lines.push('# TYPE bita_http_requests_5m_total gauge')
      for (const statusClass of ['2xx', '4xx', '5xx'] as const) {
        lines.push(
          `bita_http_requests_5m_total${formatLabels({ status_class: statusClass })} ${http5mCounts[statusClass]}`,
        )
      }

      lines.push('# HELP bita_http_request_duration_ms HTTP request duration in milliseconds.')
      lines.push('# TYPE bita_http_request_duration_ms histogram')
      for (const route of [...httpDurationByRoute.keys()].sort()) {
        const hist = httpDurationByRoute.get(route)
        if (!hist) continue
        for (let i = 0; i < HTTP_DURATION_BUCKETS_MS.length; i += 1) {
          lines.push(
            `bita_http_request_duration_ms_bucket${formatLabels({ route, le: String(HTTP_DURATION_BUCKETS_MS[i]) })} ${hist.buckets[i]}`,
          )
        }
        lines.push(`bita_http_request_duration_ms_bucket${formatLabels({ route, le: '+Inf' })} ${hist.count}`)
        lines.push(`bita_http_request_duration_ms_sum${formatLabels({ route })} ${hist.sum}`)
        lines.push(`bita_http_request_duration_ms_count${formatLabels({ route })} ${hist.count}`)
      }

      lines.push('# HELP bita_job_queue_wait_ms AI job queue wait time from created_at to started_at in milliseconds.')
      lines.push('# TYPE bita_job_queue_wait_ms histogram')
      for (const row of dbSnapshot.jobsByType) {
        for (let i = 0; i < JOB_QUEUE_WAIT_BUCKETS_MS.length; i += 1) {
          lines.push(
            `bita_job_queue_wait_ms_bucket${formatLabels({ job_type: row.jobType, le: String(JOB_QUEUE_WAIT_BUCKETS_MS[i]) })} ${row.queueWaitBuckets[i] ?? 0}`,
          )
        }
        lines.push(
          `bita_job_queue_wait_ms_bucket${formatLabels({ job_type: row.jobType, le: '+Inf' })} ${row.queueWaitCount}`,
        )
        lines.push(`bita_job_queue_wait_ms_sum${formatLabels({ job_type: row.jobType })} ${row.queueWaitSum}`)
        lines.push(`bita_job_queue_wait_ms_count${formatLabels({ job_type: row.jobType })} ${row.queueWaitCount}`)
      }

      lines.push('# HELP bita_worker_jobs_total Total AI jobs by job_type and terminal status.')
      lines.push('# TYPE bita_worker_jobs_total counter')
      for (const row of dbSnapshot.jobsByType) {
        lines.push(
          `bita_worker_jobs_total${formatLabels({ job_type: row.jobType, status: 'succeeded' })} ${row.succeededTotal}`,
        )
        lines.push(
          `bita_worker_jobs_total${formatLabels({ job_type: row.jobType, status: 'failed' })} ${row.failedTotal}`,
        )
        lines.push(
          `bita_worker_jobs_total${formatLabels({ job_type: row.jobType, status: 'queue_timeout' })} ${row.queueTimeoutTotal}`,
        )
      }

      let succeeded15m = 0
      let failed15m = 0
      let queueTimeout15m = 0
      let queuedMaxWaitMs = 0
      for (const row of dbSnapshot.jobsByType) {
        succeeded15m += row.succeeded15m
        failed15m += row.failed15m
        queueTimeout15m += row.queueTimeout15m
        if (row.queuedMaxWaitMs > queuedMaxWaitMs) queuedMaxWaitMs = row.queuedMaxWaitMs
      }
      lines.push('# HELP bita_worker_jobs_15m_total AI jobs completed in the last 15 minutes by status.')
      lines.push('# TYPE bita_worker_jobs_15m_total gauge')
      lines.push(`bita_worker_jobs_15m_total${formatLabels({ status: 'succeeded' })} ${succeeded15m}`)
      lines.push(`bita_worker_jobs_15m_total${formatLabels({ status: 'failed' })} ${failed15m}`)
      lines.push(`bita_worker_jobs_15m_total${formatLabels({ status: 'queue_timeout' })} ${queueTimeout15m}`)

      lines.push(
        '# HELP bita_worker_job_duration_ms AI job execution duration from started_at to completed_at in milliseconds.',
      )
      lines.push('# TYPE bita_worker_job_duration_ms histogram')
      for (const row of dbSnapshot.jobsByType) {
        for (let i = 0; i < WORKER_JOB_DURATION_BUCKETS_MS.length; i += 1) {
          lines.push(
            `bita_worker_job_duration_ms_bucket${formatLabels({ job_type: row.jobType, le: String(WORKER_JOB_DURATION_BUCKETS_MS[i]) })} ${row.workerDurationBuckets[i] ?? 0}`,
          )
        }
        lines.push(
          `bita_worker_job_duration_ms_bucket${formatLabels({ job_type: row.jobType, le: '+Inf' })} ${row.workerDurationCount}`,
        )
        lines.push(`bita_worker_job_duration_ms_sum${formatLabels({ job_type: row.jobType })} ${row.workerDurationSum}`)
        lines.push(
          `bita_worker_job_duration_ms_count${formatLabels({ job_type: row.jobType })} ${row.workerDurationCount}`,
        )
      }

      lines.push('# HELP bita_jobs_queued_count Currently queued AI jobs by job_type.')
      lines.push('# TYPE bita_jobs_queued_count gauge')
      for (const row of dbSnapshot.jobsByType) {
        lines.push(`bita_jobs_queued_count${formatLabels({ job_type: row.jobType })} ${row.queuedCount}`)
      }

      lines.push(
        '# HELP bita_jobs_queued_max_wait_ms Maximum queue wait time in milliseconds across currently queued jobs.',
      )
      lines.push('# TYPE bita_jobs_queued_max_wait_ms gauge')
      lines.push(`bita_jobs_queued_max_wait_ms ${Math.round(queuedMaxWaitMs)}`)

      lines.push('# HELP bita_sync_push_mutations_total Total sync/push mutations by entity_type and status.')
      lines.push('# TYPE bita_sync_push_mutations_total counter')
      for (const key of [...syncMutationsTotal.keys()].sort()) {
        const item = syncMutationsTotal.get(key)
        if (item) lines.push(`bita_sync_push_mutations_total${formatLabels(item.labels)} ${item.value}`)
      }

      const sync1hCounts: Record<SyncStatus, number> = { applied: 0, conflict: 0, rejected: 0 }
      for (const item of syncWindowEvents) sync1hCounts[item.status] += 1
      lines.push('# HELP bita_sync_push_mutations_1h_total Sync/push mutations in the last 1 hour by status.')
      lines.push('# TYPE bita_sync_push_mutations_1h_total gauge')
      for (const status of ['applied', 'conflict', 'rejected'] as const) {
        lines.push(`bita_sync_push_mutations_1h_total${formatLabels({ status })} ${sync1hCounts[status]}`)
      }

      lines.push('# HELP bita_push_deliveries_total Total push outbox deliveries by status.')
      lines.push('# TYPE bita_push_deliveries_total counter')
      for (const status of ['sent', 'skipped', 'failed', 'unregistered'] as const) {
        lines.push(`bita_push_deliveries_total${formatLabels({ status })} ${dbSnapshot.pushDeliveries[status]}`)
      }

      const aiUsage = dbSnapshot.aiUsage ?? { quotaExhausted15m: 0, tokens24h: 0, tokensMonth: 0 }
      lines.push('# HELP bita_ai_quota_exhausted_15m_total AI quota/balance exhaustion errors in the last 15 minutes.')
      lines.push('# TYPE bita_ai_quota_exhausted_15m_total gauge')
      lines.push(`bita_ai_quota_exhausted_15m_total ${aiUsage.quotaExhausted15m}`)

      lines.push('# HELP bita_ai_tokens_24h_total Total AI tokens consumed in the last 24 hours.')
      lines.push('# TYPE bita_ai_tokens_24h_total gauge')
      lines.push(`bita_ai_tokens_24h_total ${aiUsage.tokens24h}`)

      lines.push(
        '# HELP bita_ai_tokens_month_total Total AI tokens consumed in the current calendar month (Asia/Shanghai).',
      )
      lines.push('# TYPE bita_ai_tokens_month_total gauge')
      lines.push(`bita_ai_tokens_month_total ${aiUsage.tokensMonth}`)

      return `${lines.join('\n')}\n`
    },
  }
}

export type MetricsCollector = ReturnType<typeof createMetricsCollector>
