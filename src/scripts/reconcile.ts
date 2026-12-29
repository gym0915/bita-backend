/**
 * [INPUT]: 解析命令行参数（--original-transaction-id、--user-id 或 --due），加载数据库与订阅配置。
 * [OUTPUT]: 提供 parseReconcileCliArgs、runReconcileCli 以及手动触发 Apple 订阅对账的脚本入口。
 * [POS]: 供 pnpm billing:reconcile 运维演练与通知丢失应急修复调用，复用 SubscriptionReconcileService。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { getBillingConfig, getDatabaseUrl } from '../config.js'
import { createDatabase } from '../db/client.js'
import { createLogger } from '../lib/logger.js'
import {
  type AppleSubscriptionStatusClient,
  createAppleSubscriptionStatusClient,
  createSubscriptionReconcileService,
  type ReconcileBatchResult,
  type ReconcileItemResult,
  type ReconcileUserResult,
} from '../services/subscription-reconcile-service.js'

const uuidSchema = z.uuid()

export type ReconcileCliTarget =
  | { mode: 'originalTransactionId'; originalTransactionId: string }
  | { mode: 'userId'; userId: string }
  | { mode: 'due' }

export type ReconcileCliOutput = ReconcileItemResult | ReconcileUserResult | ReconcileBatchResult

export function parseReconcileCliArgs(argv: string[]): ReconcileCliTarget {
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      'original-transaction-id': { type: 'string' },
      originalTransactionId: { type: 'string' },
      'user-id': { type: 'string' },
      userId: { type: 'string' },
      due: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  })

  const originalTransactionId = (values['original-transaction-id'] ?? values.originalTransactionId)?.trim()
  const rawUserId = (values['user-id'] ?? values.userId)?.trim()
  const due = Boolean(values.due)

  const selectedCount = Number(Boolean(originalTransactionId)) + Number(Boolean(rawUserId)) + Number(due)
  if (selectedCount !== 1) {
    throw new Error('请指定且仅指定一个参数：--original-transaction-id <id>、--user-id <uuid> 或 --due')
  }

  if (originalTransactionId) {
    return { mode: 'originalTransactionId', originalTransactionId }
  }

  if (rawUserId) {
    const parsedUserId = uuidSchema.safeParse(rawUserId)
    if (!parsedUserId.success) {
      throw new Error('--user-id 必须为合法 UUID')
    }
    return { mode: 'userId', userId: parsedUserId.data }
  }

  return { mode: 'due' }
}

export type ReconcileCliDeps = {
  db?: ReturnType<typeof createDatabase>['db']
  client?: AppleSubscriptionStatusClient
  getBillingConfig?: typeof getBillingConfig
  getDatabaseUrl?: typeof getDatabaseUrl
}

export async function runReconcileCli(argv: string[], deps: ReconcileCliDeps = {}): Promise<ReconcileCliOutput> {
  const target = parseReconcileCliArgs(argv)
  const readBillingConfig = deps.getBillingConfig ?? getBillingConfig
  const billingConfig = readBillingConfig()

  const client = deps.client ?? createAppleSubscriptionStatusClient(billingConfig)
  if (!client) {
    throw new Error('当前 APPLE_BILLING_MODE=disabled，无法执行订阅对账')
  }

  let ownedPool: ReturnType<typeof createDatabase>['pool'] | undefined
  let db = deps.db
  if (!db) {
    const databaseUrl = (deps.getDatabaseUrl ?? getDatabaseUrl)()
    const connection = createDatabase(databaseUrl)
    db = connection.db
    ownedPool = connection.pool
  }

  const logger = createLogger('reconcile-cli')
  try {
    const service = createSubscriptionReconcileService(db, client, {
      getBillingConfig: readBillingConfig,
      logger,
    })

    if (target.mode === 'originalTransactionId') {
      return await service.reconcileOriginalTransactionId(target.originalTransactionId)
    }
    if (target.mode === 'userId') {
      return await service.reconcileByUserId(target.userId)
    }
    return await service.reconcileDueSubscriptions()
  } finally {
    await ownedPool?.end()
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
  runReconcileCli(process.argv.slice(2))
    .then((result) => {
      createLogger('reconcile-cli').info({ event: 'subscription_reconcile_result', result })
      if ('failed' in result && result.failed > 0) process.exitCode = 1
    })
    .catch(() => {
      createLogger('reconcile-cli').error({ event: 'subscription_reconcile_failed', errorCode: 'RECONCILE_FAILED' })
      process.exitCode = 1
    })
}
