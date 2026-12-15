/**
 * [INPUT]: 使用真实媒体上传、测试账号和同步 HTTP 接口。
 * [OUTPUT]: 验证食谱和食记可只保留可食图，旧资产在最后一条引用解绑后被清理。
 * [POS]: 对照增量、首屏与历史回填的摆盘和媒体响应。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { mediaReferences } from '../db/schema.js'
import type { MealSyncPayload } from '../schemas/meal.js'
import type { PlatingState } from '../schemas/plating.js'
import {
  syncBootstrapResponseSchema,
  syncMealBackfillResponseSchema,
  syncRecipeBackfillResponseSchema,
} from '../schemas/sync.js'
import {
  app,
  applied,
  createAccount,
  db,
  type Mutation,
  mediaState,
  pull,
  push,
  readResponse,
  uploadImage,
  upsert,
  useSyncStorage,
} from './sync-test-fixtures.js'

test('食谱和食记仅保留 edible 后，增量、首屏和历史回填保留摆盘并释放原图与前景', async (t) => {
  const account = await createAccount(t)
  const { storage } = useSyncStorage(t)
  const original = await uploadImage(t, account, storage)
  const foreground = await uploadImage(t, account, storage)
  const edible = await uploadImage(t, account, storage)

  const plating: PlatingState = {
    disabled: false,
    vesselId: 'ceramic',
    placement: { foodScale: 1.1, offsetX: 0.1, offsetY: 0.2, plateAngle: 15 },
    foregroundRole: 'foreground',
    foregroundAssetId: foreground.assetId,
    recognition: null,
  }
  const localDate = '2026-12-14'
  const body: MealSyncPayload = {
    mealDate: `${localDate}T12:00:00Z`,
    mealLocalDate: localDate,
    mealTimezone: 'Asia/Shanghai',
    sourceKind: 'image',
    images: [
      { role: 'original', assetId: original.assetId },
      { role: 'foreground', assetId: foreground.assetId },
    ],
    plating,
  }
  const recipe = upsert({ images: body.images, plating })
  const meal: Extract<Mutation, { entityType: 'meal'; operation: 'upsert' }> = {
    clientMutationId: randomUUID(),
    entityType: 'meal',
    entityId: randomUUID(),
    operation: 'upsert',
    baseRevision: 0,
    payload: body,
  }
  assert.deepEqual(await push(account, recipe, meal), [applied(recipe, 1, 1), applied(meal, 1, 2)])

  const images = [{ role: 'edible' as const, assetId: edible.assetId }]
  const plated = { ...plating, foregroundRole: null, foregroundAssetId: null }
  const platedRecipe = upsert({ entityId: recipe.entityId, baseRevision: 1, images, plating: plated })
  assert.deepEqual(await push(account, platedRecipe), [applied(platedRecipe, 2, 3)])
  for (const asset of [original, foreground]) assert.ok(await storage.headObject(asset.objectKey))

  const platedMeal = {
    ...meal,
    clientMutationId: randomUUID(),
    baseRevision: 1,
    payload: { ...body, images, plating: plated },
  }
  assert.deepEqual(await push(account, platedMeal), [applied(platedMeal, 2, 4)])

  const expectedImages = [{ ...images[0], ...edible.metadata }]
  const assertMedia = (record: { images: unknown; plating: unknown } | null | undefined) => {
    assert.deepEqual(record?.images, expectedImages)
    assert.deepEqual(record?.plating, plated)
  }
  const { changes } = await pull(account, '?cursor=2')
  assert.equal(changes.length, 2)
  for (const record of changes) assertMedia(record.entityType === 'recipe' ? record : record.data)

  const request = (path: string) =>
    app.request(`/api/v1/sync${path}`, {
      headers: { Authorization: `Bearer ${account.token}` },
    })
  const bootstrap = await readResponse(await request(`/bootstrap?localDate=${localDate}`), syncBootstrapResponseSchema)
  assertMedia(bootstrap.recipes.find(({ entityId }) => entityId === recipe.entityId))
  assertMedia(bootstrap.meals.find(({ entityId }) => entityId === meal.entityId)?.data)
  const snapshotQuery = `?snapshotSyncSeq=${bootstrap.snapshotSyncSeq}`
  const recipes = await readResponse(
    await request(`/backfill/recipes${snapshotQuery}`),
    syncRecipeBackfillResponseSchema,
  )
  assertMedia(recipes.recipes.find(({ entityId }) => entityId === recipe.entityId))
  const meals = await readResponse(
    await request(`/backfill/meals${snapshotQuery}&fromDate=${localDate}&toDate=${localDate}`),
    syncMealBackfillResponseSchema,
  )
  assertMedia(meals.meals.find(({ entityId }) => entityId === meal.entityId)?.data)

  const references = await db.select().from(mediaReferences).where(eq(mediaReferences.userId, account.id))
  assert.equal(references.length, 2)
  for (const { role, mediaAssetId } of references) assert.deepEqual([role, mediaAssetId], ['edible', edible.assetId])
  for (const asset of [original, foreground]) {
    const row = await mediaState(asset.assetId)
    assert.equal(row.status, 'deleted')
    assert.ok(row.storageDeletedAt)
    assert.equal(await storage.headObject(asset.objectKey), null)
  }
  assert.ok(await storage.headObject(edible.objectKey))
})
