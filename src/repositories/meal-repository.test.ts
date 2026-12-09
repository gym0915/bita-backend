/**
 * [INPUT]: 使用 bita_test、食记仓储、媒体仓储和食谱同步仓储。
 * [OUTPUT]: 验证摆盘快照、软删除、账号归属和共用发号器。
 * [POS]: 经真实事务验证食记与食谱交错写入。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test, type TestContext } from 'node:test'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import { meals, mediaAssets, mediaReferences, recipes, syncMutations, users } from '../db/schema.js'
import { mealPlatingStateSchema, normalizedRectSchema } from '../schemas/meal.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
import { createMealRepository } from './meal-repository.js'
import { createMediaRepository } from './media-repository.js'
import { createSyncRepository, lockUserForSync } from './sync-repository.js'

type MealInput = Parameters<ReturnType<typeof createMealRepository>['upsertMealInTransaction']>[1]

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let repository: ReturnType<typeof createMealRepository>

before(async () => {
  const url = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  database = createDatabase(url.href)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
  repository = createMealRepository(db)
})

after(async () => {
  await database?.pool.end()
})

async function createUser(t: TestContext) {
  const [{ id }] = await db.insert(users).values({ displayName: '食记仓储测试账号' }).returning({ id: users.id })
  t.after(() => db.transaction(async (tx) => {
    await tx.delete(mediaReferences).where(eq(mediaReferences.userId, id))
    await tx.delete(mediaAssets).where(eq(mediaAssets.userId, id))
    await tx.delete(syncMutations).where(eq(syncMutations.userId, id))
    await tx.delete(recipes).where(eq(recipes.userId, id))
    await tx.delete(meals).where(eq(meals.userId, id))
    await tx.delete(users).where(eq(users.id, id))
  }))
  return id
}

function mealInput(userId: string): MealInput {
  return {
    id: randomUUID(), userId, mealDate: new Date('2026-12-09T09:00:00Z'), sourceKind: 'image',
    title: null, recognitionInputRole: null, platingJson: null, pendingStickerBoundsJson: null,
  }
}

function upsert(input: MealInput) {
  return db.transaction(async (tx) => {
    await lockUserForSync(tx, input.userId)
    return repository.upsertMealInTransaction(tx, input)
  })
}

test('食记保存并读回完整摆盘、前景坐标、裁切框和活跃引用', async (t) => {
  const userId = await createUser(t)
  const otherUser = await createUser(t)
  const media = createMediaRepository(db)
  const foreground = await media.createPendingAsset({
    userId, sha256: 'a'.repeat(64), mimeType: 'image/png', byteSize: 120, width: 1200, height: 900, purpose: 'plating_foreground',
  })
  await media.markAssetReady(userId, foreground.id, new Date())
  const placement = { foodScale: 1.05, offsetX: -0.1, offsetY: 0.2, plateAngle: 30 }
  const platingJson = mealPlatingStateSchema.parse({
    disabled: false, vesselId: 'plate-01', placement, foregroundRole: 'plating_foreground', foregroundAssetId: foreground.id,
    recognition: {
      name: '拌面', edible: true, language: 'zh', isPlatable: true,
      subjectPoints: [{ x: 0.1, y: 0.3 }], negativePoints: [{ x: 0.8, y: 0.2 }],
      foregroundCoordinates: { imageWidth: 1200, imageHeight: 900, subjectPoints: [{ x: 120, y: 270 }] },
    },
  })
  assert.equal(mealPlatingStateSchema.safeParse({ ...platingJson, placement: { ...placement, foodScale: 3 } }).success, false)
  const pendingStickerBoundsJson = normalizedRectSchema.parse({ x: 0.1, y: 0.3, width: 0.5, height: 0.4 })
  const input: MealInput = {
    ...mealInput(userId), title: '晚餐', recognitionInputRole: 'foreground', platingJson, pendingStickerBoundsJson,
  }
  const created = await db.transaction(async (tx) => {
    await lockUserForSync(tx, userId)
    const meal = await repository.upsertMealInTransaction(tx, input)
    const bound = await media.replaceEntityReferences(tx, {
      userId, entityType: 'meal', entityId: meal.id,
      references: [{ role: 'plating_foreground', mediaAssetId: foreground.id }],
    })
    assert.ok(bound.ok)
    return meal
  })
  assert.equal(await repository.findMealByIdForUser(otherUser, created.id), null)
  const stored = await repository.findMealByIdForUser(userId, created.id)
  assert.deepEqual(stored?.meal, { ...created, ...input })
  assert.deepEqual(stored.references.map(({ role, mediaAssetId }) => ({ role, mediaAssetId })), [
    { role: 'plating_foreground', mediaAssetId: foreground.id },
  ])
  const updated = await upsert({ ...input, platingJson: { ...platingJson, disabled: true }, pendingStickerBoundsJson: null })
  assert.equal(updated.revision, 2)
  assert.equal(updated.platingJson?.disabled, true)
  assert.equal(updated.pendingStickerBoundsJson, null)
})

test('并发新增和更新食记与食谱时，共用账号序号连续且无重复', async (t) => {
  const userId = await createUser(t)
  const first = await upsert(mealInput(userId))
  const sync = createSyncRepository(db)
  const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  const { content } = await generate({ jobId: randomUUID(), userId, sourceText: '番茄炒蛋' })
  const applyRecipe = (entityId: string, baseRevision: number) => sync.applyRecipeMutation({
    userId, clientMutationId: randomUUID(), entityId, baseRevision, operation: 'upsert', contentJson: content,
  })
  const recipeId = randomUUID()
  const firstRecipe = await applyRecipe(recipeId, 0)
  assert.equal(firstRecipe.status, 'applied')

  const actions = Array.from({ length: 5 }, () => [upsert(mealInput(userId)), applyRecipe(randomUUID(), 0)]).flat()
  const mealUpdate = upsert({ ...first, title: '改过的食记' })
  const results = await Promise.all([...actions, mealUpdate, applyRecipe(recipeId, 1)])
  const sequences = [first, firstRecipe, ...results].map((result) => {
    assert.ok('syncSeq' in result)
    return result.syncSeq
  }).sort((a, b) => a - b)
  assert.deepEqual(sequences, Array.from({ length: 14 }, (_, index) => index + 1))
  assert.equal((await mealUpdate).revision, 2)
  const [user] = await db.select().from(users).where(eq(users.id, userId))
  assert.equal(user.lastSyncSeq, sequences.at(-1))
})

test('食记软删除产生墓碑，重试、越权写入和删除缺失记录不耗号', async (t) => {
  const userId = await createUser(t)
  const otherUser = await createUser(t)
  const input = mealInput(userId)
  const meal = await upsert(input)
  const remove = (userId: string, mealId: string) => db.transaction(
    (tx) => repository.softDeleteMealInTransaction(tx, { userId, mealId }),
  )
  assert.equal(await remove(otherUser, meal.id), null)
  assert.equal(await remove(userId, randomUUID()), null)

  await db.transaction(async (tx) => {
    await lockUserForSync(tx, otherUser)
    await assert.rejects(repository.upsertMealInTransaction(tx, { ...input, userId: otherUser }), /食记不可写入/)
  })
  const deleted = await remove(userId, meal.id)
  assert.equal(deleted?.revision, 2)
  assert.equal(deleted.syncSeq, 2)
  assert.ok(deleted.deletedAt)
  assert.deepEqual(await remove(userId, meal.id), deleted)
  assert.deepEqual(await repository.findMealByIdForUser(userId, meal.id), { meal: deleted, references: [] })
  await assert.rejects(upsert(input), /食记不可写入/)
  assert.equal((await upsert(mealInput(userId))).syncSeq, 3)
  assert.equal((await upsert(mealInput(otherUser))).syncSeq, 1)
})
