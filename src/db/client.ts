/**
 * [INPUT]: 使用已校验的 PostgreSQL 连接配置和可选的连接错误回调。
 * [OUTPUT]: 创建 Drizzle 实例和可关闭的连接池。
 * [POS]: API、Worker 和建号脚本共用的数据库连接入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { apiLogger } from '../lib/logger.js'

export function createDatabase(
  databaseUrl: string,
  onError = () => apiLogger.error({ event: 'db_pool_error', errorCode: 'DB_POOL_ERROR' }),
) {
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 })
  pool.on('error', () => onError())
  return { pool, db: drizzle(pool) }
}
