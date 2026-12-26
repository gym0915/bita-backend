/**
 * [INPUT]: 拉取本机 /health/ready 与 /metrics（可选 METRICS_AUTH_TOKEN），读取本地状态文件维护 15 分钟冷却与恢复状态。
 * [OUTPUT]: 按 3 项用户体感 SLO 判定异常，通过 ALERT_WEBHOOK_URL 发送脱敏告警与恢复通知。
 * [POS]: 面向个人开发者的轻量 Cron 探针（建议每 2 分钟执行一次），无额外监控进程负担。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000
const DEFAULT_REQUEST_TIMEOUT_MS = 5000
const DEFAULT_BALANCE_WARN_CNY = 20
const DEFAULT_BALANCE_CRITICAL_CNY = 5
const DEFAULT_DAILY_TOKEN_WARN = 2_000_000
const DEFAULT_MONTHLY_TOKEN_WARN = 30_000_000
const SEVERITY_RANK = { P2: 1, P1: 2 }

/**
 * 解析 Prometheus 文本格式指标为按指标名分组的样本数组。
 * @param {string} text
 * @returns {Map<string, Array<{ labels: Record<string, string>, value: number }>>}
 */
export function parsePrometheusMetrics(text) {
  const result = new Map()
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([^\s]+)(?:\s+[^\s]+)?$/.exec(line)
    if (!match) continue
    const [, name, rawLabels = '', rawValue] = match
    const value = Number(rawValue)
    if (!Number.isFinite(value)) continue

    const labels = {}
    if (rawLabels) {
      const labelRegex = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g
      for (const labelMatch of rawLabels.matchAll(labelRegex)) {
        const key = labelMatch[1]
        const val = labelMatch[2].replaceAll('\\n', '\n').replaceAll('\\"', '"').replaceAll('\\\\', '\\')
        labels[key] = val
      }
    }

    const list = result.get(name) ?? []
    list.push({ labels, value })
    result.set(name, list)
  }
  return result
}

function sumMetric(metrics, name, predicate = () => true) {
  const list = metrics.get(name) ?? []
  let total = 0
  for (const item of list) {
    if (predicate(item.labels)) total += item.value
  }
  return total
}

/**
 * 按 Story 7.5 定义的 SLO 阈值及模型额度/预算阈值判定当前告警项。
 * @param {{
 *   readyOk: boolean,
 *   readyConsecutiveFailures: number,
 *   metrics: Map<string, Array<{ labels: Record<string, string>, value: number }>> | null,
 *   providerBalance?: { provider: string, currency: string, balance: number, isAvailable: boolean } | null,
 *   thresholds?: { balanceWarnCny?: number, balanceCriticalCny?: number, dailyTokenWarn?: number, monthlyTokenWarn?: number },
 * }} input
 */
