/**
 * [INPUT]: 使用 Zod、食谱 v1、食记同步、媒体和共享摆盘契约。
 * [OUTPUT]: 定义增量同步、首屏引导和历史回填的请求与响应契约。
 * [POS]: 食谱媒体和摆盘使用顶层字段。食记营养与编辑随正文返回。两类实体的拉取与冲突共用墓碑契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { mealLocalDateSchema, mealSyncPayloadSchema, mealSyncServerDataSchema } from './meal.js'
import { type MediaPurpose, mediaImageMetadataSchema } from './media.js'
import { normalizedRectSchema, platingStateSchema, validatePlatingImageBindings } from './plating.js'
import { recipeContentSchema } from './recipe.js'

export const SYNC_ENTITY_TYPES = ['recipe', 'meal'] as const
export const SYNC_OPERATIONS = ['upsert', 'delete'] as const
export const SYNC_PUSH_MAX_BATCH_SIZE = 50
export const SYNC_PULL_DEFAULT_LIMIT = 100
export const SYNC_PULL_MAX_LIMIT = 200
export const SYNC_REJECTION_REASONS = ['not_found', 'entity_ownership_conflict', 'invalid_media_reference'] as const
export const RECIPE_IMAGE_ROLES = [
  'display',
  'original',
  'foreground',
  'plating_foreground',
  'edible',
  'crop',
  'vision_sticker',
] as const satisfies readonly MediaPurpose[]

export type SyncEntityType = (typeof SYNC_ENTITY_TYPES)[number]
export type SyncOperation = (typeof SYNC_OPERATIONS)[number]

const mutationIdentity = {
  clientMutationId: z.uuid('clientMutationId 必须是有效的 UUID'),
  entityType: z.enum(SYNC_ENTITY_TYPES, 'entityType 仅支持 recipe、meal'),
  entityId: z.uuid('entityId 必须是有效的 UUID'),
}
const invalidRevision = 'baseRevision 必须是非负安全整数'
const mutationBase = z.object({
  ...mutationIdentity,
  baseRevision: z.number(invalidRevision).int(invalidRevision).nonnegative(invalidRevision),
})
export const recipeImageBindingSchema = z.strictObject({
  role: z.enum(RECIPE_IMAGE_ROLES),
  assetId: z.uuid('assetId 必须是有效的 UUID'),
})
export const recipeSyncedImageSchema = recipeImageBindingSchema.extend(mediaImageMetadataSchema.shape)
export type RecipeImageBinding = z.infer<typeof recipeImageBindingSchema>
export type RecipeSyncedImage = z.infer<typeof recipeSyncedImageSchema>

const recipeMediaState = {
  plating: platingStateSchema.nullable(),
  pendingStickerBounds: normalizedRectSchema.nullable(),
}

const recipeUpsertMutationSchema = mutationBase
  .extend({
    entityType: z.literal('recipe'),
    operation: z.literal('upsert'),
    payload: recipeContentSchema,
    plateSeedId: z.uuid('plateSeedId 必须是有效的 UUID').nullable().optional(),
    images: z.array(recipeImageBindingSchema).max(RECIPE_IMAGE_ROLES.length),
    ...recipeMediaState,
  })
  .strict()
  .superRefine(({ images, plating }, ctx) => validatePlatingImageBindings(images, plating, ctx))

const deleteMutationSchema = mutationBase.extend({
  operation: z.literal('delete'),
  payload: z.null('delete 的 payload 必须省略或为 null').optional(),
})

const recipeMutation = z.discriminatedUnion(
  'operation',
  [recipeUpsertMutationSchema, deleteMutationSchema.extend({ entityType: z.literal('recipe') })],
  'operation 仅支持 upsert、delete',
)
const mealMutation = z.discriminatedUnion(
  'operation',
  [
    mutationBase
      .extend({ entityType: z.literal('meal'), operation: z.literal('upsert'), payload: mealSyncPayloadSchema })
      .strict(),
    deleteMutationSchema.extend({ entityType: z.literal('meal') }).strict(),
  ],
  'operation 仅支持 upsert、delete',
)

export const syncMutationSchema = z.discriminatedUnion(
  'entityType',
  [recipeMutation, mealMutation],
  'entityType 仅支持 recipe、meal',
)

export const syncPushRequestSchema = z.object(
  {
    mutations: z
      .array(syncMutationSchema, 'mutations 必须是数组')
      .min(1, 'mutations 至少需要 1 条变更')
      .max(SYNC_PUSH_MAX_BATCH_SIZE, `mutations 不能超过 ${SYNC_PUSH_MAX_BATCH_SIZE} 条变更`),
  },
  '请求体必须是 JSON 对象',
)

const invalidCursor = 'cursor 必须是非负安全整数'
const invalidLimit = `limit 必须是 1 到 ${SYNC_PULL_MAX_LIMIT} 之间的整数`
const decimalQueryNumber = z.string().regex(/^\d+$/).transform(Number)

export const syncPullQuerySchema = z.object({
  cursor: z
    .union([decimalQueryNumber, z.number()], invalidCursor)
    .pipe(z.number(invalidCursor).int(invalidCursor).nonnegative(invalidCursor))
    .default(0),
  limit: z
    .union([decimalQueryNumber, z.number()], invalidLimit)
    .pipe(z.number(invalidLimit).int(invalidLimit).min(1, invalidLimit).max(SYNC_PULL_MAX_LIMIT, invalidLimit))
    .default(SYNC_PULL_DEFAULT_LIMIT),
})

const version = { revision: z.int().positive(), syncSeq: z.int().positive() }
const dateTime = z.iso.datetime({ offset: true })

export const syncRecipeServerRecordSchema = z
  .strictObject({
    ...version,
    updatedAt: dateTime,
    deletedAt: dateTime.nullable(),
    plateSeedId: z.uuid().nullable(),
    images: z.array(recipeSyncedImageSchema),
    ...recipeMediaState,
    data: recipeContentSchema.nullable(),
  })
  .refine(({ deletedAt, plateSeedId, images, plating, pendingStickerBounds, data }) =>
    deletedAt === null
      ? data !== null
      : plateSeedId === null &&
        images.length === 0 &&
        plating === null &&
        pendingStickerBounds === null &&
        data === null,
  )

export const syncMealServerRecordSchema = z
  .strictObject({
    ...version,
    updatedAt: dateTime,
    deletedAt: dateTime.nullable(),
    data: mealSyncServerDataSchema.nullable(),
  })
  .refine(({ deletedAt, data }) => (deletedAt === null ? data !== null : data === null))

export const syncPushResultItemSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...mutationIdentity, status: z.literal('applied'), ...version }),
  z.discriminatedUnion('entityType', [
    z.strictObject({
      ...mutationIdentity,
      entityType: z.literal('recipe'),
      status: z.literal('conflict'),
      serverRecord: syncRecipeServerRecordSchema,
    }),
    z.strictObject({
      ...mutationIdentity,
      entityType: z.literal('meal'),
      status: z.literal('conflict'),
      serverRecord: syncMealServerRecordSchema,
    }),
  ]),
  z.strictObject({ ...mutationIdentity, status: z.literal('rejected'), reason: z.enum(SYNC_REJECTION_REASONS) }),
])

export const syncPushResponseSchema = z.strictObject({ results: z.array(syncPushResultItemSchema) })

export const syncPullChangeSchema = z.discriminatedUnion('entityType', [
  syncRecipeServerRecordSchema.safeExtend({ entityType: z.literal('recipe'), entityId: mutationIdentity.entityId }),
  syncMealServerRecordSchema.safeExtend({ entityType: z.literal('meal'), entityId: mutationIdentity.entityId }),
])

export const syncPullResponseSchema = z.strictObject({
  changes: z.array(syncPullChangeSchema),
  nextCursor: z.int().nonnegative(),
  hasMore: z.boolean(),
})

const snapshotSyncSeq = z.int().nonnegative()
const pageLimit = decimalQueryNumber.pipe(z.int().min(1).max(SYNC_PULL_MAX_LIMIT)).default(50)
const cursorDateTime = dateTime.refine(
  (value) => !value.startsWith('0000') && !/[+-](?:1[6-9]|2\d):\d{2}$/.test(value),
  '游标时间超出数据库支持范围',
)
const recipeCursor = { beforeUpdatedAt: cursorDateTime, beforeId: mutationIdentity.entityId }
const mealCursor = {
  beforeLocalDate: mealLocalDateSchema,
  beforeMealDate: cursorDateTime,
  beforeId: mutationIdentity.entityId,
}
const maxMealRangeDays = 62
const millisecondsPerDay = 86_400_000

export const syncBootstrapQuerySchema = z.object({
  localDate: mealLocalDateSchema,
  mealDays: decimalQueryNumber.pipe(z.int().min(1).max(31)).default(7),
  recipeLimit: decimalQueryNumber.pipe(z.int().min(1).max(100)).default(30),
})

export const syncMealBackfillQuerySchema = z
  .object({
    snapshotSyncSeq: decimalQueryNumber.pipe(snapshotSyncSeq),
    beforeLocalDate: mealCursor.beforeLocalDate.optional(),
    beforeMealDate: mealCursor.beforeMealDate.optional(),
    beforeId: mealCursor.beforeId.optional(),
    fromDate: mealLocalDateSchema.optional(),
    toDate: mealLocalDateSchema.optional(),
    limit: pageLimit,
  })
  .superRefine(({ beforeLocalDate, beforeMealDate, beforeId, fromDate, toDate }, ctx) => {
    if (fromDate !== undefined || toDate !== undefined) {
      if (!fromDate || !toDate || beforeLocalDate || beforeMealDate || beforeId) {
        ctx.addIssue({ code: 'custom', message: '日期区间需要同时提供 fromDate 和 toDate，且不能与游标混用' })
        return
      }
      const days = (Date.parse(toDate) - Date.parse(fromDate)) / millisecondsPerDay
      if (days < 0 || days > maxMealRangeDays) {
        ctx.addIssue({ code: 'custom', message: '日期区间必须按升序且跨度不超过 62 天' })
      }
      return
    }
    if (!beforeLocalDate || (beforeMealDate === undefined) !== (beforeId === undefined)) {
      ctx.addIssue({ code: 'custom', message: '顺序回填需要 beforeLocalDate，且 beforeMealDate 和 beforeId 必须成对' })
    }
  })

export const syncRecipeBackfillQuerySchema = z
  .object({
    snapshotSyncSeq: decimalQueryNumber.pipe(snapshotSyncSeq),
    beforeUpdatedAt: recipeCursor.beforeUpdatedAt.optional(),
    beforeId: recipeCursor.beforeId.optional(),
    limit: pageLimit,
  })
  .superRefine(({ beforeUpdatedAt, beforeId }, ctx) => {
    if ((beforeUpdatedAt === undefined) !== (beforeId === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'beforeUpdatedAt 和 beforeId 必须成对' })
    }
  })

const mealBackfillPage = z.strictObject({
  hasMore: z.boolean(),
  nextCursor: z
    .union([z.strictObject(mealCursor), z.strictObject({ beforeLocalDate: mealCursor.beforeLocalDate })])
    .nullable(),
})
const recipeBackfillPage = z.strictObject({
  hasMore: z.boolean(),
  nextCursor: z.strictObject(recipeCursor).nullable(),
})
const mealRecords = z.array(syncMealServerRecordSchema.safeExtend({ entityId: mutationIdentity.entityId }))
const recipeRecords = z.array(syncRecipeServerRecordSchema.safeExtend({ entityId: mutationIdentity.entityId }))

export const syncBootstrapResponseSchema = z.strictObject({
  snapshotSyncSeq,
  mealDates: z.array(mealLocalDateSchema),
  meals: mealRecords,
  mealsBackfill: mealBackfillPage,
  recipes: recipeRecords,
  recipesBackfill: recipeBackfillPage,
})
export const syncMealBackfillResponseSchema = mealBackfillPage.extend({ meals: mealRecords })
export const syncRecipeBackfillResponseSchema = recipeBackfillPage.extend({ recipes: recipeRecords })
