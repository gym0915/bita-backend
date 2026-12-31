/**
 * [INPUT]: 使用 Drizzle 连接与素盘、器物表。
 * [OUTPUT]: 提供素盘引用计数、器物联查、创建、按 ID 查询、按状态与关键词模糊搜索排序列表和更新仓储接口。
 * [POS]: 运营后台素材管理与 C 端目录同步共用的 PostgreSQL 数据访问层。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, count, desc, eq, ilike, or, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { plainPlates, platingAssets } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import type { PlainPlateQuery, PlatingAssetKind, PlatingAssetStatus } from '../schemas/plating-assets.js'

type Database = ReturnType<typeof createDatabase>['db']

export type PlainPlateRecord = typeof plainPlates.$inferSelect
export type PlatingAssetRecord = typeof platingAssets.$inferSelect & { plainPlate?: PlainPlateRecord | null }
export type NewPlatingAssetInput = typeof platingAssets.$inferInsert
export type UpdatePlatingAssetInput = Partial<
  Pick<
    PlatingAssetRecord,
    | 'name'
    | 'nameEn'
    | 'sortOrder'
    | 'status'
    | 'objectKey'
    | 'imageUrl'
    | 'thumbObjectKey'
    | 'thumbUrl'
    | 'sha256'
    | 'mimeType'
    | 'byteSize'
    | 'width'
    | 'height'
    | 'plainPlateId'
    | 'plainObjectKey'
    | 'plainImageUrl'
    | 'plainSha256'
    | 'textureObjectKey'
    | 'textureImageUrl'
    | 'textureSha256'
    | 'metaJson'
    | 'uploadedAt'
    | 'publishedAt'
    | 'retiredAt'
    | 'updatedAt'
  >
>

export interface PlatingAssetRepository {
  createPlain(values: typeof plainPlates.$inferInsert): Promise<PlainPlateRecord>
  updatePlain(
    id: string,
    values: Partial<typeof plainPlates.$inferInsert>,
  ): Promise<(PlainPlateRecord & { vesselCount: number }) | undefined>
  listPlain(query: PlainPlateQuery): Promise<(PlainPlateRecord & { vesselCount: number })[]>

  create(values: NewPlatingAssetInput): Promise<PlatingAssetRecord>
  findById(id: string): Promise<PlatingAssetRecord | undefined>
  list(filter?: { kind?: PlatingAssetKind; status?: PlatingAssetStatus; q?: string }): Promise<PlatingAssetRecord[]>
  update(id: string, patch: UpdatePlatingAssetInput): Promise<PlatingAssetRecord | undefined>
}

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const direct = (error as { code?: string }).code
  const cause = (error.cause as { code?: string } | undefined)?.code
  return direct === '23505' || cause === '23505'
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&')
}

export function createPlatingAssetRepository(db: Database): PlatingAssetRepository {
  const joined = () =>
    db
      .select({ asset: platingAssets, plainPlate: plainPlates })
      .from(platingAssets)
      .leftJoin(plainPlates, eq(platingAssets.plainPlateId, plainPlates.id))
  async function bindPlate(tx: Parameters<Parameters<Database['transaction']>[0]>[0], id: string) {
    const [plate] = await tx.select().from(plainPlates).where(eq(plainPlates.id, id)).for('share')
    if (plate?.status !== 'active') throw new AppError('VALIDATION_ERROR', '请选择已启用的素盘')
    return { plainObjectKey: plate.objectKey, plainImageUrl: plate.imageUrl, plainSha256: plate.sha256 }
  }
  return {
    async createPlain(values) {
      try {
        const [plate] = await db.insert(plainPlates).values(values).returning()
        if (!plate) throw new Error('素盘写入失败')
        return plate
      } catch (error) {
        if (isUniqueViolation(error)) throw new AppError('PLATING_ASSET_CODE_CONFLICT')
        throw error
      }
    },
    async updatePlain(id, values) {
      const [plate] = await db.update(plainPlates).set(values).where(eq(plainPlates.id, id)).returning()
      if (!plate) return undefined
      const vesselCount = await db.$count(platingAssets, eq(platingAssets.plainPlateId, id))
      return { ...plate, vesselCount }
    },
    async listPlain(query) {
      const pattern = query.q ? '%' + escapeIlikePattern(query.q) + '%' : undefined
      const rows = await db
        .select({ plate: plainPlates, vesselCount: count(platingAssets.id) })
        .from(plainPlates)
        .leftJoin(platingAssets, eq(platingAssets.plainPlateId, plainPlates.id))
        .where(
          and(
            query.status ? eq(plainPlates.status, query.status) : undefined,
            pattern ? or(ilike(plainPlates.name, pattern), ilike(plainPlates.code, pattern)) : undefined,
          ),
        )
        .groupBy(plainPlates.id)
        .orderBy(asc(plainPlates.sortOrder), desc(plainPlates.createdAt), asc(plainPlates.id))
      return rows.map(({ plate, vesselCount }) => ({ ...plate, vesselCount }))
    },
    async create(values) {
      try {
        const [created] = await db.transaction(async (tx) => {
          const snapshot = values.plainPlateId ? await bindPlate(tx, values.plainPlateId) : {}
          return tx
            .insert(platingAssets)
            .values({ ...values, ...snapshot })
            .returning()
        })
        if (!created) throw new Error('摆盘素材写入失败')
        return created
      } catch (error) {
        if (isUniqueViolation(error)) throw new AppError('PLATING_ASSET_CODE_CONFLICT')
        throw error
      }
    },

    async findById(id) {
      const [record] = await joined().where(eq(platingAssets.id, id)).limit(1)
      return record && { ...record.asset, plainPlate: record.plainPlate }
    },

    async list(filter) {
      const conditions = []
      if (filter?.kind) conditions.push(eq(platingAssets.kind, filter.kind))
      if (filter?.status) conditions.push(eq(platingAssets.status, filter.status))
      if (filter?.q) {
        const pattern = `%${escapeIlikePattern(filter.q)}%`
        conditions.push(
          sql`(${platingAssets.name} ILIKE ${pattern} ESCAPE '\\' OR COALESCE(${platingAssets.nameEn}, '') ILIKE ${pattern} ESCAPE '\\' OR ${platingAssets.code} ILIKE ${pattern} ESCAPE '\\')`,
        )
      }
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined

      const rows = await joined()
        .where(whereClause)
        .orderBy(asc(platingAssets.sortOrder), desc(platingAssets.createdAt), asc(platingAssets.id))
      return rows.map(({ asset, plainPlate }) => ({ ...asset, plainPlate }))
    },

    async update(id, patch) {
      const [updated] = await db.transaction(async (tx) => {
        const snapshot = patch.plainPlateId ? await bindPlate(tx, patch.plainPlateId) : {}
        return tx
          .update(platingAssets)
          .set({ ...patch, ...snapshot })
          .where(eq(platingAssets.id, id))
          .returning()
      })
      return updated
    },
  }
}