export function evaluateSloAlerts({
  readyOk,
  readyConsecutiveFailures,
  metrics,
  providerBalance = null,
  thresholds = {},
}) {
  const balanceWarnCny = thresholds.balanceWarnCny ?? DEFAULT_BALANCE_WARN_CNY
  const balanceCriticalCny = thresholds.balanceCriticalCny ?? DEFAULT_BALANCE_CRITICAL_CNY
  const dailyTokenWarn = thresholds.dailyTokenWarn ?? DEFAULT_DAILY_TOKEN_WARN
  const monthlyTokenWarn = thresholds.monthlyTokenWarn ?? DEFAULT_MONTHLY_TOKEN_WARN

  const firing = new Map()
  const evaluableKeys = new Set(['api_ready_unavailable'])

  if (!readyOk && readyConsecutiveFailures >= 2) {
    firing.set('api_ready_unavailable', {
      key: 'api_ready_unavailable',
      severity: 'P1',
      title: 'API 就绪检查连续失败',
      summary: `/health/ready 连续 ${readyConsecutiveFailures} 次检查失败`,
    })
  }

  if (metrics) {
    evaluableKeys.add('api_5xx_rate_high')
    evaluableKeys.add('worker_failure_rate_high')
    evaluableKeys.add('job_queue_wait_high')
    evaluableKeys.add('sync_conflict_rate_high')
    evaluableKeys.add('ai_quota_exhausted')
    evaluableKeys.add('ai_tokens_daily_high')
    evaluableKeys.add('ai_tokens_monthly_high')

    const http2xx = sumMetric(metrics, 'bita_http_requests_5m_total', (l) => l.status_class === '2xx')
    const http4xx = sumMetric(metrics, 'bita_http_requests_5m_total', (l) => l.status_class === '4xx')
    const http5xx = sumMetric(metrics, 'bita_http_requests_5m_total', (l) => l.status_class === '5xx')
    const httpTotal = http2xx + http4xx + http5xx
    if (httpTotal >= 10 && http5xx / httpTotal > 0.02) {
      const ratePct = ((http5xx / httpTotal) * 100).toFixed(1)
      firing.set('api_5xx_rate_high', {
        key: 'api_5xx_rate_high',
        severity: 'P1',
        title: 'API 5 分钟 5xx 错误率过高',
        summary: `5m 请求 ${httpTotal} 次中 5xx 占 ${http5xx} 次 (${ratePct}% > 2%)`,
      })
    }

    const jobSucceeded = sumMetric(metrics, 'bita_worker_jobs_15m_total', (l) => l.status === 'succeeded')
    const jobFailed = sumMetric(metrics, 'bita_worker_jobs_15m_total', (l) => l.status === 'failed')
    const jobTimeout = sumMetric(metrics, 'bita_worker_jobs_15m_total', (l) => l.status === 'queue_timeout')
    const jobBad = jobFailed + jobTimeout
    const jobTotal = jobSucceeded + jobBad
    if (jobTotal >= 5 && jobBad / jobTotal > 0.15) {
      const ratePct = ((jobBad / jobTotal) * 100).toFixed(1)
      firing.set('worker_failure_rate_high', {
        key: 'worker_failure_rate_high',
        severity: 'P1',
        title: 'Worker 15 分钟任务失败率过高',
        summary: `15m 任务 ${jobTotal} 个中失败/超时 ${jobBad} 个 (${ratePct}% > 15%)`,
      })
    }

    const maxWaitMs = sumMetric(metrics, 'bita_jobs_queued_max_wait_ms')
    if (maxWaitMs > 90_000) {
      firing.set('job_queue_wait_high', {
        key: 'job_queue_wait_high',
        severity: 'P1',
        title: 'AI 任务排队等待超时预警',
        summary: `当前 queued 任务最大等待 ${Math.round(maxWaitMs / 1000)}s (> 90s)，请排查 Worker 存活状态`,
      })
    }

    const syncApplied = sumMetric(metrics, 'bita_sync_push_mutations_1h_total', (l) => l.status === 'applied')
    const syncConflict = sumMetric(metrics, 'bita_sync_push_mutations_1h_total', (l) => l.status === 'conflict')
    const syncRejected = sumMetric(metrics, 'bita_sync_push_mutations_1h_total', (l) => l.status === 'rejected')
    const syncTotal = syncApplied + syncConflict + syncRejected
    if (syncTotal >= 20 && syncConflict / syncTotal > 0.2) {
      const ratePct = ((syncConflict / syncTotal) * 100).toFixed(1)
      firing.set('sync_conflict_rate_high', {
        key: 'sync_conflict_rate_high',
        severity: 'P2',
        title: '同步推送 1 小时冲突率过高',
        summary: `1h 变更 ${syncTotal} 条中冲突 ${syncConflict} 条 (${ratePct}% > 20%)`,
      })
    }

    const quotaExhausted15m = sumMetric(metrics, 'bita_ai_quota_exhausted_15m_total')
    if (quotaExhausted15m >= 1) {
      firing.set('ai_quota_exhausted', {
        key: 'ai_quota_exhausted',
        severity: 'P1',
        title: 'AI 模型额度已耗尽',
        summary: `近 15m 出现 ${quotaExhausted15m} 次模型余额/配额不足错误，请立即检查充值`,
      })
    }

    const tokens24h = sumMetric(metrics, 'bita_ai_tokens_24h_total')
    if (dailyTokenWarn > 0 && tokens24h > dailyTokenWarn) {
      const usedWan = (tokens24h / 10_000).toFixed(1)
      const limitWan = (dailyTokenWarn / 10_000).toFixed(0)
      firing.set('ai_tokens_daily_high', {
        key: 'ai_tokens_daily_high',
        severity: 'P2',
        title: 'AI 单日 Token 消耗超预警阈值',
        summary: `近 24h 已消耗 ${usedWan} 万 Token (> ${limitWan} 万)，请核查用量或异常刷量`,
      })
    }

    const tokensMonth = sumMetric(metrics, 'bita_ai_tokens_month_total')
    if (monthlyTokenWarn > 0 && tokensMonth > monthlyTokenWarn) {
      const usedWan = (tokensMonth / 10_000).toFixed(1)
      const limitWan = (monthlyTokenWarn / 10_000).toFixed(0)
      firing.set('ai_tokens_monthly_high', {
        key: 'ai_tokens_monthly_high',
        severity: 'P2',
        title: 'AI 当月 Token 消耗超预算阈值',
        summary: `本月累计已消耗 ${usedWan} 万 Token (> ${limitWan} 万)，请注意月度预算控制`,
      })
    }
  }

  if (providerBalance) {
    evaluableKeys.add('ai_balance_low')
    const providerName = providerBalance.provider === 'deepseek' ? 'DeepSeek' : providerBalance.provider
    const unit = providerBalance.currency === 'CNY' ? '¥' : `${providerBalance.currency} `
    const formatted = providerBalance.balance.toFixed(2)
    if (!providerBalance.isAvailable || providerBalance.balance < balanceCriticalCny) {
      firing.set('ai_balance_low', {
        key: 'ai_balance_low',
        severity: 'P1',
        title: `${providerName} 账户余额告急`,
        summary: `当前可用余额 ${unit}${formatted} (< ${unit}${balanceCriticalCny}，可用=${providerBalance.isAvailable})，请立即充值`,
      })
    } else if (providerBalance.balance < balanceWarnCny) {
      firing.set('ai_balance_low', {
        key: 'ai_balance_low',
        severity: 'P2',
        title: `${providerName} 账户余额偏低`,
        summary: `当前可用余额 ${unit}${formatted} (< ${unit}${balanceWarnCny})，建议尽快充值`,
      })
    }
  }

  return { firing, evaluableKeys }
}

