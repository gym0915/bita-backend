/**
 * [INPUT]: 使用 PostgreSQL 连接配置、pg-boss、Drizzle 事务和可选的队列错误回调。
 * [OUTPUT]: 创建食谱生成队列，按任务重试次数同事务入队。
 * [POS]: API 与 Worker 共用的队列边界，队列数据写入 pgboss。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sql } from 'drizzle-orm'
import { fromDrizzle, PgBoss } from 'pg-boss'
import type { createDatabase } from './client.js'

export const QUEUE_NAMES = { RECIPE_GENERATE: 'recipe_generate' } as const

const DEFAULT_RECIPE_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 5,
  retryBackoff: true,
  expireInSeconds: 600,
}

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export function createQueue(databaseUrl: string, onError = () => console.error('pg-boss 队列发生错误')) {
  const boss = new PgBoss({ connectionString: databaseUrl, schema: 'pgboss' })
  boss.on('error', () => onError())
  return boss
}

export async function startQueue(boss: PgBoss) {
  await boss.start()
  await boss.createQueue(QUEUE_NAMES.RECIPE_GENERATE, DEFAULT_RECIPE_QUEUE_OPTIONS)
}

export async function enqueueRecipeGenerateJob(
  boss: PgBoss, tx: Transaction, { jobId, retryLimit }: { jobId: string; retryLimit: number },
) {
  const queueJobId = await boss.send(QUEUE_NAMES.RECIPE_GENERATE, { jobId }, { retryLimit, db: fromDrizzle(tx, sql) })
  if (queueJobId === null) throw new Error('食谱生成任务入队失败')
  return queueJobId
}
