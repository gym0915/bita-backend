/**
 * [INPUT]: 创建资产前锁定活跃账号。使用媒体、AI 任务和账号表、sync-account-lock 的账号锁及对象键生成函数。
 * [OUTPUT]: 提供媒体复用、实体引用、无引用软删除和分批回收。
 * [POS]: 同步解绑、直接删除和定时回收均保护未结束任务的输入图。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import { and, asc, count, DrizzleQueryError, eq, gt, inArray, isNull, lt, notExists, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiJobs, mediaAssets, mediaReferences, users } from '../db/schema.js'
import { buildMediaObjectKey } from '../lib/object-storage.js'
import { lockUserForSync } from './sync-account-lock.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type MediaAsset = typeof mediaAssets.$inferSelect
type PendingAsset = Pick<MediaAsset, 'userId' | 'sha256' | 'mimeType' | 'byteSize' | 'width' | 'height' | 'purpose'>
type Entity = Pick<typeof mediaReferences.$inferSelect, 'userId' | 'entityType' | 'entityId'>
type AssetReference = Pick<typeof mediaReferences.$inferSelect, 'role' | 'mediaAssetId'>
type MarkReadyResult =
  { asset: MediaAsset; deduplicated: false } | { asset: MediaAsset; deduplicated: true; redundantObjectKey: string }
type ReplaceReferencesResult = { ok: false; invalidAssetIds: string[] } | { ok: true; unboundAssetIds: string[] }
type DeleteAssetResult =
  | { status: 'not_found' }
  | { status: 'already_deleted'; asset: Pick<MediaAsset, 'id' | 'objectKey' | 'storageDeletedAt'> }
  | { status: 'in_use'; referenceCount: number }
  | { status: 'deleted'; asset: Pick<MediaAsset, 'id' | 'objectKey'> }

const readyAsset = and(eq(mediaAssets.status, 'ready'), isNull(mediaAssets.deletedAt))
const pendingStorageDelete = and(eq(mediaAssets.status, 'deleted'), isNull(mediaAssets.storageDeletedAt))

const activeJob = sql`${aiJobs.status} in ('queued', 'active', 'processing')`
const jobImageId = sql<string>`lower(${aiJobs.inputPayload}->>'imageAssetId')`

async function countAssetReferences(tx: Transaction, userId: string, ids: string[]) {
  const entities = await tx
    .select({ id: mediaReferences.mediaAssetId, total: count() })
    .from(mediaReferences)
    .where(inArray(mediaReferences.mediaAssetId, ids))
    .groupBy(mediaReferences.mediaAssetId)
  const jobs = await tx
    .select({ id: jobImageId, total: count() })
    .from(aiJobs)
    .where(and(eq(aiJobs.userId, userId), activeJob, inArray(jobImageId, ids)))
    .groupBy(jobImageId)
  const counts = new Map(entities.map(({ id, total }) => [id, total]))
  for (const { id, total } of jobs) counts.set(id, (counts.get(id) ?? 0) + total)
  return counts
}

function orphanPending(olderThan: Date) {
  return and(eq(mediaAssets.status, 'pending'), isNull(mediaAssets.deletedAt), lt(mediaAssets.createdAt, olderThan))
}

function ownedAsset(userId: string, assetId: string) {
  return and(eq(mediaAssets.userId, userId), eq(mediaAssets.id, assetId))
}

function entityReferences({ userId, entityType, entityId }: Entity) {
  return and(
    eq(mediaReferences.userId, userId),
    eq(mediaReferences.entityType, entityType),
    eq(mediaReferences.entityId, entityId),
  )
}

async function findReadyByHash(db: Database | Transaction, userId: string, sha256: string) {
  const [asset] = await db
    .select()
    .from(mediaAssets)
    .where(and(eq(mediaAssets.userId, userId), eq(mediaAssets.sha256, sha256), readyAsset))
  return asset ?? null
}

async function lockOwnedAssets(tx: Transaction, userId: string, assetIds: readonly string[]) {
  if (assetIds.length === 0) return []
  return tx
    .select()
    .from(mediaAssets)
    .where(and(eq(mediaAssets.userId, userId), inArray(mediaAssets.id, [...new Set(assetIds)])))
    .orderBy(asc(mediaAssets.id))
    .for('update')
}

function isReadyHashConflict(error: unknown) {
  if (!(error instanceof DrizzleQueryError)) return false
  const cause = error.cause as { code?: string; constraint?: string } | undefined
  return cause?.code === '23505' && cause.constraint === 'media_assets_user_ready_sha256_idx'
}

export function createMediaRepository(db: Database) {
  return {
    findReadyAssetBySha256(userId: string, sha256: string) {
      return findReadyByHash(db, userId, sha256)
    },

    async createPendingAsset(input: PendingAsset) {
      const { userId, sha256, mimeType, byteSize, width, height, purpose } = input
      const id = randomUUID()
      const objectKey = buildMediaObjectKey(userId, id, mimeType)
      return db.transaction(async (tx) => {
        await lockUserForSync(tx, userId)
        const [asset] = await tx
          .insert(mediaAssets)
          .values({ id, userId, objectKey, sha256, mimeType, byteSize, width, height, purpose })
          .returning()
        return asset
      })
    },

    async findAssetByIdForUser(userId: string, assetId: string) {
      const [asset] = await db.select().from(mediaAssets).where(ownedAsset(userId, assetId))
      return asset ?? null
    },

    async findReadyAssetsByIdsForUser(userId: string, assetIds: readonly string[]) {
      if (assetIds.length === 0) return []
      return db
        .select()
        .from(mediaAssets)
        .where(and(eq(mediaAssets.userId, userId), inArray(mediaAssets.id, assetIds), readyAsset))
    },

    async markAssetReady(userId: string, assetId: string, verifiedAt: Date): Promise<MarkReadyResult | null> {
      return db.transaction(
        async (tx) => {
          const [pending] = await lockOwnedAssets(tx, userId, [assetId])
          if (!pending || pending.status === 'deleted' || pending.deletedAt) return null
          if (pending.status === 'ready') return { asset: pending, deduplicated: false }

          for (;;) {
            try {
              // 唯一索引冲突只回滚到保存点。账号和资产检查仍有效。
              const [asset] = await tx.transaction((savepoint) =>
                savepoint
                  .update(mediaAssets)
                  .set({ status: 'ready', verifiedAt, updatedAt: sql`now()` })
                  .where(ownedAsset(userId, assetId))
                  .returning(),
              )
              return { asset, deduplicated: false }
            } catch (error) {
              if (!isReadyHashConflict(error)) throw error
            }

            const existingReady = await findReadyByHash(tx, userId, pending.sha256)
            // 若冲突资产已被清理，重新尝试将当前资产置为 ready。
            if (!existingReady) continue
            await tx
              .update(mediaAssets)
              .set({ status: 'deleted', deletedAt: sql`now()`, updatedAt: sql`now()` })
              .where(ownedAsset(userId, assetId))
            return { asset: existingReady, deduplicated: true, redundantObjectKey: pending.objectKey }
          }
        },
        { isolationLevel: 'read committed' },
      )
    },

    async replaceEntityReferences(
      tx: Transaction,
      input: Entity & { references: readonly AssetReference[] },
    ): Promise<ReplaceReferencesResult> {
      const { userId, entityType, entityId, references } = input
      const nextByRole = new Map(references.map(({ role, mediaAssetId }) => [role, mediaAssetId.toLowerCase()]))
      if (nextByRole.size !== references.length) throw new Error('同一实体的媒体角色重复')

      await lockUserForSync(tx, userId)
      const current = await tx.select().from(mediaReferences).where(entityReferences(input))
      const targetIds = [...new Set(nextByRole.values())]
      // 同时锁定旧资产，后续清理本次解绑资产时沿用相同锁顺序。
      const locked = await lockOwnedAssets(tx, userId, [
        ...targetIds,
        ...current.map(({ mediaAssetId }) => mediaAssetId),
      ])
      const readyIds = new Set(
        locked.filter(({ status, deletedAt }) => status === 'ready' && deletedAt === null).map(({ id }) => id),
      )
      const invalidAssetIds = targetIds.filter((id) => !readyIds.has(id))
      if (invalidAssetIds.length > 0) return { ok: false, invalidAssetIds }

      const removed = current.filter(({ role, mediaAssetId }) => nextByRole.get(role) !== mediaAssetId)
      if (removed.length > 0) {
        await tx.delete(mediaReferences).where(
          inArray(
            mediaReferences.id,
            removed.map(({ id }) => id),
          ),
        )
      }
      const currentByRole = new Map(current.map(({ role, mediaAssetId }) => [role, mediaAssetId]))
      const added = [...nextByRole].filter(([role, mediaAssetId]) => currentByRole.get(role) !== mediaAssetId)
      if (added.length > 0) {
        await tx.insert(mediaReferences).values(
          added.map(([role, mediaAssetId]) => ({
            userId,
            entityType,
            entityId,
            role,
            mediaAssetId,
          })),
        )
      }
      return { ok: true, unboundAssetIds: [...new Set(removed.map(({ mediaAssetId }) => mediaAssetId))] }
    },

    async removeAllEntityReferences(tx: Transaction, entity: Entity) {
      await lockUserForSync(tx, entity.userId)
      const removed = await tx
        .delete(mediaReferences)
        .where(entityReferences(entity))
        .returning({ mediaAssetId: mediaReferences.mediaAssetId })
      return removed.map(({ mediaAssetId }) => mediaAssetId)
    },

    async markUnreferencedAssetsDeleted(tx: Transaction, userId: string, candidateAssetIds: readonly string[]) {
      const candidates = (await lockOwnedAssets(tx, userId, candidateAssetIds)).filter(
        ({ status }) => status !== 'deleted',
      )
      const deletedAssets: { id: string; objectKey: string }[] = []
      const retainedAssetIds: string[] = []
      if (candidates.length === 0) return { deletedAssets, retainedAssetIds }

      // 在拿到锁后重新读取引用。绑定事务此时已提交或仍在等待资产锁。
      const referencesByAsset = await countAssetReferences(
        tx,
        userId,
        candidates.map(({ id }) => id),
      )
      for (const { id, objectKey } of candidates) {
        if (referencesByAsset.get(id)) retainedAssetIds.push(id)
        else deletedAssets.push({ id, objectKey })
      }
      if (deletedAssets.length > 0) {
        await tx
          .update(mediaAssets)
          .set({ status: 'deleted', deletedAt: sql`now()`, updatedAt: sql`now()` })
          .where(
            and(
              eq(mediaAssets.userId, userId),
              inArray(
                mediaAssets.id,
                deletedAssets.map(({ id }) => id),
              ),
            ),
          )
      }
      return { deletedAssets, retainedAssetIds }
    },

    async deleteAssetIfUnreferenced(userId: string, assetId: string): Promise<DeleteAssetResult> {
      return db.transaction(
        async (tx) => {
          await lockUserForSync(tx, userId)
          const [asset] = await lockOwnedAssets(tx, userId, [assetId])
          if (!asset) return { status: 'not_found' }
          const { id, objectKey, storageDeletedAt } = asset
          if (asset.status === 'deleted' || asset.deletedAt !== null) {
            return { status: 'already_deleted', asset: { id, objectKey, storageDeletedAt } }
          }

          const referenceCount = (await countAssetReferences(tx, userId, [id])).get(id) ?? 0
          if (referenceCount > 0) return { status: 'in_use', referenceCount }

          await tx
            .update(mediaAssets)
            .set({ status: 'deleted', deletedAt: sql`now()`, updatedAt: sql`now()` })
            .where(ownedAsset(userId, id))
          return { status: 'deleted', asset: { id, objectKey } }
        },
        { isolationLevel: 'read committed' },
      )
    },

    async markStorageDeleted(assetId: string) {
      await db
        .update(mediaAssets)
        .set({ storageDeletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(eq(mediaAssets.id, assetId), pendingStorageDelete))
    },

    listOrphanPendingAssets(olderThan: Date, limit: number) {
      return db
        .select()
        .from(mediaAssets)
        .where(orphanPending(olderThan))
        .orderBy(asc(mediaAssets.createdAt), asc(mediaAssets.id))
        .limit(limit)
    },

    async expireOrphanPendingAssets(olderThan: Date, limit: number) {
      const candidates = db
        .select({ id: mediaAssets.id })
        .from(mediaAssets)
        .where(orphanPending(olderThan))
        .orderBy(asc(mediaAssets.createdAt), asc(mediaAssets.id))
        .limit(limit)
        .for('update', { skipLocked: true })

      const expired = await db
        .update(mediaAssets)
        .set({ status: 'deleted', deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(inArray(mediaAssets.id, candidates))
        .returning({ id: mediaAssets.id })
      return expired.length
    },

    async expireOrphanReadyAssets(cutoff: Date, limit: number) {
      const readySince = sql`coalesce(${mediaAssets.verifiedAt}, ${mediaAssets.createdAt})`
      return db.transaction(
        async (tx) => {
          const eligible = and(
            readyAsset,
            lt(readySince, cutoff.toISOString()),
            notExists(
              tx
                .select({ id: mediaReferences.id })
                .from(mediaReferences)
                .where(eq(mediaReferences.mediaAssetId, mediaAssets.id)),
            ),
            notExists(
              tx
                .select({ id: aiJobs.id })
                .from(aiJobs)
                .where(
                  and(activeJob, eq(aiJobs.userId, mediaAssets.userId), eq(jobImageId, sql`${mediaAssets.id}::text`)),
                ),
            ),
          )
          const candidates = await tx
            .select({ id: mediaAssets.id })
            .from(mediaAssets)
            .innerJoin(users, eq(users.id, mediaAssets.userId))
            .where(eligible)
            .orderBy(asc(readySince), asc(mediaAssets.id))
            .limit(limit)
            .for('update', { skipLocked: true, of: [users, mediaAssets] })
          if (candidates.length === 0) return 0

          // 取得锁后，用新快照复查刚提交的引用和任务。
          const expired = await tx
            .update(mediaAssets)
            .set({ status: 'deleted', deletedAt: sql`now()`, updatedAt: sql`now()` })
            .where(
              and(
                inArray(
                  mediaAssets.id,
                  candidates.map(({ id }) => id),
                ),
                eligible,
              ),
            )
            .returning({ id: mediaAssets.id })
          return expired.length
        },
        { isolationLevel: 'read committed' },
      )
    },

    async listPendingStorageDeletes(limit: number, afterId?: string) {
      return db
        .select({ id: mediaAssets.id, objectKey: mediaAssets.objectKey })
        .from(mediaAssets)
        .where(and(pendingStorageDelete, afterId === undefined ? undefined : gt(mediaAssets.id, afterId)))
        .orderBy(asc(mediaAssets.id))
        .limit(limit)
    },
  }
}
