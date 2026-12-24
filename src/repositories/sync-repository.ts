/**
 * [INPUT]: 使用账号锁、同步与营养表、媒体仓储和摆盘契约。
 * [OUTPUT]: 提交食谱与食记变更（含洞洞墙摆放参数省略保留），读取增量、首屏快照和历史回填。
 * [POS]: 写入由账号锁排序。增量、引导和回填在只读快照内共用实体组装。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNull, lt, lte, type SQL, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { createDatabase } from '../db/client.js'
import {
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
  recipes,
  syncMutations,
  users,
} from '../db/schema.js'
import {
  DEFAULT_MEAL_TIMEZONE,
  formatLocalDateInTimezone,
  MEAL_IMAGE_ROLES,
  type MealSyncedImage,
  type MealSyncPayload,
} from '../schemas/meal.js'
import type { MediaEntityType } from '../schemas/media.js'
import type { NormalizedRect, PlatingState } from '../schemas/plating.js'
import type { RecipeContent } from '../schemas/recipe.js'
import {
  RECIPE_IMAGE_ROLES,
  type RecipeImageBinding,
  type RecipeSyncedImage,
  type SYNC_REJECTION_REASONS,
  type syncMealBackfillQuerySchema,
  type syncRecipeBackfillQuerySchema,
} from '../schemas/sync.js'
import { createMediaRepository } from './media-repository.js'
import { lockUserForSync } from './sync-account-lock.js'

export { lockUserForSync } from './sync-account-lock.js'

type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type RecipeMutation = {
  userId: string
  clientMutationId: string
  entityId: string
  baseRevision: number
} & (
  | {
      operation: 'upsert'
      contentJson: RecipeContent
      plateSeedId?: string | null
      images: RecipeImageBinding[]
      plating: PlatingState | null
      pendingStickerBounds: NormalizedRect | null
    }
  | { operation: 'delete' }
)

const recipeSyncColumns = {
  id: recipes.id,
  revision: recipes.revision,
  syncSeq: recipes.syncSeq,
  deletedAt: recipes.deletedAt,
  updatedAt: recipes.updatedAt,
  plateSeedId: recipes.plateSeedId,
  platingJson: recipes.platingJson,
  pendingStickerBoundsJson: recipes.pendingStickerBoundsJson,
  contentJson: recipes.contentJson,
}
type RecipeSyncRow = Pick<typeof recipes.$inferSelect, keyof typeof recipeSyncColumns>
type RecipeSyncRecord = RecipeSyncRow & { images: RecipeSyncedImage[] }
type DeletedAsset = { id: string; objectKey: string }
type AppliedMutation = {
  status: 'applied'
  replayed: boolean
  entityId: string
  revision: number
  syncSeq: number
  deletedAssets: DeletedAsset[]
}
type RecipeMutationResult =
  | AppliedMutation
  | { status: 'conflict'; serverRecord: RecipeSyncRecord }
  | { status: 'rejected'; reason: (typeof SYNC_REJECTION_REASONS)[number] }

class ConcurrentRecipeIdConflict extends Error {}

export async function allocateNextSyncSeq(tx: Transaction, userId: string) {
  const [user] = await tx
    .update(users)
    .set({
      lastSyncSeq: sql`${users.lastSyncSeq} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(users.id, userId))
    .returning({ syncSeq: users.lastSyncSeq })
  if (!user) throw new Error('同步账号不存在')
  if (!Number.isSafeInteger(user.syncSeq)) throw new Error('同步序号超出安全整数范围')
  return user.syncSeq
}

type MealMutation = Pick<RecipeMutation, 'userId' | 'clientMutationId' | 'entityId' | 'baseRevision'> &
  ({ operation: 'upsert'; payload: MealSyncPayload } | { operation: 'delete' })
type VisibleMealEdit = typeof mealEdits.$inferSelect & { status: 'succeeded' | 'unchanged' }
type MealRecord = typeof meals.$inferSelect & {
  images: MealSyncedImage[]
  nutritionAnalyses: (typeof mealNutritionAnalyses.$inferSelect)[]
  edits: VisibleMealEdit[]
}
type MealMutationResult =
  | AppliedMutation
  | { status: 'conflict'; serverRecord: MealRecord }
  | Extract<RecipeMutationResult, { status: 'rejected' }>

class ConcurrentMealIdConflict extends Error {}

async function findReplay(tx: Transaction, userId: string, clientMutationId: string) {
  const [replay] = await tx
    .select({
      entityId: syncMutations.entityId,
      revision: syncMutations.resultingRevision,
      syncSeq: syncMutations.resultingSyncSeq,
    })
    .from(syncMutations)
    .where(and(eq(syncMutations.userId, userId), eq(syncMutations.clientMutationId, clientMutationId)))
  return replay
}

function loadEntityImages(
  tx: Transaction,
  userId: string,
  entityType: 'meal',
  entityIds: string[],
): Promise<Map<string, MealSyncedImage[]>>
function loadEntityImages(
  tx: Transaction,
  userId: string,
  entityType: 'recipe',
  entityIds: string[],
): Promise<Map<string, RecipeSyncedImage[]>>
async function loadEntityImages(tx: Transaction, userId: string, entityType: MediaEntityType, entityIds: string[]) {
  const grouped = new Map<string, RecipeSyncedImage[]>()
  if (!entityIds.length) return grouped
  const rows = await tx
    .select({
      entityId: mediaReferences.entityId,
      role: mediaReferences.role,
      assetId: mediaAssets.id,
      sha256: mediaAssets.sha256,
      mimeType: mediaAssets.mimeType,
      byteSize: mediaAssets.byteSize,
      width: mediaAssets.width,
      height: mediaAssets.height,
    })
    .from(mediaReferences)
    .innerJoin(mediaAssets, eq(mediaReferences.mediaAssetId, mediaAssets.id))
    .where(
      and(
        eq(mediaReferences.userId, userId),
        eq(mediaAssets.userId, userId),
        eq(mediaReferences.entityType, entityType),
        sql`${mediaReferences.entityId} = ANY(${sql.param(entityIds)}::uuid[])`,
        eq(mediaAssets.status, 'ready'),
        isNull(mediaAssets.deletedAt),
      ),
    )
    .orderBy(asc(mediaReferences.entityId), asc(mediaReferences.role))
  const allowedRoles = entityType === 'meal' ? MEAL_IMAGE_ROLES : RECIPE_IMAGE_ROLES
  for (const { entityId, role, ...metadata } of rows) {
    const allowedRole = allowedRoles.find((value) => value === role)
    if (!allowedRole) continue
    const images = grouped.get(entityId) ?? []
    images.push({ role: allowedRole, ...metadata })
    grouped.set(entityId, images)
  }
  return grouped
}

export function loadMealImages(tx: Transaction, userId: string, mealIds: string[]) {
  return loadEntityImages(tx, userId, 'meal', mealIds)
}

async function loadRecipeRecords(tx: Transaction, userId: string, rows: RecipeSyncRow[]) {
  const activeRecipeIds = rows.filter((row) => row.deletedAt === null).map((row) => row.id)
  const images = await loadEntityImages(tx, userId, 'recipe', activeRecipeIds)
  return rows.map((row): RecipeSyncRecord => ({ ...row, images: images.get(row.id) ?? [] }))
}

function groupByMealId<Row extends { mealId: string }>(rows: Row[]) {
  const grouped = new Map<string, Row[]>()
  for (const row of rows) {
    const list = grouped.get(row.mealId) ?? []
    list.push(row)
    grouped.set(row.mealId, list)
  }
  return grouped
}

export async function loadMealNutritionAnalyses(tx: Transaction, userId: string, mealIds: string[]) {
  const rows = mealIds.length
    ? await tx
        .select()
        .from(mealNutritionAnalyses)
        .where(
          and(
            eq(mealNutritionAnalyses.userId, userId),
            sql`${mealNutritionAnalyses.mealId} = ANY(${sql.param(mealIds)}::uuid[])`,
            isNull(mealNutritionAnalyses.deletedAt),
          ),
        )
        .orderBy(asc(mealNutritionAnalyses.mealId), asc(mealNutritionAnalyses.version))
    : []
  return groupByMealId(rows)
}

async function loadMealEdits(tx: Transaction, userId: string, mealIds: string[]) {
  const rows = mealIds.length
    ? await tx
        .select()
        .from(mealEdits)
        .where(
          and(
            eq(mealEdits.userId, userId),
            sql`${mealEdits.mealId} = ANY(${sql.param(mealIds)}::uuid[])`,
            isNull(mealEdits.deletedAt),
            inArray(mealEdits.status, ['succeeded', 'unchanged']),
          ),
        )
        .orderBy(asc(mealEdits.mealId), asc(mealEdits.createdAt), asc(mealEdits.id))
    : []
  return groupByMealId(
    rows.filter((row): row is VisibleMealEdit => row.status === 'succeeded' || row.status === 'unchanged'),
  )
}

async function loadMealRecords(tx: Transaction, userId: string, rows: (typeof meals.$inferSelect)[]) {
  const activeMealIds = rows.filter((row) => row.deletedAt === null).map((row) => row.id)
  const images = await loadMealImages(tx, userId, activeMealIds)
  const nutritionAnalyses = await loadMealNutritionAnalyses(tx, userId, activeMealIds)
  const edits = await loadMealEdits(tx, userId, activeMealIds)
  return rows.map(
    (row): MealRecord => ({
      ...row,
      images: images.get(row.id) ?? [],
      nutritionAnalyses: nutritionAnalyses.get(row.id) ?? [],
      edits: edits.get(row.id) ?? [],
    }),
  )
}

const recoverySnapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const

function activeMeals(userId: string, snapshotSyncSeq: number) {
  return and(eq(meals.userId, userId), isNull(meals.deletedAt), lte(meals.syncSeq, snapshotSyncSeq))
}

// PostgreSQL 时间戳保留微秒。游标直接读取该精度，避免 JS Date 截断导致漏项。
function cursorTimestamp(column: typeof meals.mealDate | typeof recipes.updatedAt) {
  return sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

function selectBackfillMeals(tx: Transaction, userId: string, snapshotSyncSeq: number, bounds: SQL | undefined) {
  return tx
    .select({ ...getTableColumns(meals), cursorMealDate: cursorTimestamp(meals.mealDate) })
    .from(meals)
    .where(and(activeMeals(userId, snapshotSyncSeq), bounds))
    .orderBy(desc(meals.mealLocalDate), desc(meals.mealDate), desc(meals.id))
}

function mealBackfillCursor(row: { mealLocalDate: string; cursorMealDate: string; id: string }) {
  return { beforeLocalDate: row.mealLocalDate, beforeMealDate: row.cursorMealDate, beforeId: row.id }
}

async function selectRecipeBackfill(
  tx: Transaction,
  userId: string,
  { snapshotSyncSeq, beforeUpdatedAt, beforeId, limit }: z.infer<typeof syncRecipeBackfillQuerySchema>,
) {
  const rows = await tx
    .select({ ...recipeSyncColumns, cursorUpdatedAt: cursorTimestamp(recipes.updatedAt) })
    .from(recipes)
    .where(
      and(
        eq(recipes.userId, userId),
        isNull(recipes.deletedAt),
        lte(recipes.syncSeq, snapshotSyncSeq),
        beforeUpdatedAt && beforeId
          ? sql`(${recipes.updatedAt}, ${recipes.id}) < (${beforeUpdatedAt}::timestamptz, ${beforeId}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(recipes.updatedAt), desc(recipes.id))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const hasMore = rows.length > limit
  return {
    recipes: await loadRecipeRecords(tx, userId, page),
    hasMore,
    nextCursor: hasMore && last ? { beforeUpdatedAt: last.cursorUpdatedAt, beforeId: last.id } : null,
  }
}

export function createSyncRepository(db: Database, media = createMediaRepository(db)) {
  function replaceImageReferences(
    tx: Transaction,
    entity: { userId: string; entityId: string; entityType: MediaEntityType },
    images: RecipeImageBinding[],
  ) {
    return media.replaceEntityReferences(tx, {
      ...entity,
      references: images.map(({ role, assetId }) => ({ role, mediaAssetId: assetId })),
    })
  }

  async function markReleasedAssets(tx: Transaction, userId: string, assetIds: string[]) {
    if (!assetIds.length) return []
    return (await media.markUnreferencedAssetsDeleted(tx, userId, assetIds)).deletedAssets
  }

  return {
    async applyRecipeMutation(input: RecipeMutation): Promise<RecipeMutationResult> {
      try {
        return await db.transaction<RecipeMutationResult>(
          async (tx) => {
            const userId = await lockUserForSync(tx, input.userId)
            const { clientMutationId, entityId, operation, baseRevision } = input
            const entity = { userId, entityId, entityType: 'recipe' as const }
            const replay = await findReplay(tx, userId, clientMutationId)
            if (replay) return { status: 'applied', replayed: true, deletedAssets: [], ...replay }

            async function applied(id: string, revision: number, syncSeq: number, deletedAssets: DeletedAsset[]) {
              await tx.insert(syncMutations).values({
                ...entity,
                clientMutationId,
                entityId: id,
                operation,
                resultingRevision: revision,
                resultingSyncSeq: syncSeq,
              })
              return { status: 'applied' as const, replayed: false, entityId: id, revision, syncSeq, deletedAssets }
            }

            const [existing] = await tx
              .select({ ...recipeSyncColumns, userId: recipes.userId })
              .from(recipes)
              .where(eq(recipes.id, entityId))
            if (existing) {
              const { userId: ownerId, ...row } = existing
              if (ownerId !== userId) return { status: 'rejected', reason: 'entity_ownership_conflict' }
              if (operation === 'delete' && existing.deletedAt !== null) {
                return applied(existing.id, existing.revision, existing.syncSeq, [])
              }
              if (existing.deletedAt !== null || existing.revision !== baseRevision) {
                const [serverRecord] = await loadRecipeRecords(tx, userId, [row])
                return { status: 'conflict', serverRecord }
              }
            } else if (operation === 'delete' || baseRevision !== 0) {
              return { status: 'rejected', reason: 'not_found' }
            }

            let unboundAssetIds: string[] = []
            if (operation === 'upsert') {
              const replaced = await replaceImageReferences(tx, entity, input.images)
              if (!replaced.ok) return { status: 'rejected', reason: 'invalid_media_reference' }
              unboundAssetIds = replaced.unboundAssetIds
            }

            const syncSeq = await allocateNextSyncSeq(tx, userId)
            const revision = (existing?.revision ?? 0) + 1
            const version = { revision, syncSeq }
            const ownedRecipe = and(eq(recipes.id, entityId), eq(recipes.userId, userId))
            let id = existing?.id ?? entityId

            if (operation === 'upsert') {
              const values = {
                ...version,
                title: input.contentJson.name,
                contentJson: input.contentJson,
                plateSeedId: input.plateSeedId === undefined ? (existing?.plateSeedId ?? null) : input.plateSeedId,
                platingJson: input.plating,
                pendingStickerBoundsJson: input.pendingStickerBounds,
              }
              if (existing) {
                await tx
                  .update(recipes)
                  .set({ ...values, updatedAt: sql`now()` })
                  .where(ownedRecipe)
              } else {
                const [inserted] = await tx
                  .insert(recipes)
                  .values({ id, userId, ...values })
                  .onConflictDoNothing({ target: recipes.id })
                  .returning({ id: recipes.id })
                // 其他账号可并发抢占同一 UUID。回滚本次分配的序号。
                if (!inserted) throw new ConcurrentRecipeIdConflict()
                id = inserted.id
              }
            } else {
              await tx
                .update(recipes)
                .set({ ...version, deletedAt: sql`now()`, updatedAt: sql`now()` })
                .where(ownedRecipe)
              unboundAssetIds = await media.removeAllEntityReferences(tx, entity)
            }

            const deletedAssets = await markReleasedAssets(tx, userId, unboundAssetIds)
            return applied(id, revision, syncSeq, deletedAssets)
          },
          { isolationLevel: 'read committed' },
        )
      } catch (error) {
        if (error instanceof ConcurrentRecipeIdConflict) {
          return { status: 'rejected', reason: 'entity_ownership_conflict' }
        }
        throw error
      }
    },

    async applyMealMutation(input: MealMutation): Promise<MealMutationResult> {
      try {
        return await db.transaction<MealMutationResult>(
          async (tx) => {
            const userId = await lockUserForSync(tx, input.userId)
            const { clientMutationId, entityId, operation, baseRevision } = input
            const entity = { userId, entityId, entityType: 'meal' as const }
            const replay = await findReplay(tx, userId, clientMutationId)
            if (replay) return { ...replay, status: 'applied', replayed: true, deletedAssets: [] }

            async function applied(id: string, revision: number, syncSeq: number, deletedAssets: DeletedAsset[]) {
              await tx.insert(syncMutations).values({
                ...entity,
                entityId: id,
                clientMutationId,
                operation,
                resultingRevision: revision,
                resultingSyncSeq: syncSeq,
              })
              return { status: 'applied' as const, replayed: false, entityId: id, revision, syncSeq, deletedAssets }
            }

            const [existing] = await tx.select().from(meals).where(eq(meals.id, entityId))
            if (existing) {
              if (existing.userId !== userId) return { status: 'rejected', reason: 'entity_ownership_conflict' }
              if (existing.deletedAt && operation === 'delete')
                return applied(existing.id, existing.revision, existing.syncSeq, [])
              if (existing.deletedAt || existing.revision !== baseRevision) {
                const [serverRecord] = await loadMealRecords(tx, userId, [existing])
                return { status: 'conflict', serverRecord }
              }
            } else if (operation === 'delete' || baseRevision !== 0) {
              return { status: 'rejected', reason: 'not_found' }
            }

            let unboundAssetIds: string[] = []
            if (operation === 'upsert') {
              const replaced = await replaceImageReferences(tx, entity, input.payload.images)
              if (!replaced.ok) return { status: 'rejected', reason: 'invalid_media_reference' }
              unboundAssetIds = replaced.unboundAssetIds
            }

            const syncSeq = await allocateNextSyncSeq(tx, userId)
            const revision = (existing?.revision ?? 0) + 1
            const owned = and(eq(meals.id, entityId), eq(meals.userId, userId))
            let id = existing?.id ?? entityId
            if (operation === 'upsert') {
              const payload = input.payload
              const mealDate = new Date(payload.mealDate)
              const photoTakenAt =
                typeof payload.photoTakenAt === 'string' ? new Date(payload.photoTakenAt) : payload.photoTakenAt
              // 同步推送只写客户端字段。营养列和版本由服务端任务维护。
              const values = {
                revision,
                syncSeq,
                mealDate,
                sourceKind: payload.sourceKind,
                title: payload.title,
                recognitionInputRole: payload.recognitionInputRole ?? null,
                mealLocalDate: payload.mealLocalDate,
                mealTimezone: payload.mealTimezone,
                photoTakenAt,
                initialInputJson: payload.initialInput,
                platingJson: payload.plating ?? null,
                pendingStickerBoundsJson: payload.pendingStickerBounds ?? null,
                wallPlacementJson:
                  payload.wallPlacement === undefined ? (existing?.wallPlacementJson ?? null) : payload.wallPlacement,
              }
              if (existing) {
                await tx
                  .update(meals)
                  .set({ ...values, updatedAt: sql`now()` })
                  .where(owned)
              } else {
                const mealTimezone = payload.mealTimezone ?? DEFAULT_MEAL_TIMEZONE
                const [inserted] = await tx
                  .insert(meals)
                  .values({
                    ...values,
                    id,
                    userId,
                    mealTimezone,
                    mealLocalDate: payload.mealLocalDate ?? formatLocalDateInTimezone(mealDate, mealTimezone),
                    photoTakenAt: photoTakenAt ?? null,
                    initialInputJson: payload.initialInput ?? null,
                  })
                  .onConflictDoNothing({ target: meals.id })
                  .returning({ id: meals.id })
                if (!inserted) throw new ConcurrentMealIdConflict()
                id = inserted.id
              }
            } else {
              await tx
                .update(meals)
                .set({ revision, syncSeq, deletedAt: sql`now()`, updatedAt: sql`now()` })
                .where(owned)
              unboundAssetIds = await media.removeAllEntityReferences(tx, entity)
            }
            const deletedAssets = await markReleasedAssets(tx, userId, unboundAssetIds)
            return applied(id, revision, syncSeq, deletedAssets)
          },
          { isolationLevel: 'read committed' },
        )
      } catch (error) {
        if (error instanceof ConcurrentMealIdConflict)
          return { status: 'rejected', reason: 'entity_ownership_conflict' }
        throw error
      }
    },

    async pullChanges({ userId, cursor, limit }: { userId: string; cursor: number; limit: number }) {
      return db.transaction(
        async (tx) => {
          const result = await tx.execute<{ entity_type: 'recipe' | 'meal'; id: string }>(sql`
          SELECT 'recipe' AS entity_type, id, sync_seq FROM recipes WHERE user_id = ${userId} AND sync_seq > ${cursor}
          UNION ALL
          SELECT 'meal' AS entity_type, id, sync_seq FROM meals WHERE user_id = ${userId} AND sync_seq > ${cursor}
          ORDER BY sync_seq ASC LIMIT ${limit + 1}
        `)
          const page = result.rows.slice(0, limit)
          const recipeIds = page.filter((key) => key.entity_type === 'recipe').map((key) => key.id)
          const mealIds = page.filter((key) => key.entity_type === 'meal').map((key) => key.id)
          const recipeRows = recipeIds.length
            ? await tx
                .select(recipeSyncColumns)
                .from(recipes)
                .where(and(eq(recipes.userId, userId), inArray(recipes.id, recipeIds)))
            : []
          const mealRows = mealIds.length
            ? await tx
                .select()
                .from(meals)
                .where(and(eq(meals.userId, userId), inArray(meals.id, mealIds)))
            : []
          const recipeById = new Map((await loadRecipeRecords(tx, userId, recipeRows)).map((row) => [row.id, row]))
          const mealById = new Map((await loadMealRecords(tx, userId, mealRows)).map((row) => [row.id, row]))
          const changes = page.map(({ entity_type: entityType, id }) =>
            entityType === 'recipe' ? { entityType, ...recipeById.get(id)! } : { entityType, ...mealById.get(id)! },
          )
          return { changes, hasMore: result.rows.length > limit, nextCursor: changes.at(-1)?.syncSeq ?? cursor }
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      )
    },

    async pullRecipeChanges({ userId, cursor, limit }: { userId: string; cursor: number; limit: number }) {
      return db.transaction(
        async (tx) => {
          const rows = await tx
            .select(recipeSyncColumns)
            .from(recipes)
            .where(and(eq(recipes.userId, userId), gt(recipes.syncSeq, cursor)))
            .orderBy(asc(recipes.syncSeq))
            .limit(limit + 1)
          const changes = await loadRecipeRecords(tx, userId, rows.slice(0, limit))
          return { changes, hasMore: rows.length > limit, nextCursor: changes.at(-1)?.syncSeq ?? cursor }
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      )
    },

    bootstrap(userId: string, { fromDate, recipeLimit }: { fromDate: string; recipeLimit: number }) {
      return db.transaction(async (tx) => {
        const [user] = await tx.select({ snapshotSyncSeq: users.lastSyncSeq }).from(users).where(eq(users.id, userId))
        if (!user) throw new Error('同步账号不存在')
        const { snapshotSyncSeq } = user
        const dates = await tx
          .selectDistinct({ localDate: meals.mealLocalDate })
          .from(meals)
          .where(activeMeals(userId, snapshotSyncSeq))
          .orderBy(desc(meals.mealLocalDate))
        const mealDates = dates.map(({ localDate }) => localDate)
        const mealRows = await selectBackfillMeals(tx, userId, snapshotSyncSeq, gte(meals.mealLocalDate, fromDate))
        const oldestDate = mealDates.at(-1)
        const hasMoreMeals = oldestDate !== undefined && oldestDate < fromDate
        const lastMeal = mealRows.at(-1)
        const { recipes, ...recipesBackfill } = await selectRecipeBackfill(tx, userId, {
          snapshotSyncSeq,
          limit: recipeLimit,
        })
        return {
          snapshotSyncSeq,
          mealDates,
          meals: await loadMealRecords(tx, userId, mealRows),
          mealsBackfill: {
            hasMore: hasMoreMeals,
            nextCursor: hasMoreMeals ? (lastMeal ? mealBackfillCursor(lastMeal) : { beforeLocalDate: fromDate }) : null,
          },
          recipes,
          recipesBackfill,
        }
      }, recoverySnapshot)
    },

    backfillMeals(
      userId: string,
      {
        snapshotSyncSeq,
        beforeLocalDate,
        beforeMealDate,
        beforeId,
        fromDate,
        toDate,
        limit,
      }: z.infer<typeof syncMealBackfillQuerySchema>,
    ) {
      return db.transaction(async (tx) => {
        if (fromDate && toDate) {
          const rows = await selectBackfillMeals(
            tx,
            userId,
            snapshotSyncSeq,
            and(gte(meals.mealLocalDate, fromDate), lte(meals.mealLocalDate, toDate)),
          )
          return { meals: await loadMealRecords(tx, userId, rows), hasMore: false, nextCursor: null }
        }
        if (!beforeLocalDate) throw new Error('顺序回填缺少日期游标')
        const bounds =
          beforeMealDate && beforeId
            ? sql`(${meals.mealLocalDate}, ${meals.mealDate}, ${meals.id}) < (${beforeLocalDate}, ${beforeMealDate}::timestamptz, ${beforeId}::uuid)`
            : lt(meals.mealLocalDate, beforeLocalDate)
        const rows = await selectBackfillMeals(tx, userId, snapshotSyncSeq, bounds).limit(limit + 1)
        const page = rows.slice(0, limit)
        const last = page.at(-1)
        const hasMore = rows.length > limit
        return {
          meals: await loadMealRecords(tx, userId, page),
          hasMore,
          nextCursor: hasMore && last ? mealBackfillCursor(last) : null,
        }
      }, recoverySnapshot)
    },

    backfillRecipes(userId: string, options: z.infer<typeof syncRecipeBackfillQuerySchema>) {
      return db.transaction((tx) => selectRecipeBackfill(tx, userId, options), recoverySnapshot)
    },
  }
}
