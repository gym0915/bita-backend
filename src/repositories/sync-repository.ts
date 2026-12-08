/**
 * [INPUT]: 使用 Drizzle 事务、账号、食谱和同步幂等表，以及食谱 v1 契约。
 * [OUTPUT]: 锁定账号并分配同步序号。应用单条食谱变更并按游标拉取。
 * [POS]: 与 Worker 共用账号锁。重复删除只记录当前墓碑版本。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { recipes, syncMutations, users } from '../db/schema.js'
import type { RecipeContent } from '../schemas/recipe.js'
import type { SYNC_REJECTION_REASONS } from '../schemas/sync.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type RecipeMutation = {
  userId: string
  clientMutationId: string
  entityId: string
  baseRevision: number
} & (
  | { operation: 'upsert'; contentJson: RecipeContent; plateSeedId?: string | null }
  | { operation: 'delete' }
)

const recipeSyncColumns = {
  id: recipes.id,
  revision: recipes.revision,
  syncSeq: recipes.syncSeq,
  deletedAt: recipes.deletedAt,
  updatedAt: recipes.updatedAt,
  plateSeedId: recipes.plateSeedId,
  contentJson: recipes.contentJson,
}
type RecipeSyncRecord = Pick<typeof recipes.$inferSelect, keyof typeof recipeSyncColumns>
type AppliedRecipeVersion = Pick<RecipeSyncRecord, 'revision' | 'syncSeq'> & { entityId: string }
type RecipeMutationResult =
  | ({ status: 'applied'; replayed: boolean } & AppliedRecipeVersion)
  | { status: 'conflict'; serverRecord: RecipeSyncRecord }
  | { status: 'rejected'; reason: typeof SYNC_REJECTION_REASONS[number] }

class ConcurrentRecipeIdConflict extends Error {}

export async function lockUserForSync(tx: Transaction, userId: string) {
  const [user] = await tx.select({ id: users.id }).from(users)
    .where(eq(users.id, userId)).for('update')
  if (!user) throw new Error('同步账号不存在')
  return user.id
}

export async function allocateNextSyncSeq(tx: Transaction, userId: string) {
  const [user] = await tx.update(users).set({
    lastSyncSeq: sql`${users.lastSyncSeq} + 1`,
    updatedAt: sql`now()`,
  }).where(eq(users.id, userId)).returning({ syncSeq: users.lastSyncSeq })
  if (!user) throw new Error('同步账号不存在')
  if (!Number.isSafeInteger(user.syncSeq)) throw new Error('同步序号超出安全整数范围')
  return user.syncSeq
}

export function createSyncRepository(db: Database) {
  return {
    async applyRecipeMutation(input: RecipeMutation): Promise<RecipeMutationResult> {
      try {
        return await db.transaction<RecipeMutationResult>(async (tx) => {
          const userId = await lockUserForSync(tx, input.userId)
          const { clientMutationId, operation, baseRevision } = input
          const [replay] = await tx.select({
            entityId: syncMutations.entityId,
            revision: syncMutations.resultingRevision,
            syncSeq: syncMutations.resultingSyncSeq,
          }).from(syncMutations).where(and(
            eq(syncMutations.userId, userId), eq(syncMutations.clientMutationId, clientMutationId),
          ))
          if (replay) return { status: 'applied', replayed: true, ...replay }

          async function recordAppliedMutation(version: AppliedRecipeVersion): Promise<RecipeMutationResult> {
            await tx.insert(syncMutations).values({
              userId, clientMutationId, entityType: 'recipe', entityId: version.entityId, operation,
              resultingRevision: version.revision, resultingSyncSeq: version.syncSeq,
            })
            return { status: 'applied', replayed: false, ...version }
          }

          const [existing] = await tx.select({ ...recipeSyncColumns, userId: recipes.userId })
            .from(recipes).where(eq(recipes.id, input.entityId))
          if (existing) {
            const { userId: ownerId, ...serverRecord } = existing
            if (ownerId !== userId) return { status: 'rejected', reason: 'entity_ownership_conflict' }
            if (operation === 'delete' && existing.deletedAt !== null) {
              return recordAppliedMutation({
                entityId: existing.id, revision: existing.revision, syncSeq: existing.syncSeq,
              })
            }
            if (existing.deletedAt !== null || existing.revision !== baseRevision) {
              return { status: 'conflict', serverRecord }
            }
          } else if (operation === 'delete' || baseRevision !== 0) {
            return { status: 'rejected', reason: 'not_found' }
          }

          const syncSeq = await allocateNextSyncSeq(tx, userId)
          const revision = (existing?.revision ?? 0) + 1
          const version = { revision, syncSeq }
          const ownedRecipe = and(eq(recipes.id, input.entityId), eq(recipes.userId, userId))
          let entityId = existing?.id ?? input.entityId

          if (operation === 'upsert') {
            const values = {
              ...version,
              title: input.contentJson.name,
              contentJson: input.contentJson,
              plateSeedId: input.plateSeedId === undefined ? (existing?.plateSeedId ?? null) : input.plateSeedId,
            }
            if (existing) {
              await tx.update(recipes).set({ ...values, updatedAt: sql`now()` }).where(ownedRecipe)
            } else {
              const [inserted] = await tx.insert(recipes).values({ id: entityId, userId, ...values })
                .onConflictDoNothing({ target: recipes.id }).returning({ id: recipes.id })
              // 其他账号可并发抢占同一 UUID。回滚本次分配的序号。
              if (!inserted) throw new ConcurrentRecipeIdConflict()
              entityId = inserted.id
            }
          } else {
            await tx.update(recipes).set({ ...version, deletedAt: sql`now()`, updatedAt: sql`now()` })
              .where(ownedRecipe)
          }

          return recordAppliedMutation({ entityId, ...version })
        }, { isolationLevel: 'read committed' })
      } catch (error) {
        if (error instanceof ConcurrentRecipeIdConflict) {
          return { status: 'rejected', reason: 'entity_ownership_conflict' }
        }
        throw error
      }
    },

    async pullRecipeChanges({ userId, cursor, limit }: { userId: string; cursor: number; limit: number }) {
      const rows = await db.select(recipeSyncColumns).from(recipes)
        .where(and(eq(recipes.userId, userId), gt(recipes.syncSeq, cursor)))
        .orderBy(asc(recipes.syncSeq)).limit(limit + 1)
      const changes = rows.slice(0, limit)
      return { changes, hasMore: rows.length > limit, nextCursor: changes.at(-1)?.syncSeq ?? cursor }
    },
  }
}
