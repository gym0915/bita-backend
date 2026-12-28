/**
 * [INPUT]: 使用 bita_test、食记仓储、营养契约、媒体仓储和同步仓储。
 * [OUTPUT]: 验证摆盘、软删除、发号、初始识别和营养上下文。
 * [POS]: 经真实事务验证食记、营养和食谱写入的账号隔离。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, type TestContext, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import {
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
  recipes,
  syncMutations,
  users,
} from '../db/schema.js'
import { mealPlatingStateSchema, normalizedRectSchema } from '../schemas/meal.js'
import { mealNutritionSnapshotSchema } from '../schemas/meal-nutrition.js'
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
  t.after(() =>
    db.transaction(async (tx) => {
      await tx.delete(mediaReferences).where(eq(mediaReferences.userId, id))
      await tx.delete(mediaAssets).where(eq(mediaAssets.userId, id))
      await tx.delete(syncMutations).where(eq(syncMutations.userId, id))
      await tx.delete(recipes).where(eq(recipes.userId, id))
      await tx.delete(mealEdits).where(eq(mealEdits.userId, id))
      await tx.delete(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.userId, id))
      await tx.delete(meals).where(eq(meals.userId, id))
      await tx.delete(users).where(eq(users.id, id))
    }),
  )
  return id
}

function mealInput(userId: string): MealInput {
  return {
    id: randomUUID(),
    userId,
    mealDate: new Date('2026-12-09T09:00:00Z'),
    sourceKind: 'image',
    title: null,
    recognitionInputRole: null,
    platingJson: null,
    pendingStickerBoundsJson: null,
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
    userId,
    sha256: 'a'.repeat(64),
    mimeType: 'image/png',
    byteSize: 120,
    width: 1200,
    height: 900,
    purpose: 'plating_foreground',
  })
  await media.markAssetReady(userId, foreground.id, new Date())
  const placement = { foodScale: 1.05, offsetX: -0.1, offsetY: 0.2, plateAngle: 30 }
  const platingJson = mealPlatingStateSchema.parse({
    disabled: false,
    vesselId: 'plate-01',
    placement,
    foregroundRole: 'plating_foreground',
    foregroundAssetId: foreground.id,
    recognition: {
      name: '拌面',
      edible: true,
      language: 'zh',
      isPlatable: true,
      subjectPoints: [{ x: 0.1, y: 0.3 }],
      negativePoints: [{ x: 0.8, y: 0.2 }],
      foregroundCoordinates: { imageWidth: 1200, imageHeight: 900, subjectPoints: [{ x: 120, y: 270 }] },
    },
  })
  assert.equal(
    mealPlatingStateSchema.safeParse({ ...platingJson, placement: { ...placement, foodScale: 3 } }).success,
    false,
  )
  const pendingStickerBoundsJson = normalizedRectSchema.parse({ x: 0.1, y: 0.3, width: 0.5, height: 0.4 })
  const input: MealInput = {
    ...mealInput(userId),
    title: '晚餐',
    recognitionInputRole: 'foreground',
    platingJson,
    pendingStickerBoundsJson,
  }
  const created = await db.transaction(async (tx) => {
    await lockUserForSync(tx, userId)
    const meal = await repository.upsertMealInTransaction(tx, input)
    const bound = await media.replaceEntityReferences(tx, {
      userId,
      entityType: 'meal',
      entityId: meal.id,
      references: [{ role: 'plating_foreground', mediaAssetId: foreground.id }],
    })
    assert.ok(bound.ok)
    return meal
  })
  assert.equal(await repository.findMealByIdForUser(otherUser, created.id), null)
  const stored = await repository.findMealByIdForUser(userId, created.id)
  assert.deepEqual(stored?.meal, { ...created, ...input })
  assert.deepEqual(
    stored.references.map(({ role, mediaAssetId }) => ({ role, mediaAssetId })),
    [{ role: 'plating_foreground', mediaAssetId: foreground.id }],
  )
  const context = await repository.findMealNutritionContextForUser(userId, created.id)
  assert.deepEqual(
    context?.images.map(({ role, assetId }) => ({ role, assetId })),
    [{ role: 'plating_foreground', assetId: foreground.id }],
  )
  const updated = await upsert({
    ...input,
    platingJson: { ...platingJson, disabled: true },
    pendingStickerBoundsJson: null,
  })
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
  const applyRecipe = (entityId: string, baseRevision: number) =>
    sync.applyRecipeMutation({
      userId,
      clientMutationId: randomUUID(),
      entityId,
      baseRevision,
      operation: 'upsert',
      contentJson: content,
      images: [],
      plating: null,
      pendingStickerBounds: null,
    })
  const recipeId = randomUUID()
  const firstRecipe = await applyRecipe(recipeId, 0)
  assert.equal(firstRecipe.status, 'applied')

  const actions = Array.from({ length: 5 }, () => [upsert(mealInput(userId)), applyRecipe(randomUUID(), 0)]).flat()
  const mealUpdate = upsert({ ...first, title: '改过的食记' })
  const results = await Promise.all([...actions, mealUpdate, applyRecipe(recipeId, 1)])
  const sequences = [first, firstRecipe, ...results]
    .map((result) => {
      assert.ok('syncSeq' in result)
      return result.syncSeq
    })
    .sort((a, b) => a - b)
  assert.deepEqual(
    sequences,
    Array.from({ length: 14 }, (_, index) => index + 1),
  )
  assert.equal((await mealUpdate).revision, 2)
  const [user] = await db.select().from(users).where(eq(users.id, userId))
  assert.equal(user.lastSyncSeq, sequences.at(-1))
})

test('食记软删除产生墓碑，重试、越权写入和删除缺失记录不耗号', async (t) => {
  const userId = await createUser(t)
  const otherUser = await createUser(t)
  const input = mealInput(userId)
  const meal = await upsert(input)
  const remove = (userId: string, mealId: string) =>
    db.transaction((tx) => repository.softDeleteMealInTransaction(tx, { userId, mealId }))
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

test('初始营养写入统计列并推进食记版本，普通更新保留权威字段', async (t) => {
  const userId = await createUser(t)
  const otherUser = await createUser(t)
  const input = {
    ...mealInput(userId),
    mealTimezone: 'America/Los_Angeles',
    mealLocalDate: '2026-12-08',
    photoTakenAt: new Date('2026-12-09T07:30:00Z'),
  }
  const created = await upsert(input)
  const totals = { energyKcal: 110.25, proteinG: 5, fatG: 2, carbsG: 17, fiberG: 3 }
  const snapshot = mealNutritionSnapshotSchema.parse({
    name: '早餐',
    foods: [
      {
        id: randomUUID(),
        name: '燕麦',
        emoji: null,
        quantityText: null,
        estimatedGrams: 35,
        estimatedEatenGrams: 35,
        eaten: true,
        isDeleted: false,
        nutritionPer100g: { proteinG: 14.29, fatG: 5.71, carbsG: 48.57, fiberG: 8.57 },
        residualNutrition: { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 },
        nutrition: totals,
        assumption: null,
        ingredients: [],
      },
    ],
  })
  const save = (userId: string, mealId: string) =>
    db.transaction(async (tx) => {
      await lockUserForSync(tx, userId)
      return repository.saveInitialNutritionSnapshotInTransaction(tx, {
        userId,
        mealId,
        snapshot,
        provider: 'mock',
        modelName: 'meal',
        promptVersion: 'v1',
      })
    })
  await assert.rejects(save(otherUser, created.id), /食记无法保存初始识别结果/)
  const { meal, snapshot: saved } = await save(userId, created.id)
  assert.deepEqual(
    {
      energyKcal: saved.energyKcal,
      proteinG: saved.proteinG,
      fatG: saved.fatG,
      carbsG: saved.carbsG,
      fiberG: saved.fiberG,
    },
    totals,
  )
  assert.deepEqual(saved.snapshotJson, snapshot)
  assert.equal(saved.version, 1)
  assert.equal(saved.previousSnapshotId, null)
  assert.equal(saved.formatVersion, 1)
  assert.equal(meal.title, snapshot.name)
  assert.equal(meal.initialSummary, null)
  assert.equal(meal.currentSnapshotId, saved.id)
  assert.equal(meal.edible, true)
  assert.equal(meal.imageRecognitionStatus, 'succeeded')
  assert.equal(meal.revision, 2)
  assert.equal(meal.syncSeq, 2)
  await assert.rejects(save(userId, created.id), /食记无法保存初始识别结果/)
  await assert.rejects(
    db.insert(mealNutritionAnalyses).values({ userId, mealId: meal.id, version: 1, snapshotJson: snapshot }),
  )

  const [version3, archived, version2] = await db
    .insert(mealNutritionAnalyses)
    .values([
      { userId, mealId: meal.id, version: 3, snapshotJson: snapshot },
      { userId, mealId: meal.id, version: 1, snapshotJson: snapshot, deletedAt: new Date() },
      { userId, mealId: meal.id, version: 2, snapshotJson: snapshot, previousSnapshotId: saved.id },
    ])
    .returning()
  const edit = { userId, mealId: meal.id, baseSnapshotId: saved.id, instructionText: '调整分量' }
  const [laterEdit, , earlierEdit] = await db
    .insert(mealEdits)
    .values([
      { ...edit, status: 'running', createdAt: new Date('2026-12-09T08:00:00Z') },
      { ...edit, status: 'succeeded', deletedAt: archived.deletedAt },
      { ...edit, status: 'unchanged', createdAt: new Date('2026-12-09T07:00:00Z') },
    ])
    .returning()

  const update = { ...mealInput(userId), id: meal.id, mealDate: new Date('2026-12-11T10:00:00Z'), title: undefined }
  const updated = await upsert({ ...update, pendingStickerBoundsJson: { x: 0, y: 0, width: 1, height: 1 } })
  assert.equal(updated.mealLocalDate, input.mealLocalDate)
  assert.equal(updated.mealTimezone, input.mealTimezone)
  assert.deepEqual(updated.photoTakenAt, input.photoTakenAt)
  assert.equal(updated.title, meal.title)
  assert.equal(updated.currentSnapshotId, saved.id)
  assert.equal(updated.edible, meal.edible)
  assert.equal(updated.initialSummary, meal.initialSummary)
  assert.equal(updated.imageRecognitionStatus, meal.imageRecognitionStatus)
  assert.equal(updated.revision, 3)
  assert.equal(updated.syncSeq, 3)
  assert.equal(await repository.findMealNutritionContextForUser(otherUser, meal.id), null)
  const context = await repository.findMealNutritionContextForUser(userId, meal.id)
  assert.deepEqual(context, {
    meal: updated,
    images: [],
    nutritionAnalyses: [saved, version2, version3],
    edits: [earlierEdit, laterEdit],
  })
  await db.transaction((tx) => repository.softDeleteMealInTransaction(tx, { userId, mealId: meal.id }))
  assert.equal(await repository.findMealNutritionContextForUser(userId, meal.id), null)
  await assert.rejects(save(userId, meal.id), /食记无法保存初始识别结果/)
})

test('不可食用识别仅更新食记，越权写入不消耗序号', async (t) => {
  const userId = await createUser(t)
  const otherUser = await createUser(t)
  const original = await upsert(mealInput(userId))
  const save = (userId: string, mealId: string) =>
    db.transaction(async (tx) => {
      await lockUserForSync(tx, userId)
      return repository.saveInedibleRecognitionInTransaction(tx, { userId, mealId, title: '餐具' })
    })
  await assert.rejects(save(otherUser, original.id), /食记无法保存初始识别结果/)
  const meal = await save(userId, original.id)
  assert.equal(meal.title, '餐具')
  assert.equal(meal.initialSummary, null)
  assert.equal(meal.edible, false)
  assert.equal(meal.imageRecognitionStatus, 'succeeded')
  assert.equal(meal.currentSnapshotId, null)
  assert.equal(meal.revision, 2)
  assert.equal(meal.syncSeq, 2)
  assert.deepEqual(await repository.findMealNutritionContextForUser(userId, original.id), {
    meal,
    images: [],
    nutritionAnalyses: [],
    edits: [],
  })
  assert.equal((await upsert(mealInput(otherUser))).syncSeq, 1)
})
