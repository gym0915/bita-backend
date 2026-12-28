/**
 * [INPUT]: 使用 bita_test、pg-boss、API、Worker 和模型替身。
 * [OUTPUT]: 验证食记手动分量编辑的数值重算、未吃联动、幂等冲突、并发权限和语音重置链路。
 * [POS]: 覆盖 POST /api/v1/meals/:id/manual-edit 的端到端集成测试与增量同步校验。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { asc, eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueAiJob, enqueueRecipeGenerateJob, QUEUE_NAMES, startQueue } from '../db/queue.js'
import {
  aiJobs,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  promptInvocations,
  refreshSessions,
  users,
} from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { loadAiPrompts } from '../prompts/ai-prompts.js'
import { createMealRepository } from '../repositories/meal-repository.js'
import { lockUserForSync } from '../repositories/sync-account-lock.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { jobDetailResponseSchema, mealEditResultSchema } from '../schemas/jobs.js'
import {
  MEAL_NUTRITION_FORMAT_VERSION,
  type MealNutritionSnapshot,
  manualEditMealNutritionResponseSchema,
} from '../schemas/meal-nutrition.js'
import { syncPullResponseSchema } from '../schemas/sync.js'
import { createAiJobWorker } from '../services/ai-job-worker.js'
import { createMockAiGenerator } from '../services/mock-ai-generators.js'

type Account = { id: string; token: string; sessionId: string }
type App = ReturnType<typeof createApp>

const queueName = QUEUE_NAMES.MEAL_EDIT
const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 3600,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 2,
  mealJobMaxAttempts: 2,
}

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let boss: ReturnType<typeof createQueue>
let app: App
let prompts: Awaited<ReturnType<typeof loadAiPrompts>>
const accountIds: string[] = []

before(async () => {
  const url = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  database = createDatabase(url.href)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name').catch(() => {
    throw new Error('无法连接 bita_test，请检查测试数据库配置')
  })
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
  boss = createQueue(url.href)
  await startQueue(boss)
  prompts = await loadAiPrompts()
  app = createApp({
    db,
    settings,
    enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(boss, tx, payload),
    enqueueAiJob: (tx, payload) => enqueueAiJob(boss, tx, payload),
  })
})

afterEach(async () => {
  if (!accountIds.length) return
  await db.transaction(async (tx) => {
    const jobs = await tx.select({ id: aiJobs.id }).from(aiJobs).where(inArray(aiJobs.userId, accountIds))
    if (jobs.length) {
      const jobIds = sql.join(
        jobs.map(({ id }) => sql`${id}`),
        sql`, `,
      )
      await tx.execute(sql`DELETE FROM pgboss.job WHERE data->>'jobId' IN (${jobIds})`)
    }
    await tx.delete(promptInvocations).where(inArray(promptInvocations.userId, accountIds))
    await tx.delete(mealEdits).where(inArray(mealEdits.userId, accountIds))
    await tx.delete(mealNutritionAnalyses).where(inArray(mealNutritionAnalyses.userId, accountIds))
    await tx.delete(meals).where(inArray(meals.userId, accountIds))
    await tx.delete(aiJobs).where(inArray(aiJobs.userId, accountIds))
    await tx.delete(refreshSessions).where(inArray(refreshSessions.userId, accountIds))
    await tx.delete(users).where(inArray(users.id, accountIds))
  })
  accountIds.length = 0
})

after(async () => {
  try {
    await boss?.stop()
  } finally {
    await database?.pool.end()
  }
})

async function makeAccount(): Promise<Account> {
  const [{ id }] = await db.insert(users).values({ displayName: '食记手动编辑测试账号' }).returning({ id: users.id })
  accountIds.push(id)
  const [{ sessionId }] = await db
    .insert(refreshSessions)
    .values({
      userId: id,
      installationId: randomUUID(),
      refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
    })
    .returning({ sessionId: refreshSessions.id })
  return {
    id,
    sessionId,
    token: await createAccessTokens(settings.jwtSecret, settings.accessTokenTtl).sign(id, sessionId),
  }
}

function makeSnapshot(): MealNutritionSnapshot {
  return {
    name: '番茄炒蛋配酸奶',
    foods: [
      {
        id: randomUUID(),
        name: '番茄炒蛋',
        emoji: '🍳',
        quantityText: '1盘',
        estimatedGrams: 250,
        estimatedEatenGrams: 250,
        eaten: true,
        isDeleted: false,
        assumption: null,
        nutritionPer100g: { proteinG: 5.2, fatG: 6, carbsG: 2.8, fiberG: 0.4 },
        residualNutrition: { proteinG: 0, fatG: 5, carbsG: 2, fiberG: 0 },
        nutrition: { energyKcal: 215, proteinG: 13, fatG: 15, carbsG: 7, fiberG: 1 },
        ingredients: [
          {
            id: randomUUID(),
            name: '鸡蛋',
            emoji: '🥚',
            category: 'eggs',
            role: 'main',
            estimatedRetainedGrams: 100,
            estimatedEatenGrams: 100,
            eaten: true,
            isDeleted: false,
            assumption: null,
            nutritionPer100g: { proteinG: 12, fatG: 10, carbsG: 1, fiberG: 0 },
            nutrition: { energyKcal: 142, proteinG: 12, fatG: 10, carbsG: 1, fiberG: 0 },
          },
          {
            id: randomUUID(),
            name: '番茄',
            emoji: '🍅',
            category: 'vegetables',
            role: 'main',
            estimatedRetainedGrams: 100,
            estimatedEatenGrams: 100,
            eaten: true,
            isDeleted: false,
            assumption: null,
            nutritionPer100g: { proteinG: 1, fatG: 0, carbsG: 4, fiberG: 1 },
            nutrition: { energyKcal: 20, proteinG: 1, fatG: 0, carbsG: 4, fiberG: 1 },
          },
        ],
      },
      {
        id: randomUUID(),
        name: '无糖酸奶',
        emoji: '🥛',
        quantityText: '1杯',
        estimatedGrams: 200,
        estimatedEatenGrams: 200,
        eaten: true,
        isDeleted: false,
        assumption: null,
        nutritionPer100g: { proteinG: 3, fatG: 3, carbsG: 10, fiberG: 0, labelKcalPer100G: 80 },
        residualNutrition: { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 },
        nutrition: { energyKcal: 160, proteinG: 6, fatG: 6, carbsG: 20, fiberG: 0, labelKcalPer100G: 80 },
        ingredients: [],
      },
    ],
  }
}

async function makeMeal(user: Account, snapshot = makeSnapshot()) {
  return db.transaction(async (tx) => {
    await lockUserForSync(tx, user.id)
    const repository = createMealRepository(db)
    const meal = await repository.upsertMealInTransaction(tx, {
      id: randomUUID(),
      userId: user.id,
      mealDate: new Date(),
      sourceKind: 'image',
      title: null,
      recognitionInputRole: null,
      platingJson: null,
      pendingStickerBoundsJson: null,
    })
    return repository.saveInitialNutritionSnapshotInTransaction(tx, { userId: user.id, mealId: meal.id, snapshot })
  })
}

function request(account: Account, path: string, body?: unknown) {
  const headers = { Authorization: `Bearer ${account.token}` }
  return body === undefined
    ? app.request(path, { headers })
    : app.request(path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
}

async function manualEdit(account: Account, mealId: string, body: unknown) {
  return request(account, `/api/v1/meals/${mealId}/manual-edit`, body)
}

async function readManualEdit(response: Response) {
  assert.equal(response.status, 200)
  return manualEditMealNutritionResponseSchema.parse(await response.json())
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status)
  assert.equal(((await response.json()) as { code: string }).code, code)
}

async function getMeal(id: string) {
  const [meal] = await db.select().from(meals).where(eq(meals.id, id))
  return meal
}

function getSnapshots(mealId: string) {
  return db
    .select()
    .from(mealNutritionAnalyses)
    .where(eq(mealNutritionAnalyses.mealId, mealId))
    .orderBy(asc(mealNutritionAnalyses.version), asc(mealNutritionAnalyses.createdAt))
}

function getEdits(mealId: string) {
  return db.select().from(mealEdits).where(eq(mealEdits.mealId, mealId))
}

async function pull(account: Account, cursor: number) {
  const response = await request(account, `/api/v1/sync/pull?cursor=${cursor}`)
  assert.equal(response.status, 200)
  return syncPullResponseSchema.parse(await response.json())
}

async function readSyncedMeal(account: Account, cursor: number, id: string) {
  const { changes } = await pull(account, cursor)
  const change = changes.find(({ entityId }) => entityId === id)
  assert.ok(change?.entityType === 'meal' && change.data)
  return { data: change.data, revision: change.revision, syncSeq: change.syncSeq }
}

test('单食材调整克重生成 v2 快照，按每 100g 与残差重算并可通过 sync/pull 拉取', async () => {
  const user = await makeAccount()
  const { meal, snapshot: v1 } = await makeMeal(user)
  const [dish] = v1.snapshotJson.foods
  const [egg] = dish.ingredients
  const clientRequestId = randomUUID()

  const edited = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId,
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 50 }],
    }),
  )

  assert.equal(edited.mealId, meal.id)
  assert.equal(edited.unchanged, false)
  assert.equal(edited.revision, meal.revision + 1)
  assert.equal(edited.syncSeq, meal.syncSeq + 1)
  assert.deepEqual(
    [
      edited.analysis.version,
      edited.analysis.previousSnapshotId,
      edited.analysis.formatVersion,
      edited.analysis.provider,
      edited.analysis.modelName,
      edited.analysis.promptVersion,
    ],
    [2, v1.id, MEAL_NUTRITION_FORMAT_VERSION, 'manual', null, null],
  )
  assert.deepEqual(edited.analysis.totals, { energyKcal: 304, proteinG: 13, fatG: 16, carbsG: 26.5, fiberG: 1 })

  const [updatedDish] = edited.analysis.snapshot.foods
  const [updatedEgg, updatedTomato] = updatedDish.ingredients
  assert.equal(updatedDish.estimatedEatenGrams, 200)
  assert.deepEqual(updatedDish.nutrition, { energyKcal: 144, proteinG: 7, fatG: 10, carbsG: 6.5, fiberG: 1 })
  assert.equal(updatedEgg.estimatedEatenGrams, 50)
  assert.deepEqual(updatedEgg.nutrition, { energyKcal: 71, proteinG: 6, fatG: 5, carbsG: 0.5, fiberG: 0 })
  assert.equal(updatedTomato.estimatedEatenGrams, 100)

  const snapshots = await getSnapshots(meal.id)
  assert.equal(snapshots.length, 2)
  assert.equal(snapshots[1].sourceJobId, null)
  assert.equal(snapshots[1].clientRequestId, clientRequestId)
  assert.deepEqual(await getEdits(meal.id), [])

  const synced = await readSyncedMeal(user, meal.syncSeq, meal.id)
  assert.deepEqual(
    [synced.data.currentSnapshotId, synced.revision, synced.syncSeq],
    [edited.analysis.id, edited.revision, edited.syncSeq],
  )
  assert.equal(synced.data.nutritionAnalyses.length, 2)
  assert.deepEqual(synced.data.nutritionAnalyses[1], edited.analysis)
  assert.deepEqual(synced.data.edits, [])
})

test('单食材标为未吃保留原克重与营养，恢复食用后无损还原，传入 0 克自动归一化为未吃', async () => {
  const user = await makeAccount()
  const { meal, snapshot: v1 } = await makeMeal(user)
  const [dish] = v1.snapshotJson.foods
  const [egg] = dish.ingredients

  const uneaten = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: false }],
    }),
  )
  assert.equal(uneaten.unchanged, false)
  assert.equal(uneaten.analysis.version, 2)
  const [dishV2] = uneaten.analysis.snapshot.foods
  const [eggV2] = dishV2.ingredients
  assert.deepEqual([dishV2.eaten, dishV2.estimatedEatenGrams], [true, 150])
  assert.deepEqual(dishV2.nutrition, { energyKcal: 73, proteinG: 1, fatG: 5, carbsG: 6, fiberG: 1 })
  assert.deepEqual([eggV2.eaten, eggV2.estimatedEatenGrams], [false, 100])
  assert.deepEqual(eggV2.nutrition, egg.nutrition)
  assert.deepEqual(uneaten.analysis.totals, { energyKcal: 233, proteinG: 7, fatG: 11, carbsG: 26, fiberG: 1 })

  const restored = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: uneaten.analysis.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true }],
    }),
  )
  assert.equal(restored.unchanged, false)
  assert.equal(restored.analysis.version, 3)
  assert.deepEqual(restored.analysis.totals, { energyKcal: 375, proteinG: 19, fatG: 21, carbsG: 27, fiberG: 1 })
  assert.deepEqual(restored.analysis.snapshot, v1.snapshotJson)

  const zeroed = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: restored.analysis.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 0 }],
    }),
  )
  assert.equal(zeroed.analysis.version, 4)
  const [dishV4] = zeroed.analysis.snapshot.foods
  const [eggV4] = dishV4.ingredients
  assert.deepEqual([eggV4.eaten, eggV4.estimatedEatenGrams], [false, 0])
  assert.deepEqual(eggV4.nutrition, { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 })
  assert.equal(dishV4.estimatedEatenGrams, 150)
  assert.deepEqual(zeroed.analysis.totals, { energyKcal: 233, proteinG: 7, fatG: 11, carbsG: 26, fiberG: 1 })
})

test('同食物下所有食材均标未吃时自动联动整道菜未吃，恢复单项食材自动恢复整道菜', async () => {
  const user = await makeAccount()
  const { meal, snapshot: v1 } = await makeMeal(user)
  const [dish] = v1.snapshotJson.foods
  const [egg, tomato] = dish.ingredients

  const allUneaten = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [
        { foodId: dish.id, ingredientId: egg.id, eaten: false },
        { foodId: dish.id, ingredientId: tomato.id, eaten: false },
      ],
    }),
  )
  const [dishV2] = allUneaten.analysis.snapshot.foods
  const [eggV2, tomatoV2] = dishV2.ingredients
  assert.equal(dishV2.eaten, false)
  assert.equal(dishV2.estimatedEatenGrams, dish.estimatedEatenGrams)
  assert.deepEqual(dishV2.nutrition, dish.nutrition)
  assert.deepEqual([eggV2.eaten, eggV2.estimatedEatenGrams], [false, 100])
  assert.deepEqual(eggV2.nutrition, egg.nutrition)
  assert.deepEqual([tomatoV2.eaten, tomatoV2.estimatedEatenGrams], [false, 100])
  assert.deepEqual(tomatoV2.nutrition, tomato.nutrition)
  assert.deepEqual(allUneaten.analysis.totals, { energyKcal: 160, proteinG: 6, fatG: 6, carbsG: 20, fiberG: 0 })

  const partialRestore = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: allUneaten.analysis.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true }],
    }),
  )
  const [dishV3] = partialRestore.analysis.snapshot.foods
  const [eggV3, tomatoV3] = dishV3.ingredients
  assert.deepEqual([dishV3.eaten, dishV3.estimatedEatenGrams], [true, 150])
  assert.deepEqual([eggV3.eaten, tomatoV3.eaten], [true, false])
  assert.deepEqual(dishV3.nutrition, { energyKcal: 195, proteinG: 12, fatG: 15, carbsG: 3, fiberG: 0 })
  assert.deepEqual(partialRestore.analysis.totals, { energyKcal: 355, proteinG: 18, fatG: 21, carbsG: 23, fiberG: 0 })
})

test('整道菜级标未吃与改克重同时覆盖多食材菜品和无食材包装食品', async () => {
  const user = await makeAccount()
  const { meal, snapshot: v1 } = await makeMeal(user)
  const [dish, yogurt] = v1.snapshotJson.foods

  const dishUneaten = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: null, eaten: false }],
    }),
  )
  const [dishV2] = dishUneaten.analysis.snapshot.foods
  assert.deepEqual([dishV2.eaten, dishV2.estimatedEatenGrams], [false, 250])
  assert.deepEqual(dishV2.nutrition, dish.nutrition)
  assert.deepEqual(
    dishV2.ingredients.map((item) => [item.eaten, item.estimatedEatenGrams]),
    [
      [true, 100],
      [true, 100],
    ],
  )
  assert.deepEqual(dishUneaten.analysis.totals, { energyKcal: 160, proteinG: 6, fatG: 6, carbsG: 20, fiberG: 0 })

  const scaled = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: dishUneaten.analysis.id,
      edits: [
        { foodId: dish.id, eaten: true, estimatedEatenGrams: 125 },
        { foodId: yogurt.id, eaten: true, estimatedEatenGrams: 150 },
      ],
    }),
  )
  const [dishV3, yogurtV3] = scaled.analysis.snapshot.foods
  assert.deepEqual([dishV3.eaten, dishV3.estimatedEatenGrams], [true, 125])
  assert.deepEqual(
    dishV3.ingredients.map((item) => item.estimatedEatenGrams),
    [50, 50],
  )
  assert.deepEqual(dishV3.residualNutrition, { proteinG: 0, fatG: 2.5, carbsG: 1, fiberG: 0 })
  assert.deepEqual(dishV3.nutrition, { energyKcal: 107.5, proteinG: 6.5, fatG: 7.5, carbsG: 3.5, fiberG: 0.5 })
  assert.deepEqual([yogurtV3.eaten, yogurtV3.estimatedEatenGrams], [true, 150])
  assert.deepEqual(yogurtV3.nutrition, {
    energyKcal: 120,
    proteinG: 4.5,
    fatG: 4.5,
    carbsG: 15,
    fiberG: 0,
    labelKcalPer100G: 80,
  })
  assert.deepEqual(scaled.analysis.totals, { energyKcal: 227.5, proteinG: 11, fatG: 12, carbsG: 18.5, fiberG: 0.5 })

  const yogurtUneaten = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: scaled.analysis.id,
      edits: [{ foodId: yogurt.id, eaten: false }],
    }),
  )
  const [, yogurtV4] = yogurtUneaten.analysis.snapshot.foods
  assert.deepEqual([yogurtV4.eaten, yogurtV4.estimatedEatenGrams], [false, 150])
  assert.deepEqual(yogurtV4.nutrition, yogurtV3.nutrition)
  assert.deepEqual(yogurtUneaten.analysis.totals, {
    energyKcal: 107.5,
    proteinG: 6.5,
    fatG: 7.5,
    carbsG: 3.5,
    fiberG: 0.5,
  })

  const emptyMeal = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: yogurtUneaten.analysis.id,
      edits: [{ foodId: dish.id, eaten: false }],
    }),
  )
  assert.deepEqual(emptyMeal.analysis.totals, { energyKcal: 0, proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 })
})

test('相同 clientRequestId 幂等重放不建新版本，复用冲突返回 409，无变化短路不发号', async () => {
  const user = await makeAccount()
  const { meal, snapshot: v1 } = await makeMeal(user)
  const other = await makeMeal(user)
  const [dish] = v1.snapshotJson.foods
  const [egg] = dish.ingredients

  const noop = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 100 }],
    }),
  )
  assert.deepEqual(
    [noop.unchanged, noop.revision, noop.syncSeq, noop.analysis.id, noop.analysis.version],
    [true, meal.revision, meal.syncSeq, v1.id, 1],
  )
  assert.equal((await getSnapshots(meal.id)).length, 1)
  assert.deepEqual((await pull(user, other.meal.syncSeq)).changes, [])

  const clientRequestId = randomUUID()
  const payload = {
    clientRequestId,
    baseSnapshotId: v1.id,
    edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 50 }],
  }
  const [first, concurrentReplay] = await Promise.all([
    manualEdit(user, meal.id, payload).then(readManualEdit),
    manualEdit(user, meal.id.toUpperCase(), {
      ...payload,
      clientRequestId: clientRequestId.toUpperCase(),
      baseSnapshotId: v1.id.toUpperCase(),
    }).then(readManualEdit),
  ])
  assert.deepEqual(concurrentReplay, first)
  assert.equal(first.unchanged, false)
  assert.equal(first.analysis.version, 2)

  const sequentialReplay = await readManualEdit(await manualEdit(user, meal.id, payload))
  assert.deepEqual(sequentialReplay, first)
  assert.equal((await getSnapshots(meal.id)).length, 2)

  await expectError(
    await manualEdit(user, other.meal.id, {
      clientRequestId,
      baseSnapshotId: other.snapshot.id,
      edits: [{ foodId: other.snapshot.snapshotJson.foods[0].id, eaten: false }],
    }),
    409,
    'IDEMPOTENCY_CONFLICT',
  )
  await expectError(
    await manualEdit(user, meal.id, {
      clientRequestId,
      baseSnapshotId: first.analysis.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 80 }],
    }),
    409,
    'IDEMPOTENCY_CONFLICT',
  )
})

test('并发快照冲突、在途语音任务互斥、参数与目标校验、跨账号隔离和失效会话保护', async () => {
  const user = await makeAccount()
  const stranger = await makeAccount()
  const snapshot = makeSnapshot()
  const deletedFoodId = randomUUID()
  const deletedIngredientId = randomUUID()
  snapshot.foods[0].ingredients.push({
    ...snapshot.foods[0].ingredients[1],
    id: deletedIngredientId,
    name: '已删香菜',
    isDeleted: true,
  })
  snapshot.foods.push({
    ...snapshot.foods[1],
    id: deletedFoodId,
    name: '已删甜点',
    isDeleted: true,
  })
  const { meal, snapshot: v1 } = await makeMeal(user, snapshot)
  const [dish] = v1.snapshotJson.foods
  const [egg] = dish.ingredients
  const validEdit = { foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 60 }

  await expectError(
    await manualEdit(user, 'not-a-uuid', {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [validEdit],
    }),
    400,
    'VALIDATION_ERROR',
  )
  for (const invalidBody of [
    null,
    { clientRequestId: randomUUID(), baseSnapshotId: v1.id, edits: [] },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: Array.from({ length: 33 }, () => ({ foodId: randomUUID(), eaten: false })),
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ ...validEdit, estimatedEatenGrams: -1 }],
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ ...validEdit, estimatedEatenGrams: 50001 }],
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [validEdit, { ...validEdit, estimatedEatenGrams: 70 }],
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [
        { foodId: dish.id, eaten: false },
        { foodId: dish.id, ingredientId: null, eaten: true },
      ],
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: randomUUID(), eaten: false }],
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: deletedFoodId, eaten: false }],
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: randomUUID(), eaten: false }],
    },
    {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: deletedIngredientId, eaten: false }],
    },
  ]) {
    await expectError(await manualEdit(user, meal.id, invalidBody), 400, 'VALIDATION_ERROR')
  }

  await expectError(
    await app.request(`/api/v1/meals/${meal.id}/manual-edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientRequestId: randomUUID(), baseSnapshotId: v1.id, edits: [validEdit] }),
    }),
    401,
    'TOKEN_MISSING',
  )
  await expectError(
    await manualEdit(stranger, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [validEdit],
    }),
    404,
    'MEAL_NOT_FOUND',
  )
  await expectError(
    await manualEdit(user, randomUUID(), {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [validEdit],
    }),
    404,
    'MEAL_NOT_FOUND',
  )

  const competing = await Promise.all([
    manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 50 }],
    }),
    manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 80 }],
    }),
  ])
  competing.sort((left, right) => left.status - right.status)
  const winner = await readManualEdit(competing[0])
  await expectError(competing[1], 409, 'MEAL_SNAPSHOT_CONFLICT')

  await expectError(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [validEdit],
    }),
    409,
    'MEAL_SNAPSHOT_CONFLICT',
  )

  const voiceResponse = await request(user, '/api/v1/jobs/meal-edit', {
    mealId: meal.id,
    baseSnapshotId: winner.analysis.id,
    message: '番茄炒蛋少吃一半',
    clientRequestId: randomUUID(),
  })
  assert.equal(voiceResponse.status, 202)
  await expectError(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: winner.analysis.id,
      edits: [validEdit],
    }),
    409,
    'MEAL_EDIT_IN_PROGRESS',
  )

  const withoutSnapshot = await makeMeal(user)
  await db.update(meals).set({ currentSnapshotId: null }).where(eq(meals.id, withoutSnapshot.meal.id))
  await expectError(
    await manualEdit(user, withoutSnapshot.meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: withoutSnapshot.snapshot.id,
      edits: [{ foodId: withoutSnapshot.snapshot.snapshotJson.foods[0].id, eaten: false }],
    }),
    409,
    'MEAL_NO_NUTRITION_SNAPSHOT',
  )

  await db.update(meals).set({ deletedAt: new Date() }).where(eq(meals.id, withoutSnapshot.meal.id))
  await expectError(
    await manualEdit(user, withoutSnapshot.meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: withoutSnapshot.snapshot.id,
      edits: [{ foodId: withoutSnapshot.snapshot.snapshotJson.foods[0].id, eaten: false }],
    }),
    404,
    'MEAL_NOT_FOUND',
  )

  await db
    .update(refreshSessions)
    .set({ revokedAt: new Date(), revokedReason: 'takeover' })
    .where(eq(refreshSessions.id, user.sessionId))
  await expectError(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: winner.analysis.id,
      edits: [validEdit],
    }),
    401,
    'SESSION_REVOKED',
  )
})

test('手动编辑生成 v2 后叠加语音修改生成 v3，再重置一键回退至 v1', async () => {
  const user = await makeAccount()
  const { meal, snapshot: v1 } = await makeMeal(user)
  const [dish] = v1.snapshotJson.foods
  const [egg] = dish.ingredients

  const v2 = await readManualEdit(
    await manualEdit(user, meal.id, {
      clientRequestId: randomUUID(),
      baseSnapshotId: v1.id,
      edits: [{ foodId: dish.id, ingredientId: egg.id, eaten: true, estimatedEatenGrams: 50 }],
    }),
  )
  assert.equal(v2.analysis.version, 2)
  assert.equal(v2.analysis.provider, 'manual')

  const submitted = await request(user, '/api/v1/jobs/meal-edit', {
    mealId: meal.id,
    baseSnapshotId: v2.analysis.id,
    message: '番茄炒蛋只吃了一半',
    clientRequestId: randomUUID(),
  })
  assert.equal(submitted.status, 202)
  const { job } = jobDetailResponseSchema.parse(await submitted.json())

  const worker = createAiJobWorker(createWorkerJobRepository(db), createMockAiGenerator(), prompts)
  await worker.processJob(job.id, queueName, 1)

  const jobDetailResponse = await request(user, `/api/v1/jobs/${job.id}`)
  assert.equal(jobDetailResponse.status, 200)
  const jobDetail = jobDetailResponseSchema.parse(await jobDetailResponse.json())
  assert.equal(jobDetail.job.status, 'succeeded')
  const voiceResult = mealEditResultSchema.parse(jobDetail.result)
  assert.equal(voiceResult.editStatus, 'succeeded')
  assert.equal(voiceResult.baseSnapshotId, v2.analysis.id)
  assert.ok(voiceResult.resultSnapshotId)

  const snapshotsAfterVoice = await getSnapshots(meal.id)
  assert.equal(snapshotsAfterVoice.length, 3)
  const [savedV1, savedV2, savedV3] = snapshotsAfterVoice
  assert.deepEqual(
    [
      savedV1.id,
      savedV2.id,
      savedV3.id,
      savedV3.version,
      savedV3.previousSnapshotId,
      savedV3.sourceJobId,
      savedV3.provider,
      savedV3.clientRequestId,
    ],
    [v1.id, v2.analysis.id, voiceResult.resultSnapshotId, 3, v2.analysis.id, job.id, 'mock', null],
  )
  assert.deepEqual(
    [savedV3.energyKcal, savedV3.proteinG, savedV3.fatG, savedV3.carbsG, savedV3.fiberG],
    [232, 9.5, 11, 23.25, 0.5],
  )

  const mealAfterV3 = await getMeal(meal.id)
  assert.equal(mealAfterV3.currentSnapshotId, savedV3.id)

  const syncedBeforeReset = await readSyncedMeal(user, meal.syncSeq, meal.id)
  assert.equal(syncedBeforeReset.data.currentSnapshotId, savedV3.id)
  assert.deepEqual(
    syncedBeforeReset.data.nutritionAnalyses.map(({ id, version, provider }) => [id, version, provider]),
    [
      [savedV1.id, 1, null],
      [savedV2.id, 2, 'manual'],
      [savedV3.id, 3, 'mock'],
    ],
  )
  assert.equal(syncedBeforeReset.data.edits.length, 1)

  const resetResponse = await request(user, `/api/v1/meals/${meal.id}/reset`, {})
  assert.equal(resetResponse.status, 200)
  assert.deepEqual(await resetResponse.json(), {
    mealId: meal.id,
    currentSnapshotId: v1.id,
    title: v1.snapshotJson.name,
    revision: mealAfterV3.revision + 1,
    syncSeq: mealAfterV3.syncSeq + 1,
    reset: true,
  })

  const snapshotsAfterReset = await getSnapshots(meal.id)
  assert.equal(snapshotsAfterReset[0].deletedAt, null)
  assert.ok(snapshotsAfterReset[1].deletedAt)
  assert.ok(snapshotsAfterReset[2].deletedAt)
  const editsAfterReset = await getEdits(meal.id)
  assert.equal(editsAfterReset.length, 1)
  assert.ok(editsAfterReset[0].deletedAt)

  const syncedAfterReset = await readSyncedMeal(user, mealAfterV3.syncSeq, meal.id)
  assert.deepEqual(
    [
      syncedAfterReset.data.currentSnapshotId,
      syncedAfterReset.data.nutritionAnalyses.map(({ id }) => id),
      syncedAfterReset.data.edits,
    ],
    [v1.id, [v1.id], []],
  )
})
