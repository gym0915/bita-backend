/**
 * [INPUT]: 使用 bita_test、食谱 v1 样本和真实的同步及 Worker 仓储。
 * [OUTPUT]: 验证发号、Worker 防重、幂等、重复删除、版本冲突、账号隔离、游标分页和空盘样式。
 * [POS]: 每个用例创建独立账号，并在结束时删除该账号的测试数据。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test, type TestContext } from 'node:test'
import { count, eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import { aiJobs, recipes, syncMutations, users } from '../db/schema.js'
import { JOB_TYPES } from '../schemas/jobs.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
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
      await tx.delete(recipes).where(eq(recipes.userId, id))
      await tx.delete(aiJobs).where(eq(aiJobs.userId, id))
      await tx.delete(users).where(eq(users.id, id))
    })
  })
  return id
}

async function createJob(userId: string) {
  const [{ id }] = await db.insert(aiJobs).values({
    userId, jobType: recipeGenerate, clientRequestId: randomUUID(), inputPayload: { sourceText }, status: 'processing',
  }).returning({ id: aiJobs.id })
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
  return { userId, operation: 'upsert', clientMutationId: randomUUID(), entityId: randomUUID(), baseRevision: 0, contentJson, ...options }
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
  const [applied, workerRecipeId] = await Promise.all([
    Promise.all(mutations.map(apply)),
    worker.completeJob(job),
  ])
  const [workerRecipe] = await db.select().from(recipes).where(eq(recipes.id, workerRecipeId))
  const expectedSeqs = Array.from({ length: 13 }, (_, index) => index + 1)
  const results = [updated, deleted, ...applied, workerRecipe].map(({ syncSeq }) => syncSeq)
  assert.deepEqual(results.sort((a, b) => a - b), expectedSeqs)

  const records = await db.select({ syncSeq: syncMutations.resultingSyncSeq }).from(syncMutations)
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
  assert.deepEqual(page.changes.map(({ id, syncSeq, plateSeedId }) => ({ id, syncSeq, plateSeedId })), [
    { id: recipeId, syncSeq: 1, plateSeedId: null },
  ])
})

test('相同幂等键的并发请求和晚到重发返回首次结果', async (t) => {
  const userId = await createUser(t)
  const mutation = upsert(userId)
  const [first, second] = await Promise.all([
    repository.applyRecipeMutation(mutation), repository.applyRecipeMutation(mutation),
  ])
  assert.equal(first.status, 'applied')
  assert.equal(second.status, 'applied')
  const original = { status: 'applied', entityId: mutation.entityId, revision: 1, syncSeq: 1 }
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
  const { changes: [latest] } = await repository.pullRecipeChanges({ userId, cursor: 0, limit: 10 })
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
  const { changes: [tombstone] } = await repository.pullRecipeChanges({ userId, cursor: 2, limit: 10 })
  assert.equal(tombstone.revision, 3)
  assert.ok(tombstone.deletedAt instanceof Date)
  const editDeleted = upsert(userId, { entityId, baseRevision: 3 })
  assert.deepEqual(await repository.applyRecipeMutation(editDeleted), { status: 'conflict', serverRecord: tombstone })

  const deleteAgain = remove(userId, entityId, 2)
  const repeated = await apply(deleteAgain)
  assert.deepEqual(repeated, { status: 'applied', replayed: false, entityId, revision: 3, syncSeq: 3 })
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
    changes: [], nextCursor: 0, hasMore: false,
  })
  const own = await apply(upsert(userB, { clientMutationId }))
  assert.equal(own.syncSeq, 1)
  assert.notEqual(own.entityId, entityId)
  const aPage = await repository.pullRecipeChanges({ userId: userA, cursor: 0, limit: 10 })
  assert.deepEqual(aPage.changes.map(({ id, revision, deletedAt }) => ({ id, revision, deletedAt })), [
    { id: entityId, revision: 1, deletedAt: null },
  ])

  const job = await createJob(userA)
  await worker.completeJob(job)
  await assert.rejects(worker.completeJob({ ...job, userId: userB }), { message: '当前账号的来源任务或食谱无效' })

  const sharedId = randomUUID()
  const contenders = [userA, userB]
  const beforeSeqs = await Promise.all(contenders.map(currentSeq))
  const attempts = await Promise.all(contenders.map((userId) => repository.applyRecipeMutation(upsert(userId, { entityId: sharedId }))))
  assert.equal(attempts.filter(({ status }) => status === 'applied').length, 1)
  assert.deepEqual(attempts.find(({ status }) => status === 'rejected'), rejected)
  assert.deepEqual(await Promise.all(contenders.map(currentSeq)), beforeSeqs.map((seq, index) => (
    attempts[index].status === 'applied' ? seq + 1 : seq
  )))
})

test('更新食谱时保留省略的空盘样式种子并接受显式清空', async (t) => {
  const userId = await createUser(t)
  const plateSeedId = randomUUID()
  const { entityId } = await apply(upsert(userId, { plateSeedId }))

  await apply(upsert(userId, { entityId, baseRevision: 1 }))
  const { changes: [preserved] } = await repository.pullRecipeChanges({ userId, cursor: 1, limit: 1 })
  assert.equal(preserved.plateSeedId, plateSeedId)

  await apply(upsert(userId, { entityId, baseRevision: 2, plateSeedId: null }))
  const { changes: [cleared] } = await repository.pullRecipeChanges({ userId, cursor: 2, limit: 1 })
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
  assert.deepEqual(page1.changes.map(({ id, plateSeedId, deletedAt }) => ({ id, plateSeedId, deletedAt })), [
    { id: first.entityId, plateSeedId: firstSeed, deletedAt: null },
    { id: last.entityId, plateSeedId: lastSeed, deletedAt: null },
  ])
  assert.equal(page1.hasMore, true)
  assert.equal(page1.nextCursor, 3)
  const page2 = await repository.pullRecipeChanges({ userId, cursor: page1.nextCursor, limit: 2 })
  assert.deepEqual(page2.changes.map(({ id, revision, syncSeq, plateSeedId }) => ({ id, revision, syncSeq, plateSeedId })), [
    { id: deleted.entityId, revision: 2, syncSeq: 4, plateSeedId: null },
  ])
  assert.ok(page2.changes[0].deletedAt instanceof Date)
  assert.equal(page2.hasMore, false)
  assert.equal(page2.nextCursor, 4)
  assert.deepEqual(await repository.pullRecipeChanges({ userId, cursor: page2.nextCursor, limit: 2 }), {
    changes: [], nextCursor: 4, hasMore: false,
  })
})
