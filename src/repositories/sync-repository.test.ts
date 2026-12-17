/**
 * [INPUT]: 使用 bita_test、Drizzle 查询日志和真实的同步及 Worker 仓储。
 * [OUTPUT]: 验证发号、冲突、食谱引用事务、分页和食记关联数据的批量加载。
 * [POS]: 每个用例创建独立账号，并在结束时删除该账号的测试数据。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, type TestContext, test } from 'node:test'
import { count, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import {
  aiJobs,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
  recipes,
  syncMutations,
  users,
} from '../db/schema.js'
import { JOB_TYPES } from '../schemas/jobs.js'
import type { MealSyncPayload } from '../schemas/meal.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
import { createMediaRepository } from './media-repository.js'
import { createSyncRepository } from './sync-repository.js'
import { createWorkerJobRepository } from './worker-job-repository.js'

type SyncRepository = ReturnType<typeof createSyncRepository>
type RecipeMutation = Parameters<SyncRepository['applyRecipeMutation']>[0]
type UpsertOptions = Partial<Omit<Extract<RecipeMutation, { operation: 'upsert' }>, 'userId' | 'operation'>>

const sourceText = '番茄鸡蛋羹'
const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
const [recipeGenerate] = JOB_TYPES

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let repository: SyncRepository
let worker: ReturnType<typeof createWorkerJobRepository>
let contentJson: Extract<RecipeMutation, { operation: 'upsert' }>['contentJson']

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
  repository = createSyncRepository(db)
  worker = createWorkerJobRepository(db)
  const { content } = await generate({ jobId: randomUUID(), userId: randomUUID(), sourceText })
  contentJson = content
})

after(async () => {
  await database?.pool.end()
})

async function createUser(t: TestContext) {
  const [{ id }] = await db.insert(users).values({ displayName: '食谱同步测试账号' }).returning({ id: users.id })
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
      await tx.delete(users).where(eq(users.id, id))
    })
  })
  return id
}

async function createJob(userId: string) {
  const [{ id }] = await db
    .insert(aiJobs)
    .values({
      userId,
      jobType: recipeGenerate,
      clientRequestId: randomUUID(),
      inputPayload: { sourceText },
      status: 'processing',
    })
    .returning({ id: aiJobs.id })
  return { jobId: id, userId, sourceText, content: contentJson }
}

async function currentSeq(userId: string) {
  const [{ lastSyncSeq }] = await db.select({ lastSyncSeq: users.lastSyncSeq }).from(users).where(eq(users.id, userId))
  return lastSyncSeq
}

async function mutationCount(userId: string) {
  const [{ total }] = await db.select({ total: count() }).from(syncMutations).where(eq(syncMutations.userId, userId))
  return total
}

function upsert(userId: string, options: UpsertOptions = {}): Extract<RecipeMutation, { operation: 'upsert' }> {
  return {
    userId,
    operation: 'upsert',
    clientMutationId: randomUUID(),
    entityId: randomUUID(),
    baseRevision: 0,
    contentJson,
    images: [],
    plating: null,
    pendingStickerBounds: null,
    ...options,
  }
}

function remove(userId: string, entityId: string, baseRevision: number): RecipeMutation {
  return { userId, entityId, baseRevision, clientMutationId: randomUUID(), operation: 'delete' }
}

async function apply(input: RecipeMutation) {
  const result = await repository.applyRecipeMutation(input)
  assert.equal(result.status, 'applied')
  assert.equal(result.replayed, false)
  return result
}

test('同账号的并发新建、更新、软删除和 Worker 写入连续发号', async (t) => {
  const userId = await createUser(t)
  const updated = await apply(upsert(userId))
  const deleted = await apply(upsert(userId))
  const job = await createJob(userId)
  const mutations = [
    ...Array.from({ length: 8 }, () => upsert(userId)),
    upsert(userId, { entityId: updated.entityId, baseRevision: 1, contentJson: { ...contentJson, name: '更新食谱' } }),
    remove(userId, deleted.entityId, 1),
  ]
  const [applied, workerRecipeId] = await Promise.all([Promise.all(mutations.map(apply)), worker.completeJob(job)])
  assert.ok(workerRecipeId)
  const [workerRecipe] = await db.select().from(recipes).where(eq(recipes.id, workerRecipeId))
  const expectedSeqs = Array.from({ length: 13 }, (_, index) => index + 1)
  const results = [updated, deleted, ...applied, workerRecipe].map(({ syncSeq }) => syncSeq)
  assert.deepEqual(
    results.sort((a, b) => a - b),
    expectedSeqs,
  )

  const records = await db
    .select({ syncSeq: syncMutations.resultingSyncSeq })
    .from(syncMutations)
    .where(eq(syncMutations.userId, userId))
  const stored = [...records, workerRecipe].map(({ syncSeq }) => syncSeq).sort((a, b) => a - b)
  assert.deepEqual(stored, expectedSeqs)
  assert.equal(await currentSeq(userId), expectedSeqs.at(-1))
})

test('Worker 重试复用来源任务食谱且只分配一次同步序号', async (t) => {
  const userId = await createUser(t)
  const job = await createJob(userId)
  const [recipeId, repeatedId] = await Promise.all([worker.completeJob(job), worker.completeJob(job)])
  assert.equal(repeatedId, recipeId)
  assert.equal(await worker.completeJob(job), recipeId)
  assert.equal(await currentSeq(userId), 1)
  assert.equal(await mutationCount(userId), 0)
  const [storedJob] = await db.select().from(aiJobs).where(eq(aiJobs.id, job.jobId))
  assert.equal(storedJob.resultRecipeId, recipeId)
  assert.equal(storedJob.status, 'succeeded')
  const page = await repository.pullRecipeChanges({ userId, cursor: 0, limit: 10 })
  assert.deepEqual(
    page.changes.map(({ id, syncSeq, plateSeedId }) => ({ id, syncSeq, plateSeedId })),
    [{ id: recipeId, syncSeq: 1, plateSeedId: null }],
  )
})

test('相同幂等键的并发请求和晚到重发返回首次结果', async (t) => {
  const userId = await createUser(t)
  const mutation = upsert(userId)
  const [first, second] = await Promise.all([
    repository.applyRecipeMutation(mutation),
    repository.applyRecipeMutation(mutation),
  ])
  assert.equal(first.status, 'applied')
  assert.equal(second.status, 'applied')
  const original = { status: 'applied', entityId: mutation.entityId, revision: 1, syncSeq: 1, deletedAssets: [] }
  assert.deepEqual(first, { ...original, replayed: !second.replayed })
  assert.deepEqual(second, { ...original, replayed: !first.replayed })
  assert.equal(await currentSeq(userId), 1)
  assert.equal(await mutationCount(userId), 1)

  await apply(upsert(userId, { entityId: mutation.entityId, baseRevision: 1 }))
  assert.deepEqual(await repository.applyRecipeMutation(mutation), { ...original, replayed: true })
  const [recipe] = await db.select().from(recipes).where(eq(recipes.id, mutation.entityId))
  assert.equal(recipe.revision, 2)
  assert.equal(recipe.syncSeq, 2)
  assert.equal(await currentSeq(userId), 2)
  assert.equal(await mutationCount(userId), 2)
})

test('版本冲突返回最新快照，墓碑拒绝再次编辑并接受重复删除', async (t) => {
  const userId = await createUser(t)
  const { entityId } = await apply(upsert(userId))
  const updatedContent = { ...contentJson, name: '更新菜名' }
  const plateSeedId = randomUUID()
  await apply(upsert(userId, { entityId, baseRevision: 1, contentJson: updatedContent, plateSeedId }))
  const {
    changes: [latest],
  } = await repository.pullRecipeChanges({ userId, cursor: 0, limit: 10 })
  assert.equal(latest.revision, 2)
  assert.equal(latest.syncSeq, 2)
  assert.equal(latest.deletedAt, null)
  assert.equal(latest.plateSeedId, plateSeedId)
  assert.ok(latest.updatedAt instanceof Date)
  assert.deepEqual(latest.contentJson, updatedContent)
  for (const stale of [upsert(userId, { entityId, baseRevision: 1 }), remove(userId, entityId, 1)]) {
    assert.deepEqual(await repository.applyRecipeMutation(stale), { status: 'conflict', serverRecord: latest })
  }
  assert.equal(await currentSeq(userId), 2)
  assert.equal(await mutationCount(userId), 2)

  await apply(remove(userId, entityId, 2))
  const {
    changes: [tombstone],
  } = await repository.pullRecipeChanges({ userId, cursor: 2, limit: 10 })
  assert.equal(tombstone.revision, 3)
  assert.ok(tombstone.deletedAt instanceof Date)
  const editDeleted = upsert(userId, { entityId, baseRevision: 3 })
  assert.deepEqual(await repository.applyRecipeMutation(editDeleted), { status: 'conflict', serverRecord: tombstone })

  const deleteAgain = remove(userId, entityId, 2)
  const repeated = await apply(deleteAgain)
  assert.deepEqual(repeated, {
    status: 'applied',
    replayed: false,
    entityId,
    revision: 3,
    syncSeq: 3,
    deletedAssets: [],
  })
  assert.deepEqual(await repository.applyRecipeMutation(deleteAgain), { ...repeated, replayed: true })
  for (const missing of [upsert(userId, { baseRevision: 1 }), remove(userId, randomUUID(), 1)]) {
    assert.deepEqual(await repository.applyRecipeMutation(missing), { status: 'rejected', reason: 'not_found' })
  }
  assert.equal(await currentSeq(userId), 3)
  assert.equal(await mutationCount(userId), 4)
  const { changes } = await repository.pullRecipeChanges({ userId, cursor: 0, limit: 10 })
  assert.deepEqual(changes, [tombstone])
})

test('跨账号隔离食谱、游标和幂等键，UUID 并发碰撞无序号空耗', async (t) => {
  const userA = await createUser(t)
  const userB = await createUser(t)
  const clientMutationId = randomUUID()
  const { entityId } = await apply(upsert(userA, { clientMutationId }))
  const rejected = { status: 'rejected', reason: 'entity_ownership_conflict' }
  for (const foreign of [upsert(userB, { entityId, baseRevision: 1 }), remove(userB, entityId, 1)]) {
    assert.deepEqual(await repository.applyRecipeMutation(foreign), rejected)
  }
  assert.equal(await currentSeq(userB), 0)
  assert.equal(await mutationCount(userB), 0)
  assert.deepEqual(await repository.pullRecipeChanges({ userId: userB, cursor: 0, limit: 10 }), {
    changes: [],
    nextCursor: 0,
    hasMore: false,
  })
  const own = await apply(upsert(userB, { clientMutationId }))
  assert.equal(own.syncSeq, 1)
  assert.notEqual(own.entityId, entityId)
  const aPage = await repository.pullRecipeChanges({ userId: userA, cursor: 0, limit: 10 })
  assert.deepEqual(
    aPage.changes.map(({ id, revision, deletedAt }) => ({ id, revision, deletedAt })),
    [{ id: entityId, revision: 1, deletedAt: null }],
  )

  const job = await createJob(userA)
  await worker.completeJob(job)
  await assert.rejects(worker.completeJob({ ...job, userId: userB }), { message: '当前账号的来源任务或食谱无效' })

  const sharedId = randomUUID()
  const contenders = [userA, userB]
  const beforeSeqs = await Promise.all(contenders.map(currentSeq))
  const media = createMediaRepository(db)
  const inputs = await Promise.all(
    contenders.map(async (userId) => {
      const image = await pendingImage(userId)
      await media.markAssetReady(userId, image.id, new Date())
      return upsert(userId, { entityId: sharedId, images: [{ role: 'display', assetId: image.id }] })
    }),
  )
  const attempts = await Promise.all(inputs.map((input) => repository.applyRecipeMutation(input)))
  assert.equal(attempts.filter(({ status }) => status === 'applied').length, 1)
  assert.deepEqual(
    attempts.find(({ status }) => status === 'rejected'),
    rejected,
  )
  assert.deepEqual(
    await Promise.all(contenders.map(currentSeq)),
    beforeSeqs.map((seq, index) => (attempts[index].status === 'applied' ? seq + 1 : seq)),
  )
  const loser = attempts.findIndex(({ status }) => status === 'rejected')
  assert.deepEqual(await db.select().from(mediaReferences).where(eq(mediaReferences.userId, contenders[loser])), [])
})

test('更新食谱时保留省略的空盘样式种子并接受显式清空', async (t) => {
  const userId = await createUser(t)
  const plateSeedId = randomUUID()
  const { entityId } = await apply(upsert(userId, { plateSeedId }))

  await apply(upsert(userId, { entityId, baseRevision: 1 }))
  const {
    changes: [preserved],
  } = await repository.pullRecipeChanges({ userId, cursor: 1, limit: 1 })
  assert.equal(preserved.plateSeedId, plateSeedId)

  await apply(upsert(userId, { entityId, baseRevision: 2, plateSeedId: null }))
  const {
    changes: [cleared],
  } = await repository.pullRecipeChanges({ userId, cursor: 2, limit: 1 })
  assert.equal(cleared.plateSeedId, null)
})

test('按同步序号分页并返回墓碑与空盘样式种子', async (t) => {
  const userId = await createUser(t)
  const firstSeed = randomUUID()
  const lastSeed = randomUUID()
  const first = await apply(upsert(userId, { plateSeedId: firstSeed }))
  const deleted = await apply(upsert(userId))
  const last = await apply(upsert(userId, { plateSeedId: lastSeed }))
  await apply(remove(userId, deleted.entityId, 1))

  const page1 = await repository.pullRecipeChanges({ userId, cursor: 0, limit: 2 })
  assert.deepEqual(
    page1.changes.map(({ id, plateSeedId, deletedAt }) => ({ id, plateSeedId, deletedAt })),
    [
      { id: first.entityId, plateSeedId: firstSeed, deletedAt: null },
      { id: last.entityId, plateSeedId: lastSeed, deletedAt: null },
    ],
  )
  assert.equal(page1.hasMore, true)
  assert.equal(page1.nextCursor, 3)
  const page2 = await repository.pullRecipeChanges({ userId, cursor: page1.nextCursor, limit: 2 })
  assert.deepEqual(
    page2.changes.map(({ id, revision, syncSeq, plateSeedId }) => ({ id, revision, syncSeq, plateSeedId })),
    [{ id: deleted.entityId, revision: 2, syncSeq: 4, plateSeedId: null }],
  )
  assert.ok(page2.changes[0].deletedAt instanceof Date)
  assert.equal(page2.hasMore, false)
  assert.equal(page2.nextCursor, 4)
  assert.deepEqual(await repository.pullRecipeChanges({ userId, cursor: page2.nextCursor, limit: 2 }), {
    changes: [],
    nextCursor: 4,
    hasMore: false,
  })
})

function mealUpsert(userId: string, assetId: string, entityId = randomUUID()) {
  return {
    userId,
    entityId,
    clientMutationId: randomUUID(),
    operation: 'upsert' as const,
    baseRevision: 0,
    payload: {
      mealDate: new Date().toISOString(),
      sourceKind: 'image' as const,
      images: [{ role: 'display' as const, assetId }],
    },
  }
}

async function pendingImage(userId: string) {
  return createMediaRepository(db).createPendingAsset({
    userId,
    sha256: randomUUID().replaceAll('-', '').repeat(2),
    purpose: 'display',
    mimeType: 'image/png',
    width: 16,
    height: 16,
    byteSize: 20,
  })
}

test('错误资产不修改食记、引用、幂等记录或游标，完成上传可原键重试', async (t) => {
  const userId = await createUser(t)
  const other = await createUser(t)
  const media = createMediaRepository(db)
  const pending = await pendingImage(userId)
  const deleted = await pendingImage(userId)
  await media.deleteAssetIfUnreferenced(userId, deleted.id)
  const foreign = await pendingImage(other)
  await media.markAssetReady(other, foreign.id, new Date())
  const input = mealUpsert(userId, pending.id)
  const rejection = { status: 'rejected', reason: 'invalid_media_reference' }
  for (const id of [pending.id, deleted.id, foreign.id, randomUUID()]) {
    const images = [{ role: 'display' as const, assetId: id }]
    assert.deepEqual(await repository.applyMealMutation({ ...input, payload: { ...input.payload, images } }), rejection)
  }
  assert.deepEqual(await db.select().from(meals).where(eq(meals.userId, userId)), [])
  assert.deepEqual(await db.select().from(mediaReferences).where(eq(mediaReferences.userId, userId)), [])
  assert.equal(await mutationCount(userId), 0)
  assert.equal(await currentSeq(userId), 0)

  await media.markAssetReady(userId, pending.id, new Date())
  assert.equal((await repository.applyMealMutation(input)).status, 'applied')
  const before = await repository.pullChanges({ userId, cursor: 0, limit: 5 })
  const invalidEdit = mealUpsert(userId, foreign.id, input.entityId)
  assert.deepEqual(await repository.applyMealMutation({ ...invalidEdit, baseRevision: 1 }), rejection)
  assert.deepEqual(await repository.pullChanges({ userId, cursor: 0, limit: 5 }), before)
  assert.equal(await mutationCount(userId), 1)
  assert.equal(await currentSeq(userId), 1)
})

test('两账号争用同一食记 ID，失败方不保留引用、游标和幂等记录', async (t) => {
  const owners = await Promise.all([createUser(t), createUser(t)])
  const entityId = randomUUID()
  const media = createMediaRepository(db)
  const attempts = await Promise.all(
    owners.map(async (userId) => {
      const image = await pendingImage(userId)
      await media.markAssetReady(userId, image.id, new Date())
      return mealUpsert(userId, image.id, entityId)
    }),
  )
  const results = await Promise.all(attempts.map((input) => repository.applyMealMutation(input)))
  assert.equal(results.filter((result) => result.status === 'applied').length, 1)
  const loser = results.findIndex((result) => result.status === 'rejected')
  assert.deepEqual(results[loser], { status: 'rejected', reason: 'entity_ownership_conflict' })
  assert.equal(await currentSeq(owners[loser]), 0)
  assert.equal(await mutationCount(owners[loser]), 0)
  assert.deepEqual(await db.select().from(mediaReferences).where(eq(mediaReferences.userId, owners[loser])), [])
})

test('旧版食记新建派生本地日期，更新保留省略字段，显式 null 清空拍摄时间', async (t) => {
  const userId = await createUser(t)
  const entityId = randomUUID()
  const payload = { mealDate: '2026-12-09T17:00:00Z', sourceKind: 'image' as const, images: [] }
  const upsertMeal = (baseRevision: number, fields: Partial<MealSyncPayload> = {}) =>
    repository.applyMealMutation({
      userId,
      entityId,
      operation: 'upsert',
      baseRevision,
      clientMutationId: randomUUID(),
      payload: { ...payload, ...fields },
    })
  const timing = async () => {
    const {
      changes: [meal],
    } = await repository.pullChanges({ userId, cursor: 0, limit: 1 })
    assert.equal(meal.entityType, 'meal')
    return [meal.mealLocalDate, meal.mealTimezone, meal.photoTakenAt?.toISOString() ?? null]
  }

  assert.equal((await upsertMeal(0)).status, 'applied')
  assert.deepEqual(await timing(), ['2026-12-10', 'Asia/Shanghai', null])
  const photoTakenAt = '2026-12-09T00:55:00.000Z'
  assert.equal(
    (await upsertMeal(1, { mealLocalDate: '2026-12-08', mealTimezone: 'America/Los_Angeles', photoTakenAt })).status,
    'applied',
  )
  assert.deepEqual(await timing(), ['2026-12-08', 'America/Los_Angeles', photoTakenAt])
  assert.equal((await upsertMeal(2, { mealDate: '2026-12-11T17:00:00Z' })).status, 'applied')
  assert.deepEqual(await timing(), ['2026-12-08', 'America/Los_Angeles', photoTakenAt])
  assert.equal((await upsertMeal(3, { photoTakenAt: null })).status, 'applied')
  assert.deepEqual(await timing(), ['2026-12-08', 'America/Los_Angeles', null])
})

test('新建食谱食记按指定时区派生日期，冻结输入仅在显式提交时更新', async (t) => {
  const userId = await createUser(t)
  const entityId = randomUUID()
  const payload = { mealDate: '2026-12-09T01:00:00Z', sourceKind: 'recipe' as const, images: [] }
  const initialInput: NonNullable<MealSyncPayload['initialInput']> = {
    foods: [{ sourceKind: 'recipe', name: '番茄炒蛋', ingredients: [], steps: [] }],
  }
  const first = { ...payload, mealTimezone: 'America/Los_Angeles', initialInput }
  const clear = { ...payload, initialInput: null }
  for (const [baseRevision, body] of [first, payload, clear].entries()) {
    const result = await repository.applyMealMutation({
      userId,
      entityId,
      baseRevision,
      payload: body,
      operation: 'upsert',
      clientMutationId: randomUUID(),
    })
    assert.equal(result.status, 'applied')
    const [stored] = await db.select().from(meals).where(eq(meals.id, entityId))
    assert.equal(stored.mealLocalDate, '2026-12-08')
    assert.equal(stored.mealTimezone, 'America/Los_Angeles')
    assert.deepEqual(stored.initialInputJson, baseRevision === 2 ? null : initialInput)
  }
})

test('拉取按食记批量查询活跃快照和可同步对话，冲突返回相同记录', async (t) => {
  const userId = await createUser(t)
  const otherUserId = await createUser(t)
  const payload = { mealDate: '2026-12-10T00:00:00Z', sourceKind: 'recipe' as const, images: [] }
  async function createMeal(owner: string) {
    const input = {
      userId: owner,
      entityId: randomUUID(),
      operation: 'upsert' as const,
      baseRevision: 0,
      clientMutationId: randomUUID(),
      payload,
    }
    assert.equal((await repository.applyMealMutation(input)).status, 'applied')
    return input
  }
  const first = await createMeal(userId)
  const second = await createMeal(userId)
  const deleted = await createMeal(userId)
  const other = await createMeal(otherUserId)
  const snapshotJson = { name: '晚餐', foods: [] }
  const createdAt = new Date('2026-12-10T01:00:00Z')
  const archivedAt = new Date('2026-12-11T01:00:00Z')
  const seed = (meal: Awaited<ReturnType<typeof createMeal>>) => ({
    userId: meal.userId,
    mealId: meal.entityId,
    snapshotJson,
  })
  const [version2, archived, version1, secondSnapshot, deletedSnapshot, otherSnapshot] = await db
    .insert(mealNutritionAnalyses)
    .values([
      { ...seed(first), version: 2, createdAt },
      { ...seed(first), version: 2, createdAt, deletedAt: archivedAt },
      { ...seed(first), version: 1, createdAt: archivedAt },
      { ...seed(second), version: 1 },
      { ...seed(deleted), version: 1 },
      { ...seed(other), version: 1 },
    ])
    .returning()
  const editBase = { userId, mealId: first.entityId, baseSnapshotId: version1.id, instructionText: '减少份量' }
  const [firstId, secondId] = [randomUUID(), randomUUID()].sort()
  const [latestEdit, unchanged, succeeded] = await db
    .insert(mealEdits)
    .values([
      { ...editBase, status: 'unchanged', createdAt: archivedAt },
      { ...editBase, id: secondId, status: 'unchanged', createdAt },
      { ...editBase, id: firstId, status: 'succeeded', createdAt, resultSnapshotId: version2.id },
      { ...editBase, status: 'running', createdAt },
      { ...editBase, status: 'failed', createdAt },
      { ...editBase, status: 'succeeded', createdAt, deletedAt: archivedAt, resultSnapshotId: archived.id },
      { ...editBase, mealId: deleted.entityId, baseSnapshotId: deletedSnapshot.id, status: 'unchanged', createdAt },
    ])
    .returning()
  assert.equal(
    (
      await repository.applyMealMutation({
        userId,
        entityId: deleted.entityId,
        baseRevision: 1,
        operation: 'delete',
        clientMutationId: randomUUID(),
      })
    ).status,
    'applied',
  )

  assert.ok(database)
  const queries: { query: string; params: unknown[] }[] = []
  const observedRepository = createSyncRepository(
    drizzle(database.pool, {
      logger: {
        logQuery(query, params) {
          queries.push({ query, params })
        },
      },
    }),
  )
  const {
    changes: [firstRow, secondRow, tombstone],
  } = await observedRepository.pullChanges({ userId, cursor: 0, limit: 10 })
  assert.ok(queries.some(({ query }) => /isolation level repeatable read read only/.test(query)))
  for (const table of ['meal_nutrition_analyses', 'meal_edits', 'media_references']) {
    const reads = queries.filter(({ query }) => query.includes(`from "${table}"`))
    assert.equal(reads.length, 1, table)
    assert.match(reads[0].query, / = ANY\(\$\d+::uuid\[\]\)/)
    const mealIds = reads[0].params.find(Array.isArray)
    assert.deepEqual(mealIds?.slice().sort(), [first.entityId, second.entityId].sort())
  }
  assert.equal(firstRow.entityType, 'meal')
  assert.equal(secondRow.entityType, 'meal')
  assert.equal(tombstone.entityType, 'meal')
  assert.deepEqual([firstRow.id, secondRow.id, tombstone.id], [first.entityId, second.entityId, deleted.entityId])
  assert.deepEqual(firstRow.nutritionAnalyses, [version1, version2])
  assert.deepEqual(firstRow.edits, [succeeded, unchanged, latestEdit])
  assert.deepEqual(secondRow.nutritionAnalyses, [secondSnapshot])
  assert.deepEqual(secondRow.edits, [])
  assert.deepEqual(tombstone.nutritionAnalyses, [])
  assert.deepEqual(tombstone.edits, [])

  const { entityType: _, ...serverRecord } = firstRow
  assert.deepEqual(await repository.applyMealMutation({ ...first, clientMutationId: randomUUID() }), {
    status: 'conflict',
    serverRecord,
  })
  const {
    changes: [otherRow],
  } = await repository.pullChanges({ userId: otherUserId, cursor: 0, limit: 10 })
  assert.equal(otherRow.entityType, 'meal')
  assert.deepEqual(otherRow.nutritionAnalyses, [otherSnapshot])
  assert.deepEqual(otherRow.edits, [])
})

test('食谱拒绝未就绪和跨账号资产，保留引用并允许原键重试', async (t) => {
  const userId = await createUser(t)
  const other = await createUser(t)
  const media = createMediaRepository(db)
  const image = await pendingImage(userId)
  const foreign = await pendingImage(other)
  await media.markAssetReady(other, foreign.id, new Date())

  const input = upsert(userId, { images: [{ role: 'vision_sticker', assetId: image.id }] })
  const rejection = { status: 'rejected', reason: 'invalid_media_reference' }
  assert.deepEqual(await repository.applyRecipeMutation(input), rejection)
  assert.deepEqual(await db.select().from(recipes).where(eq(recipes.userId, userId)), [])
  assert.deepEqual(await db.select().from(mediaReferences).where(eq(mediaReferences.userId, userId)), [])
  assert.equal(await currentSeq(userId), 0)
  assert.equal(await mutationCount(userId), 0)

  await media.markAssetReady(userId, image.id, new Date())
  await apply(input)
  const before = await repository.pullRecipeChanges({ userId, cursor: 0, limit: 5 })
  const invalidEdit = upsert(userId, {
    entityId: input.entityId,
    baseRevision: 1,
    images: [{ role: 'display', assetId: foreign.id }],
  })
  assert.deepEqual(await repository.applyRecipeMutation(invalidEdit), rejection)
  assert.deepEqual(await repository.pullRecipeChanges({ userId, cursor: 0, limit: 5 }), before)
  assert.equal(await currentSeq(userId), 1)
  assert.equal(await mutationCount(userId), 1)
})

test('并发食谱更新返回同一份最新媒体快照，清空图片只标记资产一次', async (t) => {
  const userId = await createUser(t)
  const media = createMediaRepository(db)
  const image = await pendingImage(userId)
  await media.markAssetReady(userId, image.id, new Date())

  const plateSeedId = randomUUID()
  const { entityId } = await apply(upsert(userId, { plateSeedId }))
  const pendingStickerBounds = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 }
  const edits = ['ceramic', 'glass'].map((vesselId) =>
    upsert(userId, {
      entityId,
      baseRevision: 1,
      images: [{ role: 'foreground', assetId: image.id }],
      plating: {
        disabled: false,
        vesselId,
        placement: null,
        foregroundAssetId: image.id,
        foregroundRole: 'foreground',
        recognition: null,
      },
      pendingStickerBounds,
    }),
  )
  const results = await Promise.all(edits.map((edit) => repository.applyRecipeMutation(edit)))
  const winner = results.findIndex(({ status }) => status === 'applied')
  assert.ok(winner >= 0)
  const {
    changes: [latest],
  } = await repository.pullRecipeChanges({ userId, cursor: 1, limit: 5 })
  assert.deepEqual(results[1 - winner], { status: 'conflict', serverRecord: latest })
  assert.deepEqual(latest.images, [
    {
      role: 'foreground',
      assetId: image.id,
      sha256: image.sha256,
      mimeType: image.mimeType,
      byteSize: image.byteSize,
      width: image.width,
      height: image.height,
    },
  ])
  assert.deepEqual(latest.platingJson, edits[winner].plating)
  assert.deepEqual(latest.pendingStickerBoundsJson, pendingStickerBounds)
  assert.equal(latest.plateSeedId, plateSeedId)
  assert.equal(await currentSeq(userId), 2)

  const clear = upsert(userId, { entityId, baseRevision: 2 })
  const cleared = await apply(clear)
  assert.deepEqual(cleared.deletedAssets, [{ id: image.id, objectKey: image.objectKey }])
  assert.deepEqual(await repository.applyRecipeMutation(clear), { ...cleared, replayed: true, deletedAssets: [] })
  const {
    changes: [clearedRow],
  } = await repository.pullRecipeChanges({ userId, cursor: 2, limit: 5 })
  assert.deepEqual(clearedRow.images, [])
  assert.equal(clearedRow.platingJson, null)
  assert.equal(clearedRow.pendingStickerBoundsJson, null)
  assert.equal(clearedRow.plateSeedId, plateSeedId)
})
