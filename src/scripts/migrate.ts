/**
 * [INPUT]: 使用数据库地址配置、Drizzle 迁移器和仓库 drizzle/ 目录。
 * [OUTPUT]: 提供 runMigrations 迁移函数，作为独立入口执行生产数据库迁移。
 * [POS]: 生产容器与预发发布前的独立迁移入口，不依赖 drizzle-kit 开发依赖。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getDatabaseUrl } from '../config.js'
import { createDatabase } from '../db/client.js'
import { createLogger } from '../lib/logger.js'

export function resolveMigrationsFolder(baseUrl = import.meta.url): string {
  return fileURLToPath(new URL('../../drizzle', baseUrl))
}

export async function runMigrations(
  databaseUrl = getDatabaseUrl(),
  migrationsFolder = resolveMigrationsFolder(),
): Promise<void> {
  const { db, pool } = createDatabase(databaseUrl)
  try {
    await migrate(db, { migrationsFolder })
  } finally {
    await pool.end()
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
  const logger = createLogger('migrate')
  runMigrations()
    .then(() => {
      logger.info({ event: 'db_migrate_succeeded' })
    })
    .catch((error) => {
      logger.error({
        event: 'db_migrate_failed',
        errorCode: 'DB_MIGRATE_FAILED',
        errorName: error instanceof Error ? error.name : undefined,
      })
      process.exit(1)
    })
}
