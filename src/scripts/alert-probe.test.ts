/**
 * [INPUT]: 使用 alert-probe.mjs 的 Prometheus 解析、SLO 阈值判定、冷却去重与状态机。
 * [OUTPUT]: 验证 API 连续失败、5xx 飙升、Worker 失败率、排队积压、同步冲突率及 15 分钟冷却与恢复通知。
 * [POS]: 无需真实 Webhook 服务即可覆盖 SLO 告警探针的全部状态流转。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { parsePrometheusMetrics, reconcileAlertState, runProbe } from '../../scripts/alert-probe.mjs'

const execFileAsync = promisify(execFile)

test('解析 Prometheus 文本并正确触发、冷却去重与恢复 3 项 SLO 告警', () => {
  const sampleMetrics = parsePrometheusMetrics(`
# HELP bita_http_requests_5m_total HTTP requests
# TYPE bita_http_requests_5m_total gauge
bita_http_requests_5m_total{status_class="2xx"} 9
bita_http_requests_5m_total{status_class="4xx"} 0
bita_http_requests_5m_total{status_class="5xx"} 1
bita_worker_jobs_15m_total{status="succeeded"} 4
bita_worker_jobs_15m_total{status="failed"} 1
bita_worker_jobs_15m_total{status="queue_timeout"} 0
bita_jobs_queued_max_wait_ms 95000
bita_sync_push_mutations_1h_total{status="applied"} 15
bita_sync_push_mutations_1h_total{status="conflict"} 5
bita_sync_push_mutations_1h_total{status="rejected"} 0
`)

  const t0 = 1_700_000_000_000
  // 第 1 次 ready 失败不立即触发 api_ready_unavailable，但触发其他 4 项
  const step1 = reconcileAlertState({
    previousState: { readyConsecutiveFailures: 0, activeAlerts: {} },
    readyOk: false,
    metrics: sampleMetrics,
    nowMs: t0,
    cooldownMs: 15 * 60 * 1000,
  })
  assert.deepEqual(
    step1.notifications.map((n) => [n.key, n.status, n.severity]),
    [
      ['api_5xx_rate_high', 'firing', 'P1'],
      ['worker_failure_rate_high', 'firing', 'P1'],
      ['job_queue_wait_high', 'firing', 'P1'],
      ['sync_conflict_rate_high', 'firing', 'P2'],
    ],
  )

  // 2 分钟后第 2 次 ready 失败：仅新增 api_ready_unavailable，已触发的 4 项在 15 分钟冷却期内不刷屏
  const step2 = reconcileAlertState({
    previousState: step1.nextState,
    readyOk: false,
    metrics: sampleMetrics,
    nowMs: t0 + 120_000,
    cooldownMs: 15 * 60 * 1000,
  })
  assert.deepEqual(
    step2.notifications.map((n) => [n.key, n.status]),
    [['api_ready_unavailable', 'firing']],
  )

  // 恢复正常指标：全部 5 项均发送 resolved 恢复通知
  const healthyMetrics = parsePrometheusMetrics(`
bita_http_requests_5m_total{status_class="2xx"} 20
bita_http_requests_5m_total{status_class="4xx"} 0
bita_http_requests_5m_total{status_class="5xx"} 0
bita_worker_jobs_15m_total{status="succeeded"} 10
bita_worker_jobs_15m_total{status="failed"} 0
bita_worker_jobs_15m_total{status="queue_timeout"} 0
bita_jobs_queued_max_wait_ms 0
bita_sync_push_mutations_1h_total{status="applied"} 25
bita_sync_push_mutations_1h_total{status="conflict"} 1
bita_sync_push_mutations_1h_total{status="rejected"} 0
`)
  const step3 = reconcileAlertState({
    previousState: step2.nextState,
    readyOk: true,
    metrics: healthyMetrics,
    nowMs: t0 + 240_000,
    cooldownMs: 15 * 60 * 1000,
  })
  assert.equal(step3.notifications.length, 5)
  assert.ok(step3.notifications.every((n) => n.status === 'resolved'))
  assert.deepEqual(step3.nextState, { readyConsecutiveFailures: 0, activeAlerts: {} })
})

test('runProbe 拉取端点并向脱敏 Webhook 发送告警与恢复通知', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bita-probe-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json')

  let queuedWaitMs = 120_000
  const sentBodies: Array<{ alert: { status: string; key: string } }> = []
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url)
    if (target.endsWith('/health/ready')) {
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    }
    if (target.endsWith('/metrics')) {
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('Authorization'), 'Bearer secret-metrics-token')
      return new Response(`bita_jobs_queued_max_wait_ms ${queuedWaitMs}\n`, { status: 200 })
    }
    if (target === 'https://webhook.example/hook') {
      sentBodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${target}`)
  })

  await runProbe({
    baseUrl: 'http://127.0.0.1:8000',
    metricsToken: 'secret-metrics-token',
    webhookUrl: 'https://webhook.example/hook',
    stateFile,
    envName: 'staging',
    nowMs: 1_700_000_000_000,
  })
  assert.equal(sentBodies.length, 1)
  assert.equal(sentBodies[0].alert.status, 'firing')
  assert.equal(sentBodies[0].alert.key, 'job_queue_wait_high')
  assert.equal(JSON.stringify(sentBodies).includes('secret-metrics-token'), false)

  queuedWaitMs = 0
  await runProbe({
    baseUrl: 'http://127.0.0.1:8000',
    metricsToken: 'secret-metrics-token',
    webhookUrl: 'https://webhook.example/hook',
    stateFile,
    envName: 'staging',
    nowMs: 1_700_000_120_000,
  })
  assert.equal(sentBodies.length, 2)
  assert.equal(sentBodies[1].alert.status, 'resolved')
})

test('CLI 直接执行 scripts/alert-probe.mjs 会真正运行探针并投递 Webhook 告警', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bita-probe-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json')

  const receivedWebhooks: Array<{ msg_type: string; alert: { key: string; status: string } }> = []
  const server = http.createServer((req, res) => {
    if (req.url === '/health/ready') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok' }))
      return
    }
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('bita_jobs_queued_max_wait_ms 125000\n')
      return
    }
    if (req.url === '/webhook' && req.method === 'POST') {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        receivedWebhooks.push(JSON.parse(body))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`

  const { stdout } = await execFileAsync(process.execPath, ['scripts/alert-probe.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ALERT_BASE_URL: baseUrl,
      ALERT_WEBHOOK_URL: `${baseUrl}/webhook`,
      ALERT_STATE_FILE: stateFile,
      ALERT_ENV_NAME: 'staging',
      ALERT_BALANCE_PROVIDER: 'none',
    },
  })

  const summary = JSON.parse(stdout.trim()) as {
    event: string
    readyOk: boolean
    notificationsSent: number
  }
  assert.equal(summary.event, 'probe_completed')
  assert.equal(summary.readyOk, true)
  assert.equal(summary.notificationsSent, 1)
  assert.equal(receivedWebhooks.length, 1)
  assert.equal(receivedWebhooks[0].msg_type, 'text')
  assert.equal(receivedWebhooks[0].alert.key, 'job_queue_wait_high')
  assert.equal(receivedWebhooks[0].alert.status, 'firing')
})

test('模型欠费 P1、日/月 Token 超限 P2 与 DeepSeek 余额低水位 P2->P1 升级告警及恢复', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bita-probe-ai-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json')

  let metricsBody = [
    'bita_ai_quota_exhausted_15m_total 1',
    'bita_ai_tokens_24h_total 2450000',
    'bita_ai_tokens_month_total 31000000',
  ].join('\n')
  let deepSeekBalance = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '18.50' }] }
  const sent: Array<{ alert: { key: string; status: string; severity: string } }> = []

  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url)
    if (target.endsWith('/health/ready')) {
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    }
    if (target.endsWith('/metrics')) {
      return new Response(`${metricsBody}\n`, { status: 200 })
    }
    if (target === 'https://api.deepseek.com/user/balance') {
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('Authorization'), 'Bearer test-deepseek-key')
      return new Response(JSON.stringify(deepSeekBalance), { status: 200 })
    }
    if (target === 'https://webhook.example/hook') {
      sent.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${target}`)
  })

  const t0 = 1_700_000_000_000
  // 第 1 次巡检：欠费 P1 + 日/月 Token P2 + DeepSeek 余额 < ¥20 P2
  await runProbe({
    baseUrl: 'http://127.0.0.1:8000',
    webhookUrl: 'https://webhook.example/hook',
    stateFile,
    deepseekApiKey: 'test-deepseek-key',
    nowMs: t0,
  })
  assert.deepEqual(
    sent.map((item) => [item.alert.key, item.alert.status, item.alert.severity]),
    [
      ['ai_quota_exhausted', 'firing', 'P1'],
      ['ai_tokens_daily_high', 'firing', 'P2'],
      ['ai_tokens_monthly_high', 'firing', 'P2'],
      ['ai_balance_low', 'firing', 'P2'],
    ],
  )

  // 2 分钟后（冷却期内）余额跌破 ¥5：P2 -> P1 立即穿透冷却升级告警，其余 3 项不重复刷屏
  deepSeekBalance = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '4.20' }] }
  sent.length = 0
  await runProbe({
    baseUrl: 'http://127.0.0.1:8000',
    webhookUrl: 'https://webhook.example/hook',
    stateFile,
    deepseekApiKey: 'test-deepseek-key',
    nowMs: t0 + 120_000,
  })
  assert.deepEqual(
    sent.map((item) => [item.alert.key, item.alert.status, item.alert.severity]),
    [['ai_balance_low', 'firing', 'P1']],
  )

  // 充值并恢复正常用量后全部发出 resolved 恢复通知
  metricsBody = [
    'bita_ai_quota_exhausted_15m_total 0',
    'bita_ai_tokens_24h_total 500000',
    'bita_ai_tokens_month_total 10000000',
  ].join('\n')
  deepSeekBalance = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '68.00' }] }
  sent.length = 0
  await runProbe({
    baseUrl: 'http://127.0.0.1:8000',
    webhookUrl: 'https://webhook.example/hook',
    stateFile,
    deepseekApiKey: 'test-deepseek-key',
    nowMs: t0 + 240_000,
  })
  assert.equal(sent.length, 4)
  assert.ok(sent.every((item) => item.alert.status === 'resolved'))
})
