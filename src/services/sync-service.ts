/**
 * [INPUT]: 使用多实体同步仓储、营养格式校验、响应契约、可选媒体清理回调与同步变更指标回调。
 * [OUTPUT]: 提交推送变更并清理对象。返回增量、首屏快照和历史回填（含食记洞洞墙摆放参数）。
 * [POS]: 增量、冲突、引导和回填共用食谱与食记序列化。手动编辑复用营养快照序列化。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { z } from 'zod'
import type { createSyncRepository } from '../repositories/sync-repository.js'
import { mealSyncedNutritionAnalysisSchema } from '../schemas/meal-nutrition.js'
import type {
  syncBootstrapQuerySchema,
  syncBootstrapResponseSchema,
  syncMealBackfillQuerySchema,
  syncMealBackfillResponseSchema,
  syncMealServerRecordSchema,
  syncPullQuerySchema,
  syncPullResponseSchema,
  syncPushRequestSchema,
  syncPushResponseSchema,
  syncRecipeBackfillQuerySchema,
  syncRecipeBackfillResponseSchema,
  syncRecipeServerRecordSchema,
} from '../schemas/sync.js'

type NutritionRow = Extract<SyncRow, { entityType: 'meal' }>['nutritionAnalyses'][number]

export function serializeMealAnalysis(row: NutritionRow) {
  const {
    id,
    version,
    previousSnapshotId,
    formatVersion,
    snapshotJson,
    provider,
    modelName,
    promptVersion,
    createdAt,
    energyKcal,
    proteinG,
    fatG,
    carbsG,
    fiberG,
  } = row
  return {
    id,
    version,
    previousSnapshotId,
    formatVersion: mealSyncedNutritionAnalysisSchema.shape.formatVersion.parse(formatVersion),
    snapshot: snapshotJson,
    provider,
    modelName,
    promptVersion,
    totals: { energyKcal, proteinG, fatG, carbsG, fiberG },
    createdAt: createdAt.toISOString(),
  }
}

type SyncRepository = ReturnType<typeof createSyncRepository>
type SyncRow = Awaited<ReturnType<SyncRepository['pullChanges']>>['changes'][number]
type PushResponse = z.infer<typeof syncPushResponseSchema>

function serializeRecipe(
  record: Omit<Extract<SyncRow, { entityType: 'recipe' }>, 'entityType'>,
): z.infer<typeof syncRecipeServerRecordSchema> {
  const { revision, syncSeq, updatedAt, deletedAt } = record
  const active = deletedAt === null
  return {
    revision,
    syncSeq,
    updatedAt: updatedAt.toISOString(),
    deletedAt: deletedAt?.toISOString() ?? null,
    plateSeedId: active ? record.plateSeedId : null,
    images: active ? record.images : [],
    plating: active ? record.platingJson : null,
    pendingStickerBounds: active ? record.pendingStickerBoundsJson : null,
    data: active ? record.contentJson : null,
  }
}

function serializeMeal(
  record: Omit<Extract<SyncRow, { entityType: 'meal' }>, 'entityType'>,
): z.infer<typeof syncMealServerRecordSchema> {
  const {
    revision,
    syncSeq,
    updatedAt,
    deletedAt,
    mealDate,
    mealLocalDate,
    mealTimezone,
    photoTakenAt,
    sourceKind,
    title,
    recognitionInputRole,
    images,
    edible,
    imageRecognitionStatus,
    currentSnapshotId,
  } = record
  return {
    revision,
    syncSeq,
    updatedAt: updatedAt.toISOString(),
    deletedAt: deletedAt?.toISOString() ?? null,
    data: deletedAt
      ? null
      : {
          mealDate: mealDate.toISOString(),
          mealLocalDate,
          mealTimezone,
          photoTakenAt: photoTakenAt?.toISOString() ?? null,
          sourceKind,
          title,
          recognitionInputRole,
          images,
          plating: record.platingJson,
          pendingStickerBounds: record.pendingStickerBoundsJson,
          wallPlacement: record.wallPlacementJson ?? null,
          edible,
          imageRecognitionStatus,
          currentSnapshotId,
          nutritionAnalyses: record.nutritionAnalyses.map(serializeMealAnalysis),
          edits: record.edits.map(
            ({
              id,
              instructionText,
              status,
              baseSnapshotId,
              resultSnapshotId,
              responseJson,
              createdAt,
              updatedAt,
            }) => ({
              id,
              instructionText,
              status,
              baseSnapshotId,
              resultSnapshotId,
              response: responseJson,
              createdAt: createdAt.toISOString(),
              updatedAt: updatedAt.toISOString(),
            }),
          ),
        },
  }
}

type CleanUpObject = (assetId: string, objectKey: string) => Promise<void>
type SyncPushMutationStatus = 'applied' | 'conflict' | 'rejected'
type SyncServiceOptions = {
  onPushMutation?: (entry: { entityType: 'recipe' | 'meal'; status: SyncPushMutationStatus }) => void
}

export function createSyncService(
  repository: SyncRepository,
  cleanUpObject?: CleanUpObject,
  options?: SyncServiceOptions,
) {
  const onPushMutation = options?.onPushMutation
  return {
    async push(userId: string, { mutations }: z.infer<typeof syncPushRequestSchema>): Promise<PushResponse> {
      const results: PushResponse['results'] = []
      for (const mutation of mutations) {
        const { clientMutationId, entityType, entityId, baseRevision, operation } = mutation
        const input = { userId, clientMutationId, entityId, baseRevision }
        const identity = { clientMutationId, entityType, entityId }
        let result:
          | Awaited<ReturnType<typeof repository.applyMealMutation>>
          | Awaited<ReturnType<typeof repository.applyRecipeMutation>>
        if (entityType === 'meal') {
          const mealResult = await repository.applyMealMutation(
            operation === 'upsert' ? { ...input, operation, payload: mutation.payload } : { ...input, operation },
          )
          if (mealResult.status === 'conflict') {
            onPushMutation?.({ entityType, status: 'conflict' })
            results.push({
              ...identity,
              entityType,
              status: 'conflict',
              serverRecord: serializeMeal(mealResult.serverRecord),
            })
            continue
          }
          result = mealResult
        } else {
          result = await repository.applyRecipeMutation(
            operation === 'upsert'
              ? {
                  ...input,
                  operation,
                  contentJson: mutation.payload,
                  plateSeedId: mutation.plateSeedId,
                  images: mutation.images,
                  plating: mutation.plating,
                  pendingStickerBounds: mutation.pendingStickerBounds,
                }
              : { ...input, operation },
          )
          if (result.status === 'conflict') {
            onPushMutation?.({ entityType, status: 'conflict' })
            results.push({
              ...identity,
              entityType,
              status: 'conflict',
              serverRecord: serializeRecipe(result.serverRecord),
            })
            continue
          }
        }
        switch (result.status) {
          case 'applied':
            if (cleanUpObject) {
              for (const { id, objectKey } of result.deletedAssets) await cleanUpObject(id, objectKey)
            }
            onPushMutation?.({ entityType, status: 'applied' })
            results.push({
              ...identity,
              entityId: result.entityId,
              status: result.status,
              revision: result.revision,
              syncSeq: result.syncSeq,
            })
            break
          case 'rejected':
            onPushMutation?.({ entityType, status: 'rejected' })
            results.push({ ...identity, status: result.status, reason: result.reason })
            break
        }
      }
      return { results }
    },

    async pull(
      userId: string,
      { cursor, limit }: z.infer<typeof syncPullQuerySchema>,
    ): Promise<z.infer<typeof syncPullResponseSchema>> {
      const { changes, nextCursor, hasMore } = await repository.pullChanges({ userId, cursor, limit })
      return {
        changes: changes.map((row) =>
          row.entityType === 'recipe'
            ? { entityType: row.entityType, entityId: row.id, ...serializeRecipe(row) }
            : { entityType: row.entityType, entityId: row.id, ...serializeMeal(row) },
        ),
        nextCursor,
        hasMore,
      }
    },

    async bootstrap(
      userId: string,
      { localDate, mealDays, recipeLimit }: z.infer<typeof syncBootstrapQuerySchema>,
    ): Promise<z.infer<typeof syncBootstrapResponseSchema>> {
      const date = new Date(`${localDate}T00:00:00.000Z`)
      date.setUTCDate(date.getUTCDate() - (mealDays - 1))
      const fromDate = date.getUTCFullYear() < 1 ? '0001-01-01' : date.toISOString().slice(0, 10)
      const { meals, recipes, ...snapshot } = await repository.bootstrap(userId, { fromDate, recipeLimit })
      return {
        ...snapshot,
        meals: meals.map((row) => ({ entityId: row.id, ...serializeMeal(row) })),
        recipes: recipes.map((row) => ({ entityId: row.id, ...serializeRecipe(row) })),
      }
    },

    async backfillMeals(
      userId: string,
      options: z.infer<typeof syncMealBackfillQuerySchema>,
    ): Promise<z.infer<typeof syncMealBackfillResponseSchema>> {
      const { meals, ...page } = await repository.backfillMeals(userId, options)
      return { meals: meals.map((row) => ({ entityId: row.id, ...serializeMeal(row) })), ...page }
    },

    async backfillRecipes(
      userId: string,
      options: z.infer<typeof syncRecipeBackfillQuerySchema>,
    ): Promise<z.infer<typeof syncRecipeBackfillResponseSchema>> {
      const { recipes, ...page } = await repository.backfillRecipes(userId, options)
      return { recipes: recipes.map((row) => ({ entityId: row.id, ...serializeRecipe(row) })), ...page }
    },
  }
}
