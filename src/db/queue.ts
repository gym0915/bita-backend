/**
 * [INPUT]: 使用 PostgreSQL 连接配置、pg-boss、Drizzle 事务和可选的队列错误回调。
 * [OUTPUT]: 注册 AI 任务队列，并用调用方事务提交队列项。
 * [POS]: API 与 Worker 共用的队列边界，队列数据写入 pgboss。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sql } from 'drizzle-orm'
import { fromDrizzle, PgBoss } from 'pg-boss'
import { apiLogger } from '../lib/logger.js'
import type { createDatabase } from './client.js'

export const QUEUE_NAMES = {
  RECIPE_GENERATE: 'recipe_generate',
  RECIPE_TRIAGE: 'recipe_triage',
  MEAL_IMAGE_ANALYSIS: 'meal_image_analysis',
  PLATING_RECOGNITION: 'plating_recognition',
  RECIPE_NUTRITION: 'recipe_nutrition',
  MEAL_EDIT: 'meal_edit',
} as const

const DEFAULT_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 5,
  retryBackoff: true,
  expireInSeconds: 600,
}

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export function createQueue(
  databaseUrl: string,
  onError = () => apiLogger.error({ event: 'queue_error', errorCode: 'QUEUE_ERROR' }),
) {
  const boss = new PgBoss({ connectionString: databaseUrl, schema: 'pgboss' })
  boss.on('error', () => onError())
  return boss
}

export async function startQueue(boss: PgBoss) {
  await boss.start()
  for (const queue of Object.values(QUEUE_NAMES)) await boss.createQueue(queue, DEFAULT_QUEUE_OPTIONS)
}

type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES]

export async function enqueueAiJob(
  boss: PgBoss,
  tx: Transaction,
  { queueName, jobId, retryLimit }: { queueName: QueueName; jobId: string; retryLimit: number },
) {
  const queueJobId = await boss.send(queueName, { jobId }, { retryLimit, db: fromDrizzle(tx, sql) })
  if (queueJobId === null) throw new Error('AI 任务入队失败')
  return queueJobId
}

export function enqueueRecipeGenerateJob(
  boss: PgBoss,
  tx: Transaction,
  payload: { jobId: string; retryLimit: number },
) {
  return enqueueAiJob(boss, tx, { ...payload, queueName: QUEUE_NAMES.RECIPE_GENERATE })
}
