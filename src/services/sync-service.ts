/**
 * [INPUT]: 使用多实体同步仓储、响应契约及可选媒体清理回调。
 * [OUTPUT]: 顺序应用推送变更，序列化分页结果中的食记营养与编辑历史。
 * [POS]: 冲突快照与拉取共用完整食记结构和墓碑脱敏规则。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { z } from 'zod'
import type { createSyncRepository } from '../repositories/sync-repository.js'
import type {
  syncMealServerRecordSchema,
  syncPullQuerySchema,
  syncPullResponseSchema,
  syncPushRequestSchema,
  syncPushResponseSchema,
  syncRecipeServerRecordSchema,
} from '../schemas/sync.js'

type SyncRepository = ReturnType<typeof createSyncRepository>
type SyncRow = Awaited<ReturnType<SyncRepository['pullChanges']>>['changes'][number]
type PushResponse = z.infer<typeof syncPushResponseSchema>

function serializeRecipe(
  record: Omit<Extract<SyncRow, { entityType: 'recipe' }>, 'entityType'>,
): z.infer<typeof syncRecipeServerRecordSchema> {
  const { revision, syncSeq, updatedAt, deletedAt, plateSeedId, contentJson } = record
  return {
    revision,
    syncSeq,
    updatedAt: updatedAt.toISOString(),
    deletedAt: deletedAt?.toISOString() ?? null,
    plateSeedId: deletedAt === null ? plateSeedId : null,
    data: deletedAt === null ? contentJson : null,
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
    initialSummary,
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
          edible,
          initialSummary,
          imageRecognitionStatus,
          currentSnapshotId,
          nutritionAnalyses: record.nutritionAnalyses.map(
            ({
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
            }) => ({
              id,
              version,
              previousSnapshotId,
              formatVersion,
              snapshot: snapshotJson,
              provider,
              modelName,
              promptVersion,
              totals: { energyKcal, proteinG, fatG, carbsG, fiberG },
              createdAt: createdAt.toISOString(),
            }),
          ),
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

export function createSyncService(repository: SyncRepository, cleanUpObject?: CleanUpObject) {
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
            results.push({
              ...identity,
              entityType,
              status: 'conflict',
              serverRecord: serializeMeal(mealResult.serverRecord),
            })
            continue
          }
          if (mealResult.status === 'applied' && cleanUpObject) {
            for (const { id, objectKey } of mealResult.deletedAssets) await cleanUpObject(id, objectKey)
          }
          result = mealResult
        } else {
          result = await repository.applyRecipeMutation(
            operation === 'upsert'
              ? { ...input, operation, contentJson: mutation.payload, plateSeedId: mutation.plateSeedId }
              : { ...input, operation },
          )
          if (result.status === 'conflict') {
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
            results.push({
              ...identity,
              entityId: result.entityId,
              status: result.status,
              revision: result.revision,
              syncSeq: result.syncSeq,
            })
            break
          case 'rejected':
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
  }
}
