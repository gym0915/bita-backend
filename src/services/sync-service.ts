/**
 * [INPUT]: 使用同步仓储和同步请求与响应契约。
 * [OUTPUT]: 顺序应用推送变更，并返回分页拉取结果。
 * [POS]: 冲突快照与拉取共用时间格式和墓碑脱敏规则。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { z } from 'zod'
import type { createSyncRepository } from '../repositories/sync-repository.js'
import type {
  syncPullQuerySchema, syncPullResponseSchema, syncPushRequestSchema, syncPushResponseSchema,
  syncRecipeServerRecordSchema,
} from '../schemas/sync.js'

type SyncRepository = ReturnType<typeof createSyncRepository>
type SyncRow = Awaited<ReturnType<SyncRepository['pullRecipeChanges']>>['changes'][number]
type PushResponse = z.infer<typeof syncPushResponseSchema>

function serializeServerRecord(record: SyncRow): z.infer<typeof syncRecipeServerRecordSchema> {
  const { revision, syncSeq, updatedAt, deletedAt, plateSeedId, contentJson } = record
  return {
    revision, syncSeq,
    updatedAt: updatedAt.toISOString(),
    deletedAt: deletedAt?.toISOString() ?? null,
    plateSeedId: deletedAt === null ? plateSeedId : null,
    data: deletedAt === null ? contentJson : null,
  }
}

export function createSyncService(repository: SyncRepository) {
  return {
    async push(userId: string, { mutations }: z.infer<typeof syncPushRequestSchema>): Promise<PushResponse> {
      const results: PushResponse['results'] = []
      for (const mutation of mutations) {
        const { clientMutationId, entityType, entityId, baseRevision, operation } = mutation
        const input = { userId, clientMutationId, entityId, baseRevision }
        const result = await repository.applyRecipeMutation(operation === 'upsert'
          ? { ...input, operation, contentJson: mutation.payload, plateSeedId: mutation.plateSeedId }
          : { ...input, operation })
        const identity = { clientMutationId, entityType, entityId }
        switch (result.status) {
          case 'applied':
            results.push({
              ...identity, entityId: result.entityId, status: result.status,
              revision: result.revision, syncSeq: result.syncSeq,
            })
            break
          case 'conflict':
            results.push({ ...identity, status: result.status, serverRecord: serializeServerRecord(result.serverRecord) })
            break
          case 'rejected':
            results.push({ ...identity, status: result.status, reason: result.reason })
            break
        }
      }
      return { results }
    },

    async pull(userId: string, { cursor, limit }: z.infer<typeof syncPullQuerySchema>): Promise<z.infer<typeof syncPullResponseSchema>> {
      const { changes, nextCursor, hasMore } = await repository.pullRecipeChanges({ userId, cursor, limit })
      return {
        changes: changes.map((row) => ({ entityType: 'recipe', entityId: row.id, ...serializeServerRecord(row) })),
        nextCursor,
        hasMore,
      }
    },
  }
}
