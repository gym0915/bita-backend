/**
 * [INPUT]: 依赖订阅配置、Apple App Store Server API SDK、Apple 计费验签器、计费仓储与对账仓储。
 * [OUTPUT]: 提供 .p8 私钥加载、Apple Server API 客户端/Mock 构造、SubscriptionReconcileService 主动对账服务与可停止周期调度器。
 * [POS]: 承接通知丢失时的主动对账自愈，被 Worker 定时任务与手动对账 CLI 共同复用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createPrivateKey } from 'node:crypto'
import fs from 'node:fs'
import {
  AppStoreServerAPIClient,
  Environment,
  type LastTransactionsItem,
  type StatusResponse,
} from '@apple/app-store-server-library'
import { getBillingConfig } from '../config.js'
import type { createDatabase } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { type Logger, workerLogger } from '../lib/logger.js'
import { applyBillingEvent } from '../repositories/billing-repository.js'
import { readByUser, readDue, readOwner } from '../repositories/reconcile-repository.js'
import { verifyRenewal, verifyTransaction } from './apple-billing-verifier.js'

type Database = ReturnType<typeof createDatabase>['db']
type BillingConfig = ReturnType<typeof getBillingConfig>

// =============================================================================
// 常量与类型定义
// =============================================================================

export const RECONCILABLE_SUBSCRIPTION_STATUSES = ['active', 'grace_period', 'billing_retry'] as const
export const RECONCILE_LOOKAHEAD_MS = 60 * 60 * 1000
export const DEFAULT_SUBSCRIPTION_RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000
const RECONCILE_BATCH_SIZE = 100

export type AppleSubscriptionStatusClient = {
  getAllSubscriptionStatuses(originalTransactionId: string): Promise<StatusResponse>
}

export type ReconcileItemResult = {
  originalTransactionId: string
  userId: string | null
  matchedItems: number
  updated: boolean
  appleStatus: number | null
}

export type ReconcileUserResult = {
  userId: string
  scanned: number
  succeeded: number
  failed: number
  results: ReconcileItemResult[]
}

export type ReconcileBatchResult = {
  scanned: number
  succeeded: number
  failed: number
}

export type SubscriptionReconcileDeps = {
  getBillingConfig?: typeof getBillingConfig
  verifyTransaction?: typeof verifyTransaction
  verifyRenewal?: typeof verifyRenewal
  applyBillingEvent?: typeof applyBillingEvent
  logger?: Logger
  batchSize?: number
}

// =============================================================================
// App Store Connect .p8 私钥加载与 API 客户端构造
// =============================================================================

export function loadAppStorePrivateKey(
  rawValue: string | undefined,
  readFileSyncFn: (filePath: string, encoding: BufferEncoding) => string = (filePath, encoding) =>
    fs.readFileSync(filePath, encoding),
): string {
  const trimmed = rawValue?.trim()
  if (!trimmed) {
    throw new Error('App Store Server API 配置无效：APPLE_APP_STORE_PRIVATE_KEY')
  }

  let privateKeyPem: string
  if (trimmed.includes('-----BEGIN ')) {
    privateKeyPem = (rawValue ?? '').replace(/\\n/g, '\n')
  } else {
    try {
      privateKeyPem = readFileSyncFn(trimmed, 'utf8')
    } catch {
      throw new Error('App Store Server API 配置无效：APPLE_APP_STORE_PRIVATE_KEY')
    }
  }

  try {
    privateKeyPem = privateKeyPem.trimStart()
    const key = createPrivateKey(privateKeyPem)
    if (
      !privateKeyPem.startsWith('-----BEGIN PRIVATE KEY-----') ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      throw new Error()
    }
  } catch {
    throw new Error('App Store Server API 配置无效：APPLE_APP_STORE_PRIVATE_KEY')
  }

  return privateKeyPem
}

export function hasAppleServerApiCredentials(
  config: Pick<BillingConfig, 'APPLE_APP_STORE_ISSUER_ID' | 'APPLE_APP_STORE_KEY_ID' | 'APPLE_APP_STORE_PRIVATE_KEY'>,
): boolean {
  return (
    Boolean(config.APPLE_APP_STORE_ISSUER_ID?.trim()) ||
    Boolean(config.APPLE_APP_STORE_KEY_ID?.trim()) ||
    Boolean(config.APPLE_APP_STORE_PRIVATE_KEY?.trim())
  )
}

export function createMockAppleSubscriptionStatusClient(
  resolver?: (originalTransactionId: string) => StatusResponse | Promise<StatusResponse>,
): AppleSubscriptionStatusClient {
  return {
    async getAllSubscriptionStatuses(originalTransactionId: string): Promise<StatusResponse> {
      if (resolver) return await resolver(originalTransactionId)
      return { data: [] }
    },
  }
}

export function createAppleSubscriptionStatusClient(
  config: BillingConfig = getBillingConfig(),
  readFileSyncFn?: (filePath: string, encoding: BufferEncoding) => string,
): AppleSubscriptionStatusClient | null {
  if (config.APPLE_BILLING_MODE === 'disabled') return null
  if (config.APPLE_BILLING_MODE === 'mock') return createMockAppleSubscriptionStatusClient()

  const issuerId = config.APPLE_APP_STORE_ISSUER_ID?.trim()
  if (!issuerId) {
    throw new Error('App Store Server API 配置无效：APPLE_APP_STORE_ISSUER_ID')
  }
  const keyId = config.APPLE_APP_STORE_KEY_ID?.trim()
  if (!keyId) {
    throw new Error('App Store Server API 配置无效：APPLE_APP_STORE_KEY_ID')
  }
  const bundleId = config.APPLE_ALLOWED_AUDIENCES[0]?.trim()
  if (!bundleId) {
    throw new Error('App Store Server API 配置无效：APPLE_ALLOWED_AUDIENCES')
  }
  const signingKey = loadAppStorePrivateKey(config.APPLE_APP_STORE_PRIVATE_KEY, readFileSyncFn)
  const environment = config.APPLE_BILLING_ENVIRONMENT === 'production' ? Environment.PRODUCTION : Environment.SANDBOX

  return new AppStoreServerAPIClient(signingKey, keyId, issuerId, bundleId, environment)
}

// =============================================================================
// 主动对账服务与周期调度
// =============================================================================

function extractLastTransactions(response: StatusResponse): LastTransactionsItem[] {
  if (!Array.isArray(response.data)) return []
  const items: LastTransactionsItem[] = []
  for (const group of response.data) {
    if (Array.isArray(group.lastTransactions)) {
      items.push(...group.lastTransactions)
    }
  }
  return items
}

export function createSubscriptionReconcileService(
  db: Database,
  client: AppleSubscriptionStatusClient,
  deps: SubscriptionReconcileDeps = {},
) {
  const readBillingConfig = deps.getBillingConfig ?? getBillingConfig
  const decodeTransaction = deps.verifyTransaction ?? verifyTransaction
  const decodeRenewal = deps.verifyRenewal ?? verifyRenewal
  const persistBillingEvent = deps.applyBillingEvent ?? applyBillingEvent
  const logger = deps.logger ?? workerLogger
  const batchSize = deps.batchSize ?? RECONCILE_BATCH_SIZE

  async function reconcileOriginalTransactionId(
    originalTransactionId: string,
    options: { userId?: string; signal?: AbortSignal } = {},
  ): Promise<ReconcileItemResult> {
    const billingConfig = readBillingConfig()
    if (billingConfig.APPLE_BILLING_MODE === 'disabled') {
      throw new AppError('BILLING_UNAVAILABLE')
    }
    if (options.signal?.aborted) {
      throw new Error('RECONCILE_ABORTED')
    }

    let resolvedUserId = options.userId
    if (!resolvedUserId) {
      const [existing] = await readOwner(db, originalTransactionId)
      resolvedUserId = existing?.userId
    }

    const statusResponse = await client.getAllSubscriptionStatuses(originalTransactionId)
    const allItems = extractLastTransactions(statusResponse)
    const candidates = allItems.filter(
      (item) => !item.originalTransactionId || item.originalTransactionId === originalTransactionId,
    )

    let matchedItems = 0
    let latestAppleStatus: number | null = null

    for (const item of candidates) {
      if (options.signal?.aborted) break
      const signedTransactionInfo = item.signedTransactionInfo?.trim()
      if (!signedTransactionInfo) continue

      const transaction = await decodeTransaction(signedTransactionInfo)
      if (transaction.originalTransactionId && transaction.originalTransactionId !== originalTransactionId) {
        continue
      }

      const signedRenewalInfo = item.signedRenewalInfo?.trim()
      const renewal = signedRenewalInfo ? await decodeRenewal(signedRenewalInfo) : undefined
      const appleStatus = typeof item.status === 'number' ? item.status : undefined

      await persistBillingEvent(db, {
        source: 'reconcile',
        transaction,
        ...(renewal ? { renewal } : {}),
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        ...(appleStatus !== undefined ? { status: appleStatus } : {}),
      })

      matchedItems += 1
      if (appleStatus !== undefined) latestAppleStatus = appleStatus
    }

    logger.info({
      event: matchedItems > 0 ? 'subscription_reconcile_item_synced' : 'subscription_reconcile_item_empty',
      originalTransactionId,
      ...(resolvedUserId ? { userId: resolvedUserId } : {}),
      matchedItems,
      ...(latestAppleStatus !== null ? { appleStatus: latestAppleStatus } : {}),
    })

    return {
      originalTransactionId,
      userId: resolvedUserId ?? null,
      matchedItems,
      updated: matchedItems > 0,
      appleStatus: latestAppleStatus,
    }
  }

  async function reconcileByUserId(
    userId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ReconcileUserResult> {
    const billingConfig = readBillingConfig()
    if (billingConfig.APPLE_BILLING_MODE === 'disabled') {
      throw new AppError('BILLING_UNAVAILABLE')
    }

    const rows = await readByUser(db, userId, billingConfig.APPLE_BILLING_ENVIRONMENT)

    const results: ReconcileItemResult[] = []
    let succeeded = 0
    let failed = 0

    for (const row of rows) {
      if (options.signal?.aborted) break
      try {
        results.push(
          await reconcileOriginalTransactionId(row.originalTransactionId, {
            userId: row.userId,
            signal: options.signal,
          }),
        )
        succeeded += 1
      } catch (error) {
        failed += 1
        logger.warn({
          event: 'subscription_reconcile_item_failed',
          originalTransactionId: row.originalTransactionId,
          userId: row.userId,
          errorName: error instanceof Error ? error.name : undefined,
          ...(error instanceof AppError ? { errorCode: error.code } : {}),
        })
      }
    }

    return {
      userId,
      scanned: rows.length,
      succeeded,
      failed,
      results,
    }
  }

  async function reconcileDueSubscriptions(
    options: { now?: Date; signal?: AbortSignal } = {},
  ): Promise<ReconcileBatchResult> {
    const billingConfig = readBillingConfig()
    if (billingConfig.APPLE_BILLING_MODE === 'disabled') {
      return { scanned: 0, succeeded: 0, failed: 0 }
    }

    const now = options.now ?? new Date()
    const horizon = new Date(now.getTime() + RECONCILE_LOOKAHEAD_MS)

    let afterId: string | undefined
    let scanned = 0
    let succeeded = 0
    let failed = 0

    while (!options.signal?.aborted) {
      const batch = await readDue(
        db,
        billingConfig.APPLE_BILLING_ENVIRONMENT,
        RECONCILABLE_SUBSCRIPTION_STATUSES,
        horizon,
        afterId,
        batchSize,
      )

      for (const row of batch) {
        if (options.signal?.aborted) break
        afterId = row.id
        scanned += 1
        try {
          await reconcileOriginalTransactionId(row.originalTransactionId, {
            userId: row.userId,
            signal: options.signal,
          })
          succeeded += 1
        } catch (error) {
          failed += 1
          logger.warn({
            event: 'subscription_reconcile_item_failed',
            originalTransactionId: row.originalTransactionId,
            userId: row.userId,
            errorName: error instanceof Error ? error.name : undefined,
            ...(error instanceof AppError ? { errorCode: error.code } : {}),
          })
        }
      }

      if (batch.length < batchSize) break
    }

    logger.info({
      event: 'subscription_reconcile_batch_completed',
      scanned,
      succeeded,
      failed,
    })

    return { scanned, succeeded, failed }
  }

  return {
    reconcileOriginalTransactionId,
    reconcileByUserId,
    reconcileDueSubscriptions,
  }
}

export type SubscriptionReconcileService = ReturnType<typeof createSubscriptionReconcileService>

export function startSubscriptionReconcile(
  runBatch: (signal: AbortSignal) => Promise<unknown>,
  intervalMs = DEFAULT_SUBSCRIPTION_RECONCILE_INTERVAL_MS,
  onError?: (error: unknown) => void,
) {
  const controller = new AbortController()
  let running: Promise<void> | undefined

  function run() {
    if (running || controller.signal.aborted) return
    running = Promise.resolve()
      .then(() => runBatch(controller.signal))
      .then(() => undefined)
      .catch((error) => {
        if (!controller.signal.aborted) {
          if (onError) onError(error)
          else {
            workerLogger.warn({
              event: 'subscription_reconcile_error',
              errorCode: 'SUBSCRIPTION_RECONCILE_ERROR',
              errorName: error instanceof Error ? error.name : undefined,
            })
          }
        }
      })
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
