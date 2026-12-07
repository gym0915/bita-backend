/**
 * [INPUT]: 使用 Drizzle Kit 和 src/config.ts 的数据库配置。
 * [OUTPUT]: 提供 public 业务表的 PostgreSQL 迁移配置。
 * [POS]: 将数据库结构入口与迁移目录连接。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { defineConfig } from 'drizzle-kit'
import { getDatabaseUrl } from './src/config.js'

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  schemaFilter: ['public'],
  out: './drizzle',
  dbCredentials: { url: getDatabaseUrl() },
})
