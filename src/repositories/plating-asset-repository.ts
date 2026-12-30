/**
 * [INPUT]: 使用 Drizzle 连接与 plating_assets 表。
 * [OUTPUT]: 提供摆盘公共素材的创建、按 ID 查询、按分类与状态排序列表和更新仓储接口。
 * [POS]: 运营后台素材管理与 C 端目录同步共用的 PostgreSQL 数据访问层。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, desc, eq } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { platingAssets } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import type { PlatingAssetKind, PlatingAssetStatus } from '../schemas/plating-assets.js'

type Database = ReturnType<typeof createDatabase>['db']

export type PlatingAssetRecord = typeof platingAssets.$inferSelect
export type NewPlatingAssetInput = typeof platingAssets.$inferInsert
export type UpdatePlatingAssetInput = Partial<
  Pick<PlatingAssetRecord, 'name' | 'nameEn' | 'sortOrder' | 'status' | 'metaJson' | 'retiredAt' | 'updatedAt'>
>

export interface PlatingAssetRepository {
  create(values: NewPlatingAssetInput): Promise<PlatingAssetRecord>
  findById(id: string): Promise<PlatingAssetRecord | undefined>
  list(filter?: { kind?: PlatingAssetKind; status?: PlatingAssetStatus }): Promise<PlatingAssetRecord[]>
  update(id: string, patch: UpdatePlatingAssetInput): Promise<PlatingAssetRecord | undefined>
}

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const direct = (error as { code?: string }).code
  const cause = (error.cause as { code?: string } | undefined)?.code
  return direct === '23505' || cause === '23505'
}

export function createPlatingAssetRepository(db: Database): PlatingAssetRepository {
  return {
    async create(values) {
      try {
        const [created] = await db.insert(platingAssets).values(values).returning()
        if (!created) throw new Error('摆盘素材写入失败')
        return created
      } catch (error) {
        if (isUniqueViolation(error)) throw new AppError('PLATING_ASSET_CODE_CONFLICT')
        throw error
      }
    },

    async findById(id) {
      const [record] = await db.select().from(platingAssets).where(eq(platingAssets.id, id)).limit(1)
      return record
    },

    async list(filter) {
      const conditions = []
      if (filter?.kind) conditions.push(eq(platingAssets.kind, filter.kind))
      if (filter?.status) conditions.push(eq(platingAssets.status, filter.status))
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined

      return db
        .select()
        .from(platingAssets)
        .where(whereClause)
        .orderBy(asc(platingAssets.sortOrder), desc(platingAssets.createdAt), asc(platingAssets.id))
    },

    async update(id, patch) {
      const [updated] = await db.update(platingAssets).set(patch).where(eq(platingAssets.id, id)).returning()
      return updated
    },
  }
}