/**
 * 结合冷却时间计算本次需发出的触发或恢复通知，并返回最新状态快照。
 * 当已有告警的严重级别升级（如 P2 -> P1）时，不受冷却期限制并立即告警。
 */
export function reconcileAlertState({
  previousState,
  readyOk,
  metrics,
  providerBalance = null,
  thresholds = {},
  nowMs = Date.now(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
}) {
  const readyConsecutiveFailures = readyOk ? 0 : (previousState.readyConsecutiveFailures ?? 0) + 1
  const { firing, evaluableKeys } = evaluateSloAlerts({
    readyOk,
    readyConsecutiveFailures,
    metrics,
    providerBalance,
    thresholds,
  })

  const activeAlerts = { ...(previousState.activeAlerts ?? {}) }
  const notifications = []

  for (const [key, alert] of firing.entries()) {
    const existing = activeAlerts[key]
    const escalated =
      Boolean(existing) && (SEVERITY_RANK[alert.severity] ?? 0) > (SEVERITY_RANK[existing.severity] ?? 0)
    if (!existing || escalated || nowMs - existing.lastNotifiedAt >= cooldownMs) {
      notifications.push({ status: 'firing', ...alert })
      activeAlerts[key] = {
        lastNotifiedAt: nowMs,
        severity: alert.severity,
        title: alert.title,
      }
    }
  }

  for (const key of Object.keys(activeAlerts)) {
    if (evaluableKeys.has(key) && !firing.has(key)) {
      const existing = activeAlerts[key]
      notifications.push({
        status: 'resolved',
        key,
        severity: existing.severity,
        title: existing.title,
        summary: `${existing.title} 已恢复`,
      })
      delete activeAlerts[key]
    }
  }

  return {
    nextState: {
      readyConsecutiveFailures,
      activeAlerts,
    },
    notifications,
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function loadState(stateFile) {
  try {
    const raw = await fs.readFile(stateFile, 'utf8')
    const parsed = JSON.parse(raw)
    return {
      readyConsecutiveFailures: Number(parsed?.readyConsecutiveFailures ?? 0) || 0,
      activeAlerts: typeof parsed?.activeAlerts === 'object' && parsed.activeAlerts !== null ? parsed.activeAlerts : {},
    }
  } catch {
    return { readyConsecutiveFailures: 0, activeAlerts: {} }
  }
}

async function saveState(stateFile, state) {
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  await fs.writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

async function sendWebhook(webhookUrl, envName, notification, nowIso) {
  const tag = notification.status === 'resolved' ? '已恢复' : '告警触发'
  const text = `[${notification.severity}][${envName}][${tag}] ${notification.title}\n详情: ${notification.summary}\n时间: ${nowIso}`
  const body = {
    msg_type: 'text',
    content: { text },
    alert: {
      ts: nowIso,
      env: envName,
      status: notification.status,
      key: notification.key,
      severity: notification.severity,
      title: notification.title,
      summary: notification.summary,
    },
  }
  if (!webhookUrl) {
    console.log(
      JSON.stringify({ ts: nowIso, level: 'info', service: 'alert-probe', event: 'alert_dry_run', ...body.alert }),
    )
    return
  }
  const response = await fetchWithTimeout(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    throw new Error(`Webhook 返回异常状态码: ${response.status}`)
  }
}

/**
 * 模型余额查询适配器注册表（后续接入 Qwen 等供应商时只需追加同名适配器）。
 */
async function fetchDeepSeekBalance({ baseUrl, apiKey }) {
  const endpoint = `${baseUrl.replace(/\/$/, '')}/user/balance`
  const res = await fetchWithTimeout(endpoint, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
  })
  if (!res.ok) return null
  const payload = await res.json()
  const infos = Array.isArray(payload?.balance_infos) ? payload.balance_infos : []
  const preferred = infos.find((item) => item?.currency === 'CNY') ?? infos[0]
  if (!preferred) return null
  const balance = Number(preferred.total_balance)
  if (!Number.isFinite(balance)) return null
  return {
    provider: 'deepseek',
    currency: String(preferred.currency ?? 'CNY'),
    balance,
    isAvailable: Boolean(payload?.is_available),
  }
}

const BALANCE_FETCHERS = {
  deepseek: fetchDeepSeekBalance,
}

export async function queryProviderBalance({ provider, baseUrl, apiKey }) {
  if (!provider || provider === 'none' || !apiKey) return null
  const fetcher = BALANCE_FETCHERS[provider]
  if (!fetcher) return null
  try {
    return await fetcher({ baseUrl, apiKey })
  } catch {
    return null
  }
}

function parseOptionalNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const num = Number(raw)
  return Number.isFinite(num) ? num : fallback
}

export async function runProbe(options = {}) {
  const baseUrl = (options.baseUrl ?? process.env.ALERT_BASE_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '')
  const metricsToken = options.metricsToken ?? process.env.METRICS_AUTH_TOKEN
  const webhookUrl = options.webhookUrl ?? process.env.ALERT_WEBHOOK_URL
  const stateFile = options.stateFile ?? process.env.ALERT_STATE_FILE ?? '/tmp/bita-alert-probe-state.json'
  const envName = options.envName ?? process.env.ALERT_ENV_NAME ?? 'prod'
  const cooldownMs = parseOptionalNumber(options.cooldownMs ?? process.env.ALERT_COOLDOWN_MS, DEFAULT_COOLDOWN_MS)
  const balanceProvider = (options.balanceProvider ?? process.env.ALERT_BALANCE_PROVIDER ?? 'deepseek')
    .trim()
    .toLowerCase()
  const deepseekApiKey = options.deepseekApiKey ?? process.env.DEEPSEEK_API_KEY
  const deepseekBaseUrl = options.deepseekBaseUrl ?? process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com'
  const thresholds = {
    balanceWarnCny: parseOptionalNumber(
      options.balanceWarnCny ?? process.env.ALERT_BALANCE_WARN_CNY,
      DEFAULT_BALANCE_WARN_CNY,
    ),
    balanceCriticalCny: parseOptionalNumber(
      options.balanceCriticalCny ?? process.env.ALERT_BALANCE_CRITICAL_CNY,
      DEFAULT_BALANCE_CRITICAL_CNY,
    ),
    dailyTokenWarn: parseOptionalNumber(
      options.dailyTokenWarn ?? process.env.ALERT_DAILY_TOKEN_WARN,
      DEFAULT_DAILY_TOKEN_WARN,
    ),
    monthlyTokenWarn: parseOptionalNumber(
      options.monthlyTokenWarn ?? process.env.ALERT_MONTHLY_TOKEN_WARN,
      DEFAULT_MONTHLY_TOKEN_WARN,
    ),
  }
  const nowMs = options.nowMs ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()

  let readyOk = false
  try {
    const res = await fetchWithTimeout(`${baseUrl}/health/ready`)
    readyOk = res.ok
  } catch {
    readyOk = false
  }

  let metrics = null
  try {
    const headers = metricsToken ? { Authorization: `Bearer ${metricsToken}` } : {}
    const res = await fetchWithTimeout(`${baseUrl}/metrics`, { headers })
    if (res.ok) {
      metrics = parsePrometheusMetrics(await res.text())
    }
  } catch {
    metrics = null
  }

  const providerBalance = await queryProviderBalance({
    provider: balanceProvider,
    baseUrl: deepseekBaseUrl,
    apiKey: deepseekApiKey,
  })

  const previousState = await loadState(stateFile)
  const { nextState, notifications } = reconcileAlertState({
    previousState,
    readyOk,
    metrics,
    providerBalance,
    thresholds,
    nowMs,
    cooldownMs,
  })

  for (const notification of notifications) {
    await sendWebhook(webhookUrl, envName, notification, nowIso)
  }

  await saveState(stateFile, nextState)
  return { readyOk, notifications, nextState, providerBalance }
}

const isEntrypoint = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
  runProbe()
    .then(({ readyOk, notifications }) => {
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'info',
          service: 'alert-probe',
          event: 'probe_completed',
          readyOk,
          notificationsSent: notifications.length,
        }),
      )
    })
    .catch((error) => {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          service: 'alert-probe',
          event: 'probe_failed',
          errorMessage: error instanceof Error ? error.message : '探针执行失败',
        }),
      )
      process.exit(1)
    })
}
