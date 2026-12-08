/**
 * [INPUT]: 使用 Zod 和食谱 v1 内容契约。
 * [OUTPUT]: 定义同步枚举、批次与分页上限、请求校验和响应契约。
 * [POS]: 数据库共用同步枚举。同步接口共用冲突快照和拉取记录字段。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { recipeContentSchema } from './recipe.js'

export const SYNC_ENTITY_TYPES = ['recipe'] as const
export const SYNC_OPERATIONS = ['upsert', 'delete'] as const
export const SYNC_PUSH_MAX_BATCH_SIZE = 50
export const SYNC_PULL_DEFAULT_LIMIT = 100
export const SYNC_PULL_MAX_LIMIT = 200
export const SYNC_REJECTION_REASONS = ['not_found', 'entity_ownership_conflict'] as const

export type SyncEntityType = typeof SYNC_ENTITY_TYPES[number]
export type SyncOperation = typeof SYNC_OPERATIONS[number]

const mutationIdentity = {
  clientMutationId: z.uuid('clientMutationId 必须是有效的 UUID'),
  entityType: z.enum(SYNC_ENTITY_TYPES, 'entityType 仅支持 recipe'),
  entityId: z.uuid('entityId 必须是有效的 UUID'),
}
const invalidRevision = 'baseRevision 必须是非负安全整数'
const mutationBase = z.object({
  ...mutationIdentity,
  baseRevision: z.number(invalidRevision).int(invalidRevision).nonnegative(invalidRevision),
})
const upsertMutationSchema = mutationBase.extend({
  operation: z.literal('upsert'),
  payload: recipeContentSchema,
  plateSeedId: z.uuid('plateSeedId 必须是有效的 UUID').nullable().optional(),
})
const deleteMutationSchema = mutationBase.extend({
  operation: z.literal('delete'),
  payload: z.null('delete 的 payload 必须省略或为 null').optional(),
})

export const syncMutationSchema = z.discriminatedUnion('operation', [upsertMutationSchema, deleteMutationSchema],
  'operation 仅支持 upsert、delete')

export const syncPushRequestSchema = z.object({
  mutations: z.array(syncMutationSchema, 'mutations 必须是数组')
    .min(1, 'mutations 至少需要 1 条变更')
    .max(SYNC_PUSH_MAX_BATCH_SIZE, `mutations 不能超过 ${SYNC_PUSH_MAX_BATCH_SIZE} 条变更`),
}, '请求体必须是 JSON 对象')

const invalidCursor = 'cursor 必须是非负安全整数'
const invalidLimit = `limit 必须是 1 到 ${SYNC_PULL_MAX_LIMIT} 之间的整数`
const decimalQueryNumber = z.string().regex(/^\d+$/).transform(Number)

export const syncPullQuerySchema = z.object({
  cursor: z.union([decimalQueryNumber, z.number()], invalidCursor)
    .pipe(z.number(invalidCursor).int(invalidCursor).nonnegative(invalidCursor))
    .default(0),
  limit: z.union([decimalQueryNumber, z.number()], invalidLimit)
    .pipe(z.number(invalidLimit).int(invalidLimit).min(1, invalidLimit).max(SYNC_PULL_MAX_LIMIT, invalidLimit))
    .default(SYNC_PULL_DEFAULT_LIMIT),
})

const version = { revision: z.int().positive(), syncSeq: z.int().positive() }
const dateTime = z.iso.datetime({ offset: true })

export const syncRecipeServerRecordSchema = z.strictObject({
  ...version,
  updatedAt: dateTime,
  deletedAt: dateTime.nullable(),
  plateSeedId: z.uuid().nullable(),
  data: recipeContentSchema.nullable(),
}).refine(({ deletedAt, plateSeedId, data }) => (
  deletedAt === null ? data !== null : plateSeedId === null && data === null
))

export const syncPushResultItemSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...mutationIdentity, status: z.literal('applied'), ...version }),
  z.strictObject({ ...mutationIdentity, status: z.literal('conflict'), serverRecord: syncRecipeServerRecordSchema }),
  z.strictObject({ ...mutationIdentity, status: z.literal('rejected'), reason: z.enum(SYNC_REJECTION_REASONS) }),
])

export const syncPushResponseSchema = z.strictObject({ results: z.array(syncPushResultItemSchema) })

export const syncPullChangeSchema = syncRecipeServerRecordSchema.safeExtend({
  entityType: mutationIdentity.entityType,
  entityId: mutationIdentity.entityId,
})

export const syncPullResponseSchema = z.strictObject({
  changes: z.array(syncPullChangeSchema),
  nextCursor: z.int().nonnegative(),
  hasMore: z.boolean(),
})
