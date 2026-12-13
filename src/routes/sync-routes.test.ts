/**
 * [INPUT]: 使用 Hono 应用、bita_test、会话令牌和权威营养写入仓储。
 * [OUTPUT]: 验证跨实体同步、营养权限和图片生命周期。
 * [POS]: 对照响应契约与数据库状态验证同步 HTTP 接口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, before, type TestContext, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { ZodType, z } from 'zod'
import { createApp } from '../app.js'
import { getStorageConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import {
  aiJobs,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
  recipes,
  refreshSessions,
  syncMutations,
  users,
} from '../db/schema.js'
import { errors } from '../lib/errors.js'
import { createAccessTokens } from '../lib/jwt.js'
import { createS3ObjectStorage, type ObjectStorage, type PresignedUpload } from '../lib/object-storage.js'
import { createMealRepository } from '../repositories/meal-repository.js'
import { lockUserForSync } from '../repositories/sync-repository.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import type { MealSyncPayload } from '../schemas/meal.js'
import { type syncMutationSchema, syncPullResponseSchema, syncPushResponseSchema } from '../schemas/sync.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'

const pushPath = '/api/v1/sync/push'
const pullPath = '/api/v1/sync/pull'
const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
}
const accessTokens = createAccessTokens(settings.jwtSecret, settings.accessTokenTtl)
const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
const { content: payload } = await generate({ jobId: randomUUID(), userId: randomUUID(), sourceText: '番茄鸡蛋羹' })

type Mutation = z.infer<typeof syncMutationSchema>
type Upsert = Extract<Mutation, { operation: 'upsert'; entityType: 'recipe' }>
type Account = { id: string; sessionId: string; token: string }

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let app: ReturnType<typeof createApp>

before(async () => {
  let url: URL
  try {
    url = new URL(process.env.TEST_DATABASE_URL ?? '')
  } catch {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('集成测试只连接 bita_test')
  }
  database = createDatabase(url.href)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
  app = createApp({
    db,
    settings,
    async enqueueRecipeJob() {
      throw new Error('同步测试直接调用 Worker 仓储')
    },
  })
})

after(async () => {
  await database?.pool.end()
})

async function createAccount(t: TestContext): Promise<Account> {
  const [{ id }] = await db.insert(users).values({ displayName: '同步接口测试账号' }).returning({ id: users.id })
  t.after(async () => {
    await db.transaction(async (tx) => {
      await tx.delete(syncMutations).where(eq(syncMutations.userId, id))
      await tx.delete(mediaReferences).where(eq(mediaReferences.userId, id))
      await tx.delete(mediaAssets).where(eq(mediaAssets.userId, id))
      await tx.delete(mealEdits).where(eq(mealEdits.userId, id))
      await tx.delete(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.userId, id))
      await tx.delete(meals).where(eq(meals.userId, id))
      await tx.delete(recipes).where(eq(recipes.userId, id))
      await tx.delete(aiJobs).where(eq(aiJobs.userId, id))
      await tx.delete(refreshSessions).where(eq(refreshSessions.userId, id))
      await tx.delete(users).where(eq(users.id, id))
    })
  })
  const [{ sessionId }] = await db
    .insert(refreshSessions)
    .values({
      userId: id,
      installationId: randomUUID(),
      refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
    })
    .returning({ sessionId: refreshSessions.id })
  return { id, sessionId, token: await accessTokens.sign(id, sessionId) }
}

function upsert(overrides: Partial<Upsert> = {}): Upsert {
  return {
    clientMutationId: randomUUID(),
    entityType: 'recipe',
    entityId: randomUUID(),
    operation: 'upsert',
    baseRevision: 0,
    payload,
    ...overrides,
  }
}

function remove(entityId: string, baseRevision: number): Mutation {
  return { clientMutationId: randomUUID(), entityType: 'recipe', entityId, operation: 'delete', baseRevision }
}

function post(account: Account, body: string) {
  return app.request(pushPath, {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
    body,
  })
}

function get(account: Account, query = '') {
  return app.request(`${pullPath}${query}`, { headers: { Authorization: `Bearer ${account.token}` } })
}

async function readResponse<T>(response: Response, schema: ZodType<T>): Promise<T> {
  assert.equal(response.status, 200)
  const body: unknown = await response.json()
  const parsed = schema.parse(body)
  assert.deepEqual(body, parsed)
  return parsed
}

async function push(account: Account, ...mutations: Mutation[]) {
  const { results } = await readResponse(await post(account, JSON.stringify({ mutations })), syncPushResponseSchema)
  return results
}

async function pull(account: Account, query?: string) {
  return readResponse(await get(account, query), syncPullResponseSchema)
}

function recipeChange(row: Awaited<ReturnType<typeof pull>>['changes'][number]) {
  assert.equal(row.entityType, 'recipe')
  return row
}

async function expectError(response: Response, code: keyof typeof errors, message: string = errors[code].message) {
  assert.equal(response.status, errors[code].status)
  assert.deepEqual(await response.json(), { code, message })
}

function identity({ clientMutationId, entityType, entityId }: Mutation) {
  return { clientMutationId, entityType, entityId }
}

function applied(mutation: Mutation, revision: number, syncSeq: number) {
  return { ...identity(mutation), status: 'applied', revision, syncSeq }
}

async function syncState(userId: string) {
  const [[user], recipeRows, mutations] = await Promise.all([
    db.select().from(users).where(eq(users.id, userId)),
    db.select().from(recipes).where(eq(recipes.userId, userId)).orderBy(recipes.id),
    db.select().from(syncMutations).where(eq(syncMutations.userId, userId)).orderBy(syncMutations.clientMutationId),
  ])
  return { user, recipeRows, mutations }
}

test('推送新建和编辑食谱，拉取正文与当前空盘样式', async (t) => {
  const account = await createAccount(t)
  const create = upsert()
  assert.deepEqual(await push(account, create), [applied(create, 1, 1)])
  assert.equal(recipeChange((await pull(account)).changes[0]).plateSeedId, null)

  const editedPayload = { ...payload, name: '更新菜名' }
  const plateSeedId = randomUUID()
  const edit = upsert({ entityId: create.entityId, baseRevision: 1, plateSeedId, payload: editedPayload })
  assert.deepEqual(await push(account, edit), [applied(edit, 2, 2)])
  const page = await pull(account, '?cursor=0')
  const {
    recipeRows: [stored],
  } = await syncState(account.id)
  assert.equal(stored.title, editedPayload.name)
  assert.deepEqual(page, {
    changes: [
      {
        entityType: 'recipe',
        entityId: create.entityId,
        revision: 2,
        syncSeq: 2,
        updatedAt: stored.updatedAt.toISOString(),
        deletedAt: null,
        plateSeedId,
        data: editedPayload,
      },
    ],
    nextCursor: 2,
    hasMore: false,
  })

  await push(account, upsert({ entityId: create.entityId, baseRevision: 2, payload: editedPayload }))
  assert.equal(recipeChange((await pull(account, '?cursor=2')).changes[0]).plateSeedId, plateSeedId)
  await push(account, upsert({ entityId: create.entityId, baseRevision: 3, plateSeedId: null }))
  assert.equal(recipeChange((await pull(account, '?cursor=3')).changes[0]).plateSeedId, null)
})

test('结构校验覆盖整批，合法批次按顺序独立提交并返回结果', async (t) => {
  const account = await createAccount(t)
  const first = upsert()
  const empty = await syncState(account.id)
  const log = t.mock.method(console, 'log', () => {})
  await expectError(await post(account, '{'), 'VALIDATION_ERROR', '请求体必须是 JSON 对象')
  await expectError(
    await post(account, JSON.stringify({ mutations: [first, { ...first, entityId: 'invalid' }] })),
    'VALIDATION_ERROR',
    'entityId 必须是有效的 UUID',
  )
  await expectError(await get(account, '?cursor=private-value'), 'VALIDATION_ERROR', 'cursor 必须是非负安全整数')
  assert.equal(log.mock.callCount(), 3)
  for (const [index, method, path] of [
    [0, 'POST', pushPath],
    [1, 'POST', pushPath],
    [2, 'GET', pullPath],
  ] as const) {
    assert.match(String(log.mock.calls[index].arguments[0]), new RegExp(`^${method} ${path} 400 \\d+ms$`))
  }
  assert.deepEqual(await syncState(account.id), empty)

  assert.deepEqual(await push(account, first), [applied(first, 1, 1)])
  const editedPayload = { ...payload, name: '批量编辑菜名' }
  const edit = upsert({ entityId: first.entityId, baseRevision: 1, payload: editedPayload })
  const stale = upsert({ entityId: first.entityId, baseRevision: 1 })
  const missing = upsert({ baseRevision: 1 })
  const results = await push(account, edit, stale, missing)
  const { user, recipeRows, mutations } = await syncState(account.id)
  assert.deepEqual(results, [
    applied(edit, 2, 2),
    {
      ...identity(stale),
      status: 'conflict',
      serverRecord: {
        revision: 2,
        syncSeq: 2,
        updatedAt: recipeRows[0].updatedAt.toISOString(),
        deletedAt: null,
        plateSeedId: null,
        data: editedPayload,
      },
    },
    { ...identity(missing), status: 'rejected', reason: 'not_found' },
  ])
  assert.equal(recipeRows.length, 1)
  assert.equal(recipeRows[0].revision, 2)
  assert.deepEqual(recipeRows[0].contentJson, editedPayload)
  assert.equal(mutations.length, 2)
  assert.equal(user.lastSyncSeq, 2)
})

test('跨请求和同批重复推送返回首次写入的版本和游标', async (t) => {
  const account = await createAccount(t)
  const first = upsert()
  const edit = upsert({ entityId: first.entityId, baseRevision: 1 })
  const result = applied(first, 1, 1)
  assert.deepEqual(await push(account, first, edit, first), [result, applied(edit, 2, 2), result])
  const saved = await syncState(account.id)
  assert.deepEqual(await push(account, { ...first, entityId: randomUUID() }), [result])
  assert.deepEqual(await syncState(account.id), saved)
  assert.equal(saved.user.lastSyncSeq, 2)
  assert.equal(saved.mutations.length, 2)
  assert.equal(saved.recipeRows.length, 1)
  assert.equal(saved.recipeRows[0].revision, 2)
  assert.equal(saved.recipeRows[0].syncSeq, 2)
})

test('软删除返回脱敏墓碑，重复删除复用版本，旧版本不能删除新编辑', async (t) => {
  const account = await createAccount(t)
  const plateSeedId = randomUUID()
  const first = upsert({ plateSeedId })
  const { entityId } = first
  const editedPayload = { ...payload, name: '另一端编辑的菜名' }
  await push(account, first, upsert({ entityId, baseRevision: 1, payload: editedPayload }))
  const {
    changes: [latest],
  } = await pull(account)
  const expectedActive = {
    revision: 2,
    syncSeq: 2,
    updatedAt: latest.updatedAt,
    deletedAt: null,
    plateSeedId,
    data: editedPayload,
  }
  assert.deepEqual(latest, { entityType: 'recipe', entityId, ...expectedActive })
  const stale = remove(entityId, 1)
  const activeState = await syncState(account.id)
  assert.deepEqual(await push(account, stale), [
    { ...identity(stale), status: 'conflict', serverRecord: expectedActive },
  ])
  assert.deepEqual(await syncState(account.id), activeState)

  const deletion = remove(entityId, 2)
  assert.deepEqual(await push(account, deletion), [applied(deletion, 3, 3)])
  const deletedState = await syncState(account.id)
  const [deletedRecipe] = deletedState.recipeRows
  assert.ok(deletedRecipe.deletedAt)
  assert.deepEqual(deletedRecipe.contentJson, editedPayload)
  assert.equal(deletedRecipe.plateSeedId, plateSeedId)
  const tombstone = {
    revision: 3,
    syncSeq: 3,
    updatedAt: deletedRecipe.updatedAt.toISOString(),
    deletedAt: deletedRecipe.deletedAt.toISOString(),
    plateSeedId: null,
    data: null,
  }
  assert.deepEqual(await pull(account, '?cursor=2'), {
    changes: [{ entityType: 'recipe', entityId, ...tombstone }],
    nextCursor: 3,
    hasMore: false,
  })
  const revive = upsert({ entityId, baseRevision: 3 })
  assert.deepEqual(await push(account, revive), [{ ...identity(revive), status: 'conflict', serverRecord: tombstone }])
  assert.deepEqual(await syncState(account.id), deletedState)

  const repeat = remove(entityId, 2)
  assert.deepEqual(await push(account, repeat, repeat), [applied(repeat, 3, 3), applied(repeat, 3, 3)])
  const { user, recipeRows, mutations } = await syncState(account.id)
  assert.deepEqual(user, deletedState.user)
  assert.deepEqual(recipeRows, deletedState.recipeRows)
  assert.equal(mutations.length, deletedState.mutations.length + 1)
  const recorded = mutations.find(({ clientMutationId }) => clientMutationId === repeat.clientMutationId)
  assert.equal(recorded?.resultingRevision, 3)
  assert.equal(recorded?.resultingSyncSeq, 3)
  assert.deepEqual(await pull(account, '?cursor=3'), { changes: [], nextCursor: 3, hasMore: false })
})

test('Worker 食谱可增量拉取，新设备可按游标读完所有分页', async (t) => {
  const account = await createAccount(t)
  const first = upsert()
  await push(account, first)
  const { nextCursor: beforeWorker } = await pull(account, '?cursor=0')
  const sourceText = '仅保存于来源任务的原文'
  const [{ id: jobId }] = await db
    .insert(aiJobs)
    .values({
      userId: account.id,
      jobType: 'recipe_generate',
      clientRequestId: randomUUID(),
      inputPayload: { sourceText },
      status: 'processing',
    })
    .returning({ id: aiJobs.id })
  const entityId = await createWorkerJobRepository(db).completeJob({
    jobId,
    userId: account.id,
    sourceText,
    content: payload,
  })
  const { changes: incremental } = await pull(account, `?cursor=${beforeWorker}`)
  assert.equal(incremental.length, 1)
  assert.equal(incremental[0].entityId, entityId)
  assert.equal(recipeChange(incremental[0]).plateSeedId, null)
  assert.deepEqual(incremental[0].data, payload)

  const last = upsert()
  await push(account, last)
  const changes: Array<{ entityId: string; syncSeq: number }> = []
  let cursor = 0
  for (const [expectedCursor, hasMore] of [
    [2, true],
    [3, false],
  ] as const) {
    const page = await pull(account, `?cursor=${cursor}&limit=2`)
    assert.equal(page.hasMore, hasMore)
    assert.equal(page.nextCursor, expectedCursor)
    changes.push(...page.changes.map(({ entityId, syncSeq }) => ({ entityId, syncSeq })))
    cursor = page.nextCursor
  }
  assert.deepEqual(changes, [
    { entityId: first.entityId, syncSeq: 1 },
    { entityId, syncSeq: 2 },
    { entityId: last.entityId, syncSeq: 3 },
  ])
  assert.deepEqual(await pull(account, `?cursor=${cursor}&limit=2`), {
    changes: [],
    nextCursor: cursor,
    hasMore: false,
  })
})

test('同步按会话账号隔离，缺少令牌或会话撤销时拒绝请求', async (t) => {
  const accountA = await createAccount(t)
  const accountB = await createAccount(t)
  const first = upsert()
  await push(accountA, first)
  const stateA = await syncState(accountA.id)
  const stateB = await syncState(accountB.id)
  assert.deepEqual(await pull(accountB, `?cursor=0&userId=${accountA.id}`), {
    changes: [],
    nextCursor: 0,
    hasMore: false,
  })
  const edit = upsert({ entityId: first.entityId, baseRevision: 1 })
  const deletion = remove(first.entityId, 1)
  const foreign = await post(
    accountB,
    JSON.stringify({ userId: accountA.id, mutations: [{ ...edit, userId: accountA.id }, deletion] }),
  )
  assert.deepEqual(await readResponse(foreign, syncPushResponseSchema), {
    results: [edit, deletion].map((mutation) => ({
      ...identity(mutation),
      status: 'rejected',
      reason: 'entity_ownership_conflict',
    })),
  })
  assert.deepEqual(await syncState(accountA.id), stateA)
  assert.deepEqual(await syncState(accountB.id), stateB)

  await expectError(await app.request(pushPath, { method: 'POST' }), 'TOKEN_MISSING')
  await expectError(await app.request(pullPath), 'TOKEN_MISSING')
  await db
    .update(refreshSessions)
    .set({ revokedAt: new Date(), revokedReason: 'takeover' })
    .where(eq(refreshSessions.id, accountA.sessionId))
  await expectError(await post(accountA, JSON.stringify({ mutations: [edit, upsert(), deletion] })), 'SESSION_REVOKED')
  await expectError(await get(accountA), 'SESSION_REVOKED')
  assert.deepEqual(await syncState(accountA.id), stateA)
})

function meal(payload: MealSyncPayload, entityId: string = randomUUID(), baseRevision = 0): Mutation {
  return { entityType: 'meal', entityId, operation: 'upsert', baseRevision, clientMutationId: randomUUID(), payload }
}

function mealDelete(entityId: string, baseRevision: number): Mutation {
  return { entityType: 'meal', entityId, operation: 'delete', baseRevision, clientMutationId: randomUUID() }
}

test('推送拒绝食记的服务端权威字段，整批零写入', async (t) => {
  const account = await createAccount(t)
  const body: MealSyncPayload = { mealDate: '2026-12-09T01:00:00Z', sourceKind: 'image', images: [] }
  const first = meal(body)
  const forbidden = {
    nutritionAnalyses: [],
    currentSnapshotId: randomUUID(),
    edits: [],
    edible: true,
    initialSummary: '客户端总结',
    imageRecognitionStatus: 'succeeded',
    energyKcal: 42,
  }
  for (const [field, value] of Object.entries(forbidden)) {
    const response = await post(
      account,
      JSON.stringify({
        mutations: [upsert(), { ...first, payload: { ...body, [field]: value } }],
      }),
    )
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, 'VALIDATION_ERROR')
  }
  assert.deepEqual(await pull(account), { changes: [], nextCursor: 0, hasMore: false })
  const { user, mutations } = await syncState(account.id)
  assert.equal(user.lastSyncSeq, 0)
  assert.deepEqual(mutations, [])
})

function useSyncStorage(t: TestContext) {
  const original = app
  const storage = createS3ObjectStorage(getStorageConfig())
  const injected: ObjectStorage = { ...storage }
  app = createApp({
    db,
    settings,
    objectStorage: injected,
    async enqueueRecipeJob() {
      throw new Error('食记无需入队')
    },
  })
  t.after(() => {
    app = original
  })
  return { storage, injected }
}

async function uploadImage(t: TestContext, account: Account, storage: ObjectStorage, contents: string = randomUUID()) {
  const headers = { Authorization: 'Bearer ' + account.token, 'Content-Type': 'application/json' }
  const metadata = {
    sha256: createHash('sha256').update(contents).digest('hex'),
    byteSize: Buffer.byteLength(contents),
    width: 45,
    height: 36,
    mimeType: 'image/png',
  }
  const prepared = await app.request('/api/v1/media/uploads', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...metadata, purpose: 'display' }),
  })
  assert.ok(prepared.status === 201 || prepared.status === 200)
  const { asset, upload } = (await prepared.json()) as { asset: { id: string }; upload: PresignedUpload | null }
  const [row] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, asset.id))
  if (upload) {
    t.after(async () => {
      await storage.deleteObject(row.objectKey)
    })
    const put = await fetch(upload.url, { method: upload.method, headers: upload.headers, body: contents })
    assert.equal(put.status, 200)
    await put.body?.cancel()
    const complete = await app.request('/api/v1/media/' + asset.id + '/complete', { method: 'POST', headers })
    assert.equal(complete.status, 200)
  }
  return { assetId: asset.id, objectKey: row.objectKey, metadata }
}

async function mediaState(assetId: string) {
  const [row] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, assetId))
  return row
}

test('食记换图和改摆盘保留营养历史，冲突与墓碑保护跨账号数据', async (t) => {
  const a = await createAccount(t)
  const b = await createAccount(t)
  const { storage, injected } = useSyncStorage(t)
  const deletion = t.mock.method(injected, 'deleteObject')
  const sharedBytes = randomUUID()
  const shared = await uploadImage(t, a, storage, sharedBytes)
  const reused = await uploadImage(t, a, storage, sharedBytes)
  const foreign = await uploadImage(t, b, storage, sharedBytes)
  assert.equal(reused.assetId, shared.assetId)
  assert.notEqual(foreign.assetId, shared.assetId)
  const display = await uploadImage(t, a, storage)
  const edible = await uploadImage(t, a, storage)
  const replacement = await uploadImage(t, a, storage)
  const body: MealSyncPayload = {
    mealDate: '2026-12-09T01:00:00.000Z',
    mealLocalDate: '2026-12-08',
    mealTimezone: 'America/Los_Angeles',
    photoTakenAt: '2026-12-09T00:55:00.000Z',
    sourceKind: 'image',
    recognitionInputRole: 'foreground',
    images: [
      { role: 'foreground', assetId: shared.assetId },
      { role: 'edible', assetId: edible.assetId },
      { role: 'display', assetId: display.assetId },
    ],
    plating: {
      disabled: false,
      vesselId: 'round',
      foregroundRole: 'foreground',
      foregroundAssetId: shared.assetId,
      recognition: {
        name: '番茄',
        edible: true,
        language: 'zh',
        isPlatable: true,
        negativePoints: [],
        subjectPoints: [{ x: 0.5, y: 0.5 }],
        foregroundCoordinates: { imageWidth: 45, imageHeight: 36, subjectPoints: [{ x: 22, y: 18 }] },
      },
      placement: { foodScale: 1, offsetX: 0, offsetY: 0, plateAngle: 5 },
    },
    pendingStickerBounds: { x: 0.2, y: 0.2, width: 0.4, height: 0.3 },
  }
  const first = meal(body)
  const second = meal({ ...body, images: [body.images[0]] })
  assert.deepEqual(await push(a, first, second), [applied(first, 1, 1), applied(second, 1, 2)])
  const invalid = meal({ ...body, images: [] })
  const invalidBatch = await post(a, JSON.stringify({ mutations: [upsert(), invalid] }))
  await expectError(invalidBatch, 'VALIDATION_ERROR', '前景资产必须绑定到食记图片')

  const nutrition = { energyKcal: 42, proteinG: 2, fatG: 1, carbsG: 5, fiberG: 2 }
  const snapshot = {
    name: '番茄晚餐',
    summary: '一份番茄',
    foods: [
      {
        id: randomUUID(),
        name: '番茄',
        category: null,
        emoji: null,
        quantityText: null,
        estimatedGrams: 150,
        estimatedEatenGrams: 150,
        eaten: true,
        isDeleted: false,
        nutrition,
        assumption: null,
        ingredients: [],
      },
    ],
  }
  const { snapshot: analysis } = await db.transaction(async (tx) => {
    await lockUserForSync(tx, a.id)
    return createMealRepository(db).saveInitialNutritionSnapshotInTransaction(tx, {
      userId: a.id,
      mealId: first.entityId,
      snapshot,
    })
  })
  const response = { changes: [], unresolved: [], summary: '保留原份量' }
  const [editHistory] = await db
    .insert(mealEdits)
    .values({
      userId: a.id,
      mealId: first.entityId,
      baseSnapshotId: analysis.id,
      instructionText: '保留原份量',
      status: 'unchanged',
      responseJson: response,
    })
    .returning()

  const editBody: MealSyncPayload = {
    ...body,
    images: body.images.map((image) =>
      image.role === 'foreground' ? image : { ...image, assetId: replacement.assetId },
    ),
    plating: { ...body.plating!, placement: { foodScale: 1.2, offsetX: 0.1, offsetY: -0.3, plateAngle: 8 } },
  }
  const edit = meal(editBody, first.entityId, 2)
  assert.deepEqual(await push(a, edit), [applied(edit, 3, 4)])
  for (const old of [display, edible]) {
    assert.equal((await mediaState(old.assetId)).status, 'deleted')
    assert.ok((await mediaState(old.assetId)).storageDeletedAt)
    assert.equal(await storage.headObject(old.objectKey), null)
  }
  const {
    changes: [latest],
  } = await pull(a, '?cursor=3')
  assert.equal(latest.entityType, 'meal')
  const { entityType, entityId, ...record } = latest
  assert.deepEqual(record.data, {
    ...editBody,
    title: snapshot.name,
    edible: true,
    initialSummary: snapshot.summary,
    imageRecognitionStatus: 'succeeded',
    currentSnapshotId: analysis.id,
    nutritionAnalyses: [
      {
        id: analysis.id,
        version: 1,
        previousSnapshotId: null,
        formatVersion: 1,
        snapshot,
        totals: nutrition,
        provider: null,
        modelName: null,
        promptVersion: null,
        createdAt: analysis.createdAt.toISOString(),
      },
    ],
    edits: [
      {
        id: editHistory.id,
        instructionText: editHistory.instructionText,
        status: 'unchanged',
        baseSnapshotId: analysis.id,
        resultSnapshotId: null,
        response,
        createdAt: editHistory.createdAt.toISOString(),
        updatedAt: editHistory.updatedAt.toISOString(),
      },
    ],
    images: [
      { role: 'display', assetId: replacement.assetId, ...replacement.metadata },
      { role: 'edible', assetId: replacement.assetId, ...replacement.metadata },
      { role: 'foreground', assetId: shared.assetId, ...shared.metadata },
    ],
  })
  assert.deepEqual(
    await db.select().from(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.mealId, first.entityId)),
    [analysis],
  )
  assert.deepEqual(await db.select().from(mealEdits).where(eq(mealEdits.mealId, first.entityId)), [editHistory])
  const stale = meal(body, entityId, 2)
  assert.deepEqual(await push(a, stale), [{ ...identity(stale), status: 'conflict', serverRecord: record }])
  assert.deepEqual(await push(b, stale), [
    { ...identity(stale), status: 'rejected', reason: 'entity_ownership_conflict' },
  ])
  assert.deepEqual(await pull(b), { changes: [], nextCursor: 0, hasMore: false })

  const removeFirst = mealDelete(entityId, 3)
  const repeat = mealDelete(entityId, 0)
  assert.deepEqual(await push(a, removeFirst, removeFirst, repeat), [
    applied(removeFirst, 4, 5),
    applied(removeFirst, 4, 5),
    applied(repeat, 4, 5),
  ])
  assert.equal(deletion.mock.callCount(), 3)
  assert.equal(await storage.headObject(replacement.objectKey), null)
  assert.ok((await mediaState(replacement.assetId)).storageDeletedAt)
  assert.ok(await storage.headObject(shared.objectKey))
  assert.ok(await storage.headObject(foreign.objectKey))
  const refs = await db.select().from(mediaReferences).where(eq(mediaReferences.userId, a.id))
  assert.deepEqual(
    refs.map((ref) => [ref.entityId, ref.mediaAssetId]),
    [[second.entityId, shared.assetId]],
  )
  const {
    changes: [tombstone],
  } = await pull(a, '?cursor=4')
  const { entityType: tombType, entityId: tombId, ...deleted } = tombstone
  assert.deepEqual([tombType, tombId], [entityType, entityId])
  assert.equal(deleted.data, null)
  assert.ok(deleted.deletedAt)
  const revive = meal(body, entityId, 4)
  assert.deepEqual(await push(a, revive), [{ ...identity(revive), status: 'conflict', serverRecord: deleted }])

  await db
    .update(refreshSessions)
    .set({ revokedAt: new Date(), revokedReason: 'takeover' })
    .where(eq(refreshSessions.id, a.sessionId))
  const revokedState = await syncState(a.id)
  await expectError(await post(a, JSON.stringify({ mutations: [mealDelete(second.entityId, 1)] })), 'SESSION_REVOKED')
  await expectError(await get(a), 'SESSION_REVOKED')
  assert.deepEqual(await syncState(a.id), revokedState)
  assert.deepEqual(await db.select().from(mediaReferences).where(eq(mediaReferences.userId, a.id)), refs)
  assert.equal(deletion.mock.callCount(), 3)
})

test('跨实体游标分页返回最新版本与墓碑，空页保留游标', async (t) => {
  const account = await createAccount(t)
  const body: MealSyncPayload = { mealDate: new Date().toISOString(), sourceKind: 'recipe', images: [] }
  const first = upsert(),
    second = meal(body),
    third = upsert(),
    fourth = meal(body)
  await push(
    account,
    first,
    second,
    third,
    fourth,
    upsert({ entityId: first.entityId, baseRevision: 1 }),
    meal({ ...body, title: '晚餐' }, second.entityId, 1),
    remove(third.entityId, 1),
    mealDelete(fourth.entityId, 1),
  )
  for (const limit of [1, 2, 4]) {
    let cursor = 0
    const seen = []
    for (let i = 0; i < 4; i += limit) {
      const page = await pull(account, '?cursor=' + cursor + '&limit=' + limit)
      assert.equal(page.hasMore, i + limit < 4)
      cursor = page.nextCursor
      seen.push(...page.changes)
    }
    assert.deepEqual(
      seen.map((row) => [row.entityType, row.entityId, row.syncSeq, row.data === null]),
      [
        ['recipe', first.entityId, 5, false],
        ['meal', second.entityId, 6, false],
        ['recipe', third.entityId, 7, true],
        ['meal', fourth.entityId, 8, true],
      ],
    )
    assert.deepEqual(await pull(account, '?cursor=' + cursor), { changes: [], hasMore: false, nextCursor: 8 })
  }
})

test('S3 删除失败保留待清理标记，批次继续应用后续变更', async (t) => {
  const account = await createAccount(t)
  const { storage, injected } = useSyncStorage(t)
  const image = await uploadImage(t, account, storage)
  const body: MealSyncPayload = {
    mealDate: new Date().toISOString(),
    sourceKind: 'image',
    images: [{ role: 'display', assetId: image.assetId }],
  }
  const first = meal(body)
  await push(account, first)
  t.mock.method(injected, 'deleteObject', async () => {
    throw new Error(image.objectKey)
  })
  const warning = t.mock.method(console, 'warn', () => {})
  const deletion = mealDelete(first.entityId, 1),
    next = upsert()
  assert.deepEqual(await push(account, deletion, next), [applied(deletion, 2, 2), applied(next, 1, 3)])
  const asset = await mediaState(image.assetId)
  assert.equal(asset.status, 'deleted')
  assert.equal(asset.storageDeletedAt, null)
  assert.ok(await storage.headObject(image.objectKey))
  assert.deepEqual(
    warning.mock.calls.map((call) => call.arguments),
    [['媒体对象存储清理延迟，待补偿重试']],
  )
})

test('未配置对象存储时仍可同步食记，解绑资产保留待清理状态', async (t) => {
  const account = await createAccount(t)
  const assetId = randomUUID()
  const body: MealSyncPayload = {
    mealDate: new Date().toISOString(),
    sourceKind: 'image',
    images: [{ role: 'display', assetId }],
  }
  const first = meal(body)
  assert.deepEqual(await push(account, first), [
    { ...identity(first), status: 'rejected', reason: 'invalid_media_reference' },
  ])
  await db.insert(mediaAssets).values({
    id: assetId,
    userId: account.id,
    objectKey: 'test/' + assetId,
    sha256: createHash('sha256').update(assetId).digest('hex'),
    status: 'ready',
    mimeType: 'image/png',
    purpose: 'display',
    width: 45,
    height: 36,
    byteSize: 20,
    verifiedAt: new Date(),
  })
  assert.deepEqual(await push(account, first), [applied(first, 1, 1)])
  const clear = meal({ ...body, images: [] }, first.entityId, 1)
  assert.deepEqual(await push(account, clear), [applied(clear, 2, 2)])
  const row = await mediaState(assetId)
  assert.equal(row.status, 'deleted')
  assert.equal(row.storageDeletedAt, null)
})
