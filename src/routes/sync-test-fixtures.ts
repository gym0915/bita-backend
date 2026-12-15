/**
 * [INPUT]: 使用 Hono、bita_test、会话令牌和 S3 适配器。
 * [OUTPUT]: 创建同步测试账号，提交同步请求和带 PNG 文件头的媒体上传。
 * [POS]: 为同步 HTTP 测试注册数据库与对象清理。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, before, type TestContext } from 'node:test'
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

const emptyRecipeMedia = { images: [], plating: null, pendingStickerBounds: null }

function upsert(overrides: Partial<Upsert> = {}): Upsert {
  return {
    clientMutationId: randomUUID(),
    entityType: 'recipe',
    entityId: randomUUID(),
    operation: 'upsert',
    baseRevision: 0,
    payload,
    ...emptyRecipeMedia,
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
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(contents)])
  const metadata = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteSize: bytes.length,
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
    const put = await fetch(upload.url, { method: upload.method, headers: upload.headers, body: bytes })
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

export type { Mutation, Upsert }
export {
  app,
  applied,
  createAccount,
  db,
  emptyRecipeMedia,
  expectError,
  get,
  identity,
  mediaState,
  payload,
  post,
  pull,
  pullPath,
  push,
  pushPath,
  readResponse,
  recipeChange,
  remove,
  uploadImage,
  upsert,
  useSyncStorage,
}
