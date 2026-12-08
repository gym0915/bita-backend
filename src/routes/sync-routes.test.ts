/**
 * [INPUT]: 使用 Hono 应用、bita_test、会话令牌和 Worker 仓储。
 * [OUTPUT]: 验证推送、幂等、冲突、墓碑、分页和账号隔离。
 * [POS]: 对照响应契约与数据库状态验证同步 HTTP 接口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test, type TestContext } from 'node:test'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { z, ZodType } from 'zod'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { aiJobs, recipes, refreshSessions, syncMutations, users } from '../db/schema.js'
import { errors } from '../lib/errors.js'
import { createAccessTokens } from '../lib/jwt.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { syncPullResponseSchema, syncPushResponseSchema, type syncMutationSchema } from '../schemas/sync.js'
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
type Upsert = Extract<Mutation, { operation: 'upsert' }>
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
    db, settings,
    async enqueueRecipeJob() { throw new Error('同步测试直接调用 Worker 仓储') },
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
      await tx.delete(recipes).where(eq(recipes.userId, id))
      await tx.delete(aiJobs).where(eq(aiJobs.userId, id))
      await tx.delete(refreshSessions).where(eq(refreshSessions.userId, id))
      await tx.delete(users).where(eq(users.id, id))
    })
  })
  const [{ sessionId }] = await db.insert(refreshSessions).values({
    userId: id,
    installationId: randomUUID(),
    refreshTokenHash: randomUUID(),
    expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
  }).returning({ sessionId: refreshSessions.id })
  return { id, sessionId, token: await accessTokens.sign(id, sessionId) }
}

function upsert(overrides: Partial<Upsert> = {}): Upsert {
  return {
    clientMutationId: randomUUID(), entityType: 'recipe', entityId: randomUUID(),
    operation: 'upsert', baseRevision: 0, payload, ...overrides,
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
  assert.equal((await pull(account)).changes[0].plateSeedId, null)

  const editedPayload = { ...payload, name: '更新菜名' }
  const plateSeedId = randomUUID()
  const edit = upsert({ entityId: create.entityId, baseRevision: 1, plateSeedId, payload: editedPayload })
  assert.deepEqual(await push(account, edit), [applied(edit, 2, 2)])
  const page = await pull(account, '?cursor=0')
  const { recipeRows: [stored] } = await syncState(account.id)
  assert.equal(stored.title, editedPayload.name)
  assert.deepEqual(page, {
    changes: [{
      entityType: 'recipe', entityId: create.entityId, revision: 2, syncSeq: 2,
      updatedAt: stored.updatedAt.toISOString(), deletedAt: null, plateSeedId, data: editedPayload,
    }],
    nextCursor: 2, hasMore: false,
  })

  await push(account, upsert({ entityId: create.entityId, baseRevision: 2, payload: editedPayload }))
  assert.equal((await pull(account, '?cursor=2')).changes[0].plateSeedId, plateSeedId)
  await push(account, upsert({ entityId: create.entityId, baseRevision: 3, plateSeedId: null }))
  assert.equal((await pull(account, '?cursor=3')).changes[0].plateSeedId, null)
})

test('结构校验覆盖整批，合法批次按顺序独立提交并返回结果', async (t) => {
  const account = await createAccount(t)
  const first = upsert()
  const empty = await syncState(account.id)
  const log = t.mock.method(console, 'log', () => {})
  await expectError(await post(account, '{'), 'VALIDATION_ERROR', '请求体必须是 JSON 对象')
  await expectError(await post(account, JSON.stringify({ mutations: [first, { ...first, entityId: 'invalid' }] })),
    'VALIDATION_ERROR', 'entityId 必须是有效的 UUID')
  await expectError(await get(account, '?cursor=private-value'), 'VALIDATION_ERROR', 'cursor 必须是非负安全整数')
  assert.equal(log.mock.callCount(), 3)
  for (const [index, method, path] of [[0, 'POST', pushPath], [1, 'POST', pushPath], [2, 'GET', pullPath]] as const) {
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
    { ...identity(stale), status: 'conflict', serverRecord: {
      revision: 2, syncSeq: 2, updatedAt: recipeRows[0].updatedAt.toISOString(),
      deletedAt: null, plateSeedId: null, data: editedPayload,
    } },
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
  const { changes: [latest] } = await pull(account)
  const expectedActive = {
    revision: 2, syncSeq: 2, updatedAt: latest.updatedAt, deletedAt: null, plateSeedId, data: editedPayload,
  }
  assert.deepEqual(latest, { entityType: 'recipe', entityId, ...expectedActive })
  const stale = remove(entityId, 1)
  const activeState = await syncState(account.id)
  assert.deepEqual(await push(account, stale), [{ ...identity(stale), status: 'conflict', serverRecord: expectedActive }])
  assert.deepEqual(await syncState(account.id), activeState)

  const deletion = remove(entityId, 2)
  assert.deepEqual(await push(account, deletion), [applied(deletion, 3, 3)])
  const deletedState = await syncState(account.id)
  const [deletedRecipe] = deletedState.recipeRows
  assert.ok(deletedRecipe.deletedAt)
  assert.deepEqual(deletedRecipe.contentJson, editedPayload)
  assert.equal(deletedRecipe.plateSeedId, plateSeedId)
  const tombstone = {
    revision: 3, syncSeq: 3, updatedAt: deletedRecipe.updatedAt.toISOString(),
    deletedAt: deletedRecipe.deletedAt.toISOString(), plateSeedId: null, data: null,
  }
  assert.deepEqual(await pull(account, '?cursor=2'), {
    changes: [{ entityType: 'recipe', entityId, ...tombstone }], nextCursor: 3, hasMore: false,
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
  const [{ id: jobId }] = await db.insert(aiJobs).values({
    userId: account.id, jobType: 'recipe_generate', clientRequestId: randomUUID(),
    inputPayload: { sourceText }, status: 'processing',
  }).returning({ id: aiJobs.id })
  const entityId = await createWorkerJobRepository(db).completeJob({ jobId, userId: account.id, sourceText, content: payload })
  const { changes: incremental } = await pull(account, `?cursor=${beforeWorker}`)
  assert.equal(incremental.length, 1)
  assert.equal(incremental[0].entityId, entityId)
  assert.equal(incremental[0].plateSeedId, null)
  assert.deepEqual(incremental[0].data, payload)

  const last = upsert()
  await push(account, last)
  const changes: Array<{ entityId: string; syncSeq: number }> = []
  let cursor = 0
  for (const [expectedCursor, hasMore] of [[2, true], [3, false]] as const) {
    const page = await pull(account, `?cursor=${cursor}&limit=2`)
    assert.equal(page.hasMore, hasMore)
    assert.equal(page.nextCursor, expectedCursor)
    changes.push(...page.changes.map(({ entityId, syncSeq }) => ({ entityId, syncSeq })))
    cursor = page.nextCursor
  }
  assert.deepEqual(changes, [
    { entityId: first.entityId, syncSeq: 1 }, { entityId, syncSeq: 2 }, { entityId: last.entityId, syncSeq: 3 },
  ])
  assert.deepEqual(await pull(account, `?cursor=${cursor}&limit=2`), { changes: [], nextCursor: cursor, hasMore: false })
})

test('同步按会话账号隔离，缺少令牌或会话撤销时拒绝请求', async (t) => {
  const accountA = await createAccount(t)
  const accountB = await createAccount(t)
  const first = upsert()
  await push(accountA, first)
  const stateA = await syncState(accountA.id)
  const stateB = await syncState(accountB.id)
  assert.deepEqual(await pull(accountB, `?cursor=0&userId=${accountA.id}`), { changes: [], nextCursor: 0, hasMore: false })
  const edit = upsert({ entityId: first.entityId, baseRevision: 1 })
  const deletion = remove(first.entityId, 1)
  const foreign = await post(accountB, JSON.stringify({ userId: accountA.id, mutations: [
    { ...edit, userId: accountA.id }, deletion,
  ] }))
  assert.deepEqual(await readResponse(foreign, syncPushResponseSchema), { results: [edit, deletion].map((mutation) => ({
    ...identity(mutation), status: 'rejected', reason: 'entity_ownership_conflict',
  })) })
  assert.deepEqual(await syncState(accountA.id), stateA)
  assert.deepEqual(await syncState(accountB.id), stateB)

  await expectError(await app.request(pushPath, { method: 'POST' }), 'TOKEN_MISSING')
  await expectError(await app.request(pullPath), 'TOKEN_MISSING')
  await db.update(refreshSessions).set({ revokedAt: new Date(), revokedReason: 'takeover' })
    .where(eq(refreshSessions.id, accountA.sessionId))
  await expectError(await post(accountA, JSON.stringify({ mutations: [edit, upsert(), deletion] })), 'SESSION_REVOKED')
  await expectError(await get(accountA), 'SESSION_REVOKED')
  assert.deepEqual(await syncState(accountA.id), stateA)
})
