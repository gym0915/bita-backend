/**
 * [INPUT]: 使用同步 HTTP 测试夹具、bita_test 和同步响应契约。
 * [OUTPUT]: 验证大账号分页、历史墓碑过滤、账号隔离及交错写入后的恢复完整性。
 * [POS]: 从实际 HTTP 响应恢复本地实体集合，并与数据库活跃集合核对。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { meals, recipes, users } from '../db/schema.js'
import {
  syncBootstrapResponseSchema,
  syncMealBackfillResponseSchema,
  syncRecipeBackfillResponseSchema,
} from '../schemas/sync.js'
import { app, createAccount, db, payload, pull, push, readResponse, remove, upsert } from './sync-test-fixtures.js'

const root = '/api/v1/sync'
const localDate = '2026-12-14'
const coldDate = '2026-12-01'
const olderDate = '2026-11-25'
const hotDate = '2026-12-08'

type Account = Awaited<ReturnType<typeof createAccount>>
type Query = Record<string, string | number>
type Entity = { entityId: string; revision: number; syncSeq: number; deletedAt: string | null }

function request(account: Account | undefined, path: string, query: Query = {}) {
  const search = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]))
  return app.request(`${root}${path}?${search}`, {
    headers: account ? { Authorization: `Bearer ${account.token}` } : {},
  })
}

async function bootstrap(account: Account, query: Query = {}) {
  return readResponse(await request(account, '/bootstrap', { localDate, ...query }), syncBootstrapResponseSchema)
}

async function mealPage(account: Account, snapshotSyncSeq: number, query: Query) {
  return readResponse(
    await request(account, '/backfill/meals', { snapshotSyncSeq, ...query }),
    syncMealBackfillResponseSchema,
  )
}

async function recipePage(account: Account, snapshotSyncSeq: number, query: Query) {
  return readResponse(
    await request(account, '/backfill/recipes', { snapshotSyncSeq, ...query }),
    syncRecipeBackfillResponseSchema,
  )
}

async function seed(account: Account, size: number, tombstones = false) {
  const recipeRows = Array.from({ length: size }, (_, index) => ({
    id: randomUUID(),
    userId: account.id,
    title: payload.name,
    contentJson: payload,
    syncSeq: index * 2 + 1,
    updatedAt: sql`'2026-12-14T08:00:00Z'::timestamptz + ${Math.floor(index / 2)} * interval '1 microsecond'`,
    deletedAt: tombstones && index === 0 ? new Date(localDate) : null,
  }))
  const mealRows = Array.from({ length: size }, (_, index) => {
    const mealLocalDate = index === size - 1 ? hotDate : index >= 31 ? coldDate : olderDate
    return {
      id: randomUUID(),
      userId: account.id,
      mealLocalDate,
      mealTimezone: 'UTC',
      mealDate: sql`${mealLocalDate}::date::timestamp AT TIME ZONE 'UTC' + ${Math.floor(index / 2)} * interval '1 microsecond'`,
      sourceKind: 'image' as const,
      syncSeq: index * 2 + 2,
      deletedAt: tombstones && index === 0 ? new Date(localDate) : null,
    }
  })
  await db.transaction(async (tx) => {
    await tx.insert(recipes).values(recipeRows)
    await tx.insert(meals).values(mealRows)
    await tx
      .update(users)
      .set({ lastSyncSeq: size * 2 })
      .where(eq(users.id, account.id))
  })
  return { recipeRows, mealRows }
}

function activeIds(records: Entity[]) {
  return records
    .filter(({ deletedAt }) => deletedAt === null)
    .map(({ entityId }) => entityId)
    .sort()
}

test('增量拉取按账号序号分两页返回 250 条变更', async (t) => {
  const account = await createAccount(t)
  const { recipeRows, mealRows } = await seed(account, 125)
  const first = await pull(account, '?limit=200')
  const second = await pull(account, `?limit=200&cursor=${first.nextCursor}`)

  assert.deepEqual([first.hasMore, first.nextCursor, second.hasMore, second.nextCursor], [true, 200, false, 250])
  assert.deepEqual(
    [...first.changes, ...second.changes].map(({ entityId, entityType, syncSeq }) => ({
      entityId,
      entityType,
      syncSeq,
    })),
    recipeRows.flatMap((recipe, index) => [
      { entityId: recipe.id, entityType: 'recipe', syncSeq: recipe.syncSeq },
      { entityId: mealRows[index].id, entityType: 'meal', syncSeq: mealRows[index].syncSeq },
    ]),
  )
})

test('首屏和历史回填按游标恢复全部活跃记录，日期直达返回完整区间', async (t) => {
  const account = await createAccount(t)
  const other = await createAccount(t)
  const { recipeRows, mealRows } = await seed(account, 256, true)
  await seed(other, 32)
  const initial = await bootstrap(account)
  const { snapshotSyncSeq } = initial
  assert.equal(snapshotSyncSeq, 512)
  assert.deepEqual(initial.mealDates, [hotDate, coldDate, olderDate])
  assert.deepEqual(
    initial.meals.map(({ entityId }) => entityId),
    [mealRows.at(-1)?.id],
  )
  assert.equal(initial.recipes.length, 30)
  assert.equal(initial.mealsBackfill.hasMore, true)
  assert.equal(initial.recipesBackfill.hasMore, true)
  assert.deepEqual(await bootstrap(other, { localDate: '2026-12-31' }).then((result) => result.mealsBackfill), {
    hasMore: true,
    nextCursor: { beforeLocalDate: '2026-12-25' },
  })

  const restoredMeals = [...initial.meals]
  let mealCursor = initial.mealsBackfill.nextCursor
  for (let page = 0; mealCursor !== null; page++) {
    assert.ok(page < 10, '食记游标必须前进')
    const result = await mealPage(account, snapshotSyncSeq, { ...mealCursor, limit: 37 })
    restoredMeals.push(...result.meals)
    assert.equal(result.hasMore, result.nextCursor !== null)
    mealCursor = result.nextCursor
  }

  const restoredRecipes = [...initial.recipes]
  let recipeCursor = initial.recipesBackfill.nextCursor
  for (let page = 0; recipeCursor !== null; page++) {
    assert.ok(page < 10, '食谱游标必须前进')
    const result = await recipePage(account, snapshotSyncSeq, { ...recipeCursor, limit: 41 })
    restoredRecipes.push(...result.recipes)
    assert.equal(result.hasMore, result.nextCursor !== null)
    recipeCursor = result.nextCursor
  }

  const expectedRecipes = recipeRows
    .filter(({ deletedAt }) => deletedAt === null)
    .sort((a, b) => Math.floor((b.syncSeq - 1) / 4) - Math.floor((a.syncSeq - 1) / 4) || b.id.localeCompare(a.id))
  const expectedMeals = mealRows
    .filter(({ deletedAt }) => deletedAt === null)
    .sort(
      (a, b) =>
        b.mealLocalDate.localeCompare(a.mealLocalDate) ||
        Math.floor((b.syncSeq - 2) / 4) - Math.floor((a.syncSeq - 2) / 4) ||
        b.id.localeCompare(a.id),
    )
  assert.deepEqual(
    restoredRecipes.map(({ entityId }) => entityId),
    expectedRecipes.map(({ id }) => id),
  )
  assert.deepEqual(
    restoredMeals.map(({ entityId }) => entityId),
    expectedMeals.map(({ id }) => id),
  )

  const range = await mealPage(account, snapshotSyncSeq, { fromDate: coldDate, toDate: coldDate })
  assert.ok(range.meals.length > 200)
  assert.deepEqual(range, {
    meals: restoredMeals.filter(({ data }) => data?.mealLocalDate === coldDate),
    hasMore: false,
    nextCursor: null,
  })
  assert.deepEqual(
    (await mealPage(account, snapshotSyncSeq, { beforeLocalDate: coldDate })).meals,
    restoredMeals.filter(({ data }) => data?.mealLocalDate === olderDate),
  )
  assert.deepEqual((await recipePage(account, snapshotSyncSeq, {})).recipes, restoredRecipes.slice(0, 50))
  assert.deepEqual(await recipePage(account, 0, {}), { recipes: [], hasMore: false, nextCursor: null })
})

test('恢复接口检查鉴权、整数边界、真实日期及游标组合', async (t) => {
  const account = await createAccount(t)
  const id = randomUUID()
  const time = '2026-12-01T00:00:00.000Z'
  for (const path of ['/bootstrap', '/backfill/meals', '/backfill/recipes']) {
    assert.equal((await request(undefined, path)).status, 401, path)
  }
  const invalidQueries: [string, Query][] = [
    ['/bootstrap', {}],
    ['/bootstrap', { localDate: '2026-02-30' }],
    ['/bootstrap', { localDate, mealDays: 0 }],
    ['/bootstrap', { localDate, mealDays: 32 }],
    ['/bootstrap', { localDate, recipeLimit: 1.5 }],
    ['/bootstrap', { localDate, recipeLimit: 101 }],
    ['/backfill/meals', { beforeLocalDate: localDate }],
    ['/backfill/meals', { snapshotSyncSeq: 0 }],
    ['/backfill/meals', { snapshotSyncSeq: 0, fromDate: localDate }],
    ['/backfill/meals', { snapshotSyncSeq: 0, fromDate: localDate, toDate: coldDate }],
    ['/backfill/meals', { snapshotSyncSeq: 0, fromDate: '2026-01-01', toDate: '2026-03-05' }],
    ['/backfill/meals', { snapshotSyncSeq: 0, fromDate: coldDate, toDate: localDate, beforeLocalDate: localDate }],
    ['/backfill/meals', { snapshotSyncSeq: 0, beforeLocalDate: localDate, beforeMealDate: time }],
    ['/backfill/meals', { snapshotSyncSeq: 0, beforeLocalDate: localDate, beforeId: id }],
    ['/backfill/meals', { snapshotSyncSeq: 0, beforeLocalDate: localDate, limit: 201 }],
    ['/backfill/recipes', {}],
    ['/backfill/recipes', { snapshotSyncSeq: -1 }],
    ['/backfill/recipes', { snapshotSyncSeq: '9007199254740992' }],
    ['/backfill/recipes', { snapshotSyncSeq: 0, beforeUpdatedAt: time }],
    ['/backfill/recipes', { snapshotSyncSeq: 0, beforeId: id }],
    ['/backfill/recipes', { snapshotSyncSeq: 0, beforeUpdatedAt: time, beforeId: 'invalid' }],
    ['/backfill/recipes', { snapshotSyncSeq: 0, limit: 0 }],
  ]
  for (const [path, query] of invalidQueries) {
    const response = await request(account, path, query)
    assert.equal(response.status, 400, JSON.stringify({ path, query }))
    assert.equal((await response.json()).code, 'VALIDATION_ERROR')
  }
  assert.deepEqual(await mealPage(account, 0, { fromDate: '2026-01-01', toDate: '2026-03-04' }), {
    meals: [],
    hasMore: false,
    nextCursor: null,
  })
  assert.deepEqual(await bootstrap(account), {
    snapshotSyncSeq: 0,
    mealDates: [],
    meals: [],
    recipes: [],
    mealsBackfill: { hasMore: false, nextCursor: null },
    recipesBackfill: { hasMore: false, nextCursor: null },
  })
})

test('引导与回填之间写入两类实体，增量补齐新建和修改并保留墓碑版本', async (t) => {
  const account = await createAccount(t)
  const { recipeRows, mealRows } = await seed(account, 6, true)
  const initial = await bootstrap(account, { recipeLimit: 2 })
  const { snapshotSyncSeq } = initial
  assert.ok(initial.mealsBackfill.nextCursor)
  assert.ok(initial.recipesBackfill.nextCursor)
  const earlyMeals = await mealPage(account, snapshotSyncSeq, { ...initial.mealsBackfill.nextCursor, limit: 1 })
  const earlyRecipes = await recipePage(account, snapshotSyncSeq, { ...initial.recipesBackfill.nextCursor, limit: 1 })
  assert.ok(earlyMeals.nextCursor)
  assert.ok(earlyRecipes.nextCursor)

  const deletedMeal = initial.meals[0]
  const deletedRecipe = initial.recipes[0]
  const editedMeal = earlyMeals.meals[0]
  const editedRecipe = earlyRecipes.recipes[0]
  const newMealId = randomUUID()
  const newRecipe = upsert()
  const mealBody = { mealDate: '2026-12-15T12:00:00Z', sourceKind: 'image' as const, images: [] }
  const results = await push(
    account,
    newRecipe,
    upsert({ entityId: editedRecipe.entityId, baseRevision: 1, payload: { ...payload, name: '更新食谱' } }),
    remove(deletedRecipe.entityId, 1),
    remove(recipeRows[1].id, 1),
    {
      clientMutationId: randomUUID(),
      entityType: 'meal',
      operation: 'upsert',
      entityId: newMealId,
      baseRevision: 0,
      payload: mealBody,
    },
    {
      clientMutationId: randomUUID(),
      entityType: 'meal',
      operation: 'upsert',
      entityId: editedMeal.entityId,
      baseRevision: 1,
      payload: { ...mealBody, title: '更新食记' },
    },
    {
      clientMutationId: randomUUID(),
      entityType: 'meal',
      operation: 'delete',
      entityId: deletedMeal.entityId,
      baseRevision: 1,
    },
    {
      clientMutationId: randomUUID(),
      entityType: 'meal',
      operation: 'delete',
      entityId: mealRows[1].id,
      baseRevision: 1,
    },
  )
  assert.ok(results.every(({ status }) => status === 'applied'))

  const delta = await pull(account, `?cursor=${snapshotSyncSeq}`)
  assert.equal(delta.changes.length, results.length)
  const remainingMeals = await mealPage(account, snapshotSyncSeq, earlyMeals.nextCursor)
  const remainingRecipes = await recipePage(account, snapshotSyncSeq, earlyRecipes.nextCursor)
  assert.equal(remainingMeals.hasMore || remainingRecipes.hasMore, false)
  const lateRecords = [...remainingMeals.meals, ...remainingRecipes.recipes]
  assert.ok(lateRecords.every(({ deletedAt, syncSeq }) => deletedAt === null && syncSeq <= snapshotSyncSeq))
  const changedIds = new Set(delta.changes.map(({ entityId }) => entityId))
  assert.ok(lateRecords.every(({ entityId }) => !changedIds.has(entityId)))

  const restored = new Map<string, Entity>()
  function apply(records: Entity[]) {
    for (const record of records) {
      if ((restored.get(record.entityId)?.revision ?? 0) < record.revision) restored.set(record.entityId, record)
    }
  }
  apply([...initial.meals, ...initial.recipes])
  apply(delta.changes.map(({ entityType: _, ...record }) => record))
  apply([...earlyMeals.meals, ...earlyRecipes.recipes, ...lateRecords])

  const activeMeals = await db
    .select({ id: meals.id })
    .from(meals)
    .where(and(eq(meals.userId, account.id), isNull(meals.deletedAt)))
  const activeRecipes = await db
    .select({ id: recipes.id })
    .from(recipes)
    .where(and(eq(recipes.userId, account.id), isNull(recipes.deletedAt)))
  assert.deepEqual(activeIds([...restored.values()]), [...activeMeals, ...activeRecipes].map(({ id }) => id).sort())
  assert.equal(restored.has(recipeRows[0].id) || restored.has(mealRows[0].id), false)
  const current = await pull(account)
  for (const { entityType: _, ...record } of current.changes) {
    if (!record.deletedAt || changedIds.has(record.entityId)) assert.deepEqual(restored.get(record.entityId), record)
  }
})
