/**
 * [INPUT]: 使用已校验的 PostgreSQL 连接配置。
 * [OUTPUT]: 创建 Drizzle 实例和可关闭的连接池。
 * [POS]: API 和建号脚本的数据库连接入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'

export function createDatabase(databaseUrl: string) {
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 })
  pool.on('error', () => console.error('数据库空闲连接断开'))
  return { pool, db: drizzle(pool) }
}
