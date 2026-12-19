/**
 * [INPUT]: 使用 Hono、bita_test、SeaweedFS 和独立测试账号。
 * [OUTPUT]: 验证媒体签名、带 Alpha 的图片、复用、隔离、回收和脱敏。
 * [POS]: 经真实对象读写和数据库状态核对媒体 API 契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, before, type TestContext, test } from 'node:test'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { getStorageConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import { mediaAssets, mediaReferences, refreshSessions, users } from '../db/schema.js'
import { errors } from '../lib/errors.js'
import { createAccessTokens } from '../lib/jwt.js'
import { createS3ObjectStorage, type ObjectStorage, type PresignedUpload } from '../lib/object-storage.js'
import { createMediaRepository } from '../repositories/media-repository.js'
import type { MediaAssetDto, MediaUploadRequest } from '../schemas/media.js'
import { createMediaGcService } from '../services/media-gc-service.js'
import type { createMediaService } from '../services/media-service.js'

const mediaPath = '/api/v1/media'
const uploadsPath = mediaPath + '/uploads'
const downloadsPath = mediaPath + '/download-urls'
const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
}
const maxBytes = 1024
const uploadUrlTtlSeconds = 120
const downloadUrlTtlSeconds = 180
const accessTokens = createAccessTokens(settings.jwtSecret, settings.accessTokenTtl)

type Account = { id: string; sessionId: string; token: string }
type PendingUpload = { status: 'upload_required'; asset: MediaAssetDto; upload: PresignedUpload }
type MediaService = ReturnType<typeof createMediaService>
type CompletedUpload = Awaited<ReturnType<MediaService['completeUpload']>>
type DownloadUrls = Awaited<ReturnType<MediaService['createDownloadUrls']>>

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let app: ReturnType<typeof createApp>
let repo: ReturnType<typeof createMediaRepository>
let storageConfig: ReturnType<typeof getStorageConfig>
let storage: ObjectStorage
let injectedStorage: ObjectStorage
let s3: S3Client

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

  storageConfig = { ...getStorageConfig(), maxBytes, uploadUrlTtlSeconds, downloadUrlTtlSeconds }
  storage = createS3ObjectStorage(storageConfig)
  injectedStorage = { ...storage }
  repo = createMediaRepository(db)
  app = createApp({
    db,
    settings: { ...settings, storage: storageConfig },
    objectStorage: injectedStorage,
    async enqueueRecipeJob() {
      throw new Error('媒体接口无需入队')
    },
  })
  s3 = new S3Client({
    endpoint: storageConfig.internalEndpoint,
    region: storageConfig.region,
    forcePathStyle: storageConfig.forcePathStyle,
    credentials: { accessKeyId: storageConfig.accessKey, secretAccessKey: storageConfig.secretKey },
  })
})

after(async () => {
  s3?.destroy()
  await database?.pool.end()
})

async function createAccount(t: TestContext): Promise<Account> {
  const [{ id }] = await db.insert(users).values({ displayName: '媒体接口测试账号' }).returning({ id: users.id })
  t.after(async () => {
    const assets = await listAssets(id)
    await Promise.all(assets.map(({ objectKey }) => storage.deleteObject(objectKey)))
    await db.transaction(async (tx) => {
      await tx.delete(mediaReferences).where(eq(mediaReferences.userId, id))
      await tx.delete(mediaAssets).where(eq(mediaAssets.userId, id))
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

function listAssets(userId: string) {
  return db.select().from(mediaAssets).where(eq(mediaAssets.userId, userId)).orderBy(mediaAssets.id)
}

async function assetRow(account: Account, assetId: string) {
  const asset = await repo.findAssetByIdForUser(account.id, assetId)
  assert.ok(asset)
  return asset
}

function request(account: Account, method: 'POST' | 'DELETE', path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function complete(account: Account, assetId: string) {
  return request(account, 'POST', `${mediaPath}/${assetId}/complete`)
}

function remove(account: Account, assetId: string) {
  return request(account, 'DELETE', `${mediaPath}/${assetId}`)
}

function pngWithHeader(payload: string | Buffer = randomUUID()) {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex')
  return Buffer.concat([signature, typeof payload === 'string' ? Buffer.from(payload) : payload])
}

function uploadInput(bytes: Buffer): MediaUploadRequest {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mimeType: 'image/png',
    byteSize: bytes.length,
    width: 1200,
    height: 1080,
    purpose: 'display',
  }
}

async function readJson<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status)
  return response.json() as Promise<T>
}

async function expectError(response: Response, code: keyof typeof errors, details?: { referenceCount: number }) {
  const body = await readJson(response, errors[code].status)
  const expected = { code, message: errors[code].message }
  assert.deepEqual(body, details ? { ...expected, details } : expected)
}

async function prepare(account: Account, input = uploadInput(pngWithHeader())) {
  const response = await readJson<PendingUpload>(await request(account, 'POST', uploadsPath, input), 201)
  assert.equal(response.status, 'upload_required')
  assert.equal(response.asset.status, 'pending')
  return response
}

async function put(upload: PresignedUpload, bytes: Buffer, expectedStatus = 200) {
  const response = await fetch(upload.url, {
    method: upload.method,
    headers: upload.headers,
    body: new Uint8Array(bytes),
  })
  await response.body?.cancel()
  assert.equal(response.status, expectedStatus)
}

async function createReady(account: Account, bytes = pngWithHeader()) {
  const { asset, upload } = await prepare(account, uploadInput(bytes))
  await put(upload, bytes)
  const result = await readJson<CompletedUpload>(await complete(account, asset.id), 200)
  assert.equal(result.asset.id, asset.id)
  assert.equal(result.asset.status, 'ready')
  return assetRow(account, asset.id)
}

test('SeaweedFS 签名直传、重传保护、核验和下载返回原始字节', async (t) => {
  const account = await createAccount(t)
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFioAAAAASUVORK5CYII=',
    'base64',
  )
  const input = { ...uploadInput(bytes), width: 1, height: 1 }
  const { asset, upload } = await prepare(account, input)
  const pending = await assetRow(account, asset.id)
  assert.deepEqual(asset, {
    ...input,
    id: pending.id,
    status: 'pending',
    verifiedAt: null,
    createdAt: pending.createdAt.toISOString(),
  })
  assert.equal(upload.method, 'PUT')
  assert.deepEqual(upload.headers, {
    'Content-Type': 'image/png',
    'Content-Length': String(bytes.length),
    'If-None-Match': '*',
  })
  assert.equal(new URL(upload.url).searchParams.get('X-Amz-Expires'), String(uploadUrlTtlSeconds))
  assert.ok(Date.parse(upload.expiresAt) > Date.now())
  await put(upload, bytes)
  await put(upload, Buffer.alloc(bytes.length), 412)

  const result = await readJson<CompletedUpload>(await complete(account, asset.id), 200)
  const ready = await assetRow(account, asset.id)
  assert.ok(ready.verifiedAt)
  assert.equal(ready.status, 'ready')
  assert.deepEqual(result, {
    asset: { ...asset, status: 'ready', verifiedAt: ready.verifiedAt.toISOString() },
    deduplicated: false,
  })

  const {
    items: [item],
  } = await readJson<DownloadUrls>(await request(account, 'POST', downloadsPath, { assetIds: [asset.id] }), 200)
  assert.equal(item?.status, 'ok')
  const { mimeType, byteSize, width, height, sha256 } = input
  assert.deepEqual(item, {
    assetId: asset.id,
    status: 'ok',
    url: item.url,
    expiresAt: item.expiresAt,
    mimeType,
    byteSize,
    width,
    height,
    sha256,
  })
  assert.equal(new URL(item.url).searchParams.get('X-Amz-Expires'), String(downloadUrlTtlSeconds))
  assert.ok(Date.parse(item.expiresAt) > Date.now())
  const received = await fetch(item.url)
  assert.equal(received.status, 200)
  assert.deepEqual(Buffer.from(await received.arrayBuffer()), bytes)
})

test('上传核验拦截缺失、空文件、大小异常和 MIME 异常', async (t) => {
  const account = await createAccount(t)
  const { asset } = await prepare(account)
  const { objectKey, byteSize } = await assetRow(account, asset.id)
  await expectError(await complete(account, asset.id), 'MEDIA_OBJECT_MISSING')
  assert.equal((await assetRow(account, asset.id)).status, 'pending')

  async function storeObject(body: Buffer, contentType: string) {
    await s3.send(
      new PutObjectCommand({
        Bucket: storageConfig.bucket,
        Key: objectKey,
        Body: body,
        ContentType: contentType,
      }),
    )
  }

  for (const [body, contentType] of [
    [Buffer.alloc(0), 'image/png'],
    [Buffer.alloc(byteSize + 1), 'image/png'],
    [Buffer.alloc(maxBytes + 1), 'image/png'],
    [Buffer.alloc(byteSize), 'image/jpeg'],
    [Buffer.alloc(byteSize), 'text/plain'],
  ] as const) {
    await storeObject(body, contentType)
    await expectError(await complete(account, asset.id), 'MEDIA_VERIFICATION_FAILED')
    const row = await assetRow(account, asset.id)
    assert.equal(row.status, 'pending')
    assert.equal(row.verifiedAt, null)
  }

  await storeObject(pngWithHeader(Buffer.alloc(byteSize - 8)), 'IMAGE/PNG; charset=binary')
  await readJson(await complete(account, asset.id), 200)
  assert.equal((await assetRow(account, asset.id)).status, 'ready')
})

test('媒体请求校验大小、哈希、用途、尺寸和 UUID 批次边界', async (t) => {
  const account = await createAccount(t)
  const input = uploadInput(Buffer.from('尺寸边界'))
  for (const override of [
    { byteSize: maxBytes + 1 },
    { byteSize: 0 },
    { byteSize: 1.5 },
    { mimeType: 'text/plain' },
    { sha256: 'A'.repeat(64) },
    { sha256: 'ab' },
    { width: 0 },
    { width: 16385 },
    { height: -1 },
    { height: 16385 },
    { height: 1.5 },
    { purpose: 'invalid' },
  ]) {
    await expectError(await request(account, 'POST', uploadsPath, { ...input, ...override }), 'VALIDATION_ERROR')
  }
  await expectError(
    await app.request(uploadsPath, {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
      body: '{',
    }),
    'VALIDATION_ERROR',
  )
  for (const assetIds of [[], Array<string>(51).fill(randomUUID()), ['invalid']]) {
    await expectError(await request(account, 'POST', downloadsPath, { assetIds }), 'VALIDATION_ERROR')
  }
  await expectError(await complete(account, 'invalid'), 'VALIDATION_ERROR')
  await expectError(await remove(account, 'invalid'), 'VALIDATION_ERROR')
  assert.deepEqual(await listAssets(account.id), [])
  await prepare(account, { ...input, byteSize: maxBytes, width: 1, height: 16384 })
})

test('同账号并发确认收敛，重复确认和哈希复用跳过对象核验', async (t) => {
  const account = await createAccount(t)
  const other = await createAccount(t)
  const bytes = pngWithHeader('并发上传图片')
  const input = uploadInput(bytes)
  const [first, second] = await Promise.all([prepare(account, input), prepare(account, input)])
  assert.notEqual(first.asset.id, second.asset.id)
  await Promise.all([put(first.upload, bytes), put(second.upload, bytes)])
  const results = await Promise.all(
    [first, second].map(async ({ asset }) => readJson<CompletedUpload>(await complete(account, asset.id), 200)),
  )
  const [left, right] = results
  assert.equal(left.asset.id, right.asset.id)
  assert.notEqual(left.deduplicated, right.deduplicated)
  const redundantId = left.deduplicated ? first.asset.id : second.asset.id
  const [winner, redundant] = await Promise.all([assetRow(account, left.asset.id), assetRow(account, redundantId)])
  assert.equal(winner.status, 'ready')
  assert.equal(redundant.status, 'deleted')
  assert.ok(redundant.deletedAt && redundant.storageDeletedAt)
  assert.equal(await storage.headObject(redundant.objectKey), null)
  assert.ok(await storage.headObject(winner.objectKey))

  const head = t.mock.method(injectedStorage, 'headObject')
  const sign = t.mock.method(injectedStorage, 'createPresignedUpload')
  const ready = left.asset
  assert.deepEqual(await readJson(await complete(account, ready.id), 200), { asset: ready, deduplicated: false })
  await expectError(await complete(account, redundant.id), 'MEDIA_DELETED')
  assert.deepEqual(await readJson(await request(account, 'POST', uploadsPath, { ...input, purpose: 'edible' }), 200), {
    status: 'reused',
    asset: ready,
    upload: null,
  })
  assert.equal(head.mock.callCount(), 0)
  assert.equal(sign.mock.callCount(), 0)
  assert.equal((await listAssets(account.id)).length, 2)
  await prepare(other, input)
  assert.equal(sign.mock.callCount(), 1)
})

test('批量下载按请求顺序归一化，跨账号、撤销会话和登出隔离', async (t) => {
  const owner = await createAccount(t)
  const account = await createAccount(t)
  const foreign = await createReady(owner)
  const own = await createReady(account)
  const pending = (await prepare(account)).asset
  const deleted = (await prepare(account)).asset
  const missingId = randomUUID()
  await readJson(await remove(account, deleted.id), 200)

  const signDownload = t.mock.method(injectedStorage, 'createPresignedDownload')
  const signUpload = t.mock.method(injectedStorage, 'createPresignedUpload')
  const head = t.mock.method(injectedStorage, 'headObject')
  const deleteObject = t.mock.method(injectedStorage, 'deleteObject')
  for (const id of [foreign.id, missingId]) {
    await expectError(await complete(account, id), 'MEDIA_NOT_FOUND')
    await expectError(await remove(account, id), 'MEDIA_NOT_FOUND')
  }
  assert.equal((await assetRow(owner, foreign.id)).status, 'ready')
  assert.ok(await storage.headObject(foreign.objectKey))

  const { items } = await readJson<DownloadUrls>(
    await request(account, 'POST', downloadsPath, {
      assetIds: [foreign.id, own.id.toUpperCase(), pending.id, missingId, own.id, deleted.id, foreign.id.toUpperCase()],
    }),
    200,
  )
  const ok = items[1]
  assert.equal(ok?.status, 'ok')
  assert.equal(ok.assetId, own.id)
  assert.ok(ok.url)
  assert.deepEqual(items, [
    { assetId: foreign.id, status: 'unavailable' },
    ok,
    { assetId: pending.id, status: 'unavailable' },
    { assetId: missingId, status: 'unavailable' },
    { assetId: deleted.id, status: 'unavailable' },
  ])
  assert.deepEqual(await readJson(await request(account, 'POST', downloadsPath, { assetIds: [foreign.id] }), 200), {
    items: [{ assetId: foreign.id, status: 'unavailable' }],
  })
  assert.equal(signDownload.mock.callCount(), 1)
  signDownload.mock.resetCalls()

  await db
    .update(refreshSessions)
    .set({ revokedAt: new Date(), revokedReason: 'takeover' })
    .where(eq(refreshSessions.id, account.sessionId))
  await readJson(await request(owner, 'POST', '/api/v1/auth/logout'), 200)
  for (const [session, readyId] of [
    [account, own.id],
    [owner, foreign.id],
  ] as const) {
    const beforeRequests = await listAssets(session.id)
    await expectError(
      await request(session, 'POST', uploadsPath, uploadInput(Buffer.from('已撤销'))),
      'SESSION_REVOKED',
    )
    await expectError(await complete(session, readyId), 'SESSION_REVOKED')
    await expectError(await request(session, 'POST', downloadsPath, { assetIds: [readyId] }), 'SESSION_REVOKED')
    await expectError(await remove(session, readyId), 'SESSION_REVOKED')
    assert.deepEqual(await listAssets(session.id), beforeRequests)
  }
  for (const method of [signDownload, signUpload, head, deleteObject]) assert.equal(method.mock.callCount(), 0)
})

test('共享食记图片按活跃引用保护，引用清零后仅清理目标对象', async (t) => {
  const account = await createAccount(t)
  const other = await createAccount(t)
  const [display, edible, foreign] = await Promise.all([createReady(account), createReady(account), createReady(other)])
  const firstMeal = { userId: account.id, entityType: 'meal', entityId: randomUUID() } as const
  const secondMeal = { ...firstMeal, entityId: randomUUID() }
  const displayRef = { role: 'display', mediaAssetId: display.id } as const
  await db.transaction(async (tx) => {
    const first = await repo.replaceEntityReferences(tx, {
      ...firstMeal,
      references: [displayRef, { role: 'edible', mediaAssetId: edible.id }],
    })
    const second = await repo.replaceEntityReferences(tx, { ...secondMeal, references: [displayRef] })
    assert.ok(first.ok && second.ok)
  })
  await expectError(await remove(account, display.id), 'MEDIA_IN_USE', { referenceCount: 2 })
  await expectError(await remove(account, edible.id), 'MEDIA_IN_USE', { referenceCount: 1 })
  await db.transaction((tx) => repo.removeAllEntityReferences(tx, secondMeal))
  await expectError(await remove(account, display.id), 'MEDIA_IN_USE', { referenceCount: 1 })
  assert.ok(await storage.headObject(display.objectKey))
  assert.equal((await assetRow(account, display.id)).status, 'ready')

  await db.transaction(async (tx) => {
    const next = await repo.replaceEntityReferences(tx, {
      ...firstMeal,
      references: [{ role: 'edible', mediaAssetId: edible.id }],
    })
    assert.deepEqual(next, { ok: true, unboundAssetIds: [display.id] })
  })
  const deleted = { assetId: display.id, status: 'deleted' }
  const deleteObject = t.mock.method(injectedStorage, 'deleteObject')
  assert.deepEqual(await readJson(await remove(account, display.id), 200), deleted)
  const row = await assetRow(account, display.id)
  assert.equal(row.status, 'deleted')
  assert.ok(row.deletedAt && row.storageDeletedAt)
  assert.equal(await storage.headObject(display.objectKey), null)
  assert.deepEqual(await readJson(await remove(account, display.id.toUpperCase()), 200), deleted)
  assert.equal(deleteObject.mock.callCount(), 1)
  for (const asset of [edible, foreign]) assert.ok(await storage.headObject(asset.objectKey))
})

test('日志和错误响应脱敏，物理删除失败后按幂等删除重试', async (t) => {
  const account = await createAccount(t)
  const logs = t.mock.method(console, 'log', () => {})
  const errorsLog = t.mock.method(console, 'error', () => {})
  const warnings = t.mock.method(console, 'warn', () => {})
  const bytes = pngWithHeader('脱敏测试字节')
  const { asset, upload } = await prepare(account, uploadInput(bytes))
  await put(upload, bytes)
  await readJson(await complete(account, asset.id), 200)
  await readJson(await request(account, 'POST', downloadsPath, { assetIds: [asset.id] }), 200)
  const { objectKey } = await assetRow(account, asset.id)
  const sensitive = [
    upload.url,
    'X-Amz-Signature',
    'X-Amz-Credential',
    storageConfig.accessKey,
    storageConfig.secretKey,
    account.token,
    objectKey,
  ]
  const failStorage = () => {
    throw new Error(sensitive.join(' '))
  }
  const sign = t.mock.method(injectedStorage, 'createPresignedDownload', failStorage, { times: 1 })
  let storageUnavailable = true
  const deleteObject = t.mock.method(injectedStorage, 'deleteObject', async (key: string) => {
    if (storageUnavailable) failStorage()
    await storage.deleteObject(key)
  })
  const invalid = await request(account, 'POST', uploadsPath + '?X-Amz-Signature=private', { sha256: upload.url })
  const failed = await request(account, 'POST', downloadsPath, { assetIds: [asset.id] })
  for (const [response, code] of [
    [invalid, 'VALIDATION_ERROR'],
    [failed, 'INTERNAL_ERROR'],
  ] as const) {
    const errorText = await response.clone().text()
    for (const secret of sensitive) assert.equal(errorText.includes(secret), false)
    await expectError(response, code)
  }
  assert.equal(sign.mock.callCount(), 1)

  const deleted = { assetId: asset.id, status: 'deleted' }
  assert.deepEqual(await readJson(await remove(account, asset.id), 200), deleted)
  assert.equal((await assetRow(account, asset.id)).storageDeletedAt, null)
  assert.ok(await storage.headObject(objectKey))
  storageUnavailable = false
  assert.deepEqual(await readJson(await remove(account, asset.id), 200), deleted)
  assert.equal(deleteObject.mock.callCount(), 2)
  assert.ok((await assetRow(account, asset.id)).storageDeletedAt)
  assert.equal(await storage.headObject(objectKey), null)

  assert.equal(errorsLog.mock.callCount(), 1)
  const errorEntry = JSON.parse(String(errorsLog.mock.calls[0].arguments[0]))
  assert.equal(errorEntry.event, 'http_unhandled_error')
  assert.equal(errorEntry.level, 'error')
  assert.equal(errorEntry.service, 'api')

  assert.equal(warnings.mock.callCount(), 1)
  const warnEntry = JSON.parse(String(warnings.mock.calls[0].arguments[0]))
  assert.equal(warnEntry.event, 'media_cleanup_deferred')
  assert.equal(warnEntry.level, 'warn')
  assert.equal(warnEntry.service, 'api')

  const logText = logs.mock.calls
    .concat(errorsLog.mock.calls, warnings.mock.calls)
    .map((call) => call.arguments.join(' '))
    .join('\n')
  for (const secret of sensitive) assert.equal(logText.includes(secret), false)
  const parsedLogs = logs.mock.calls.map((call) => JSON.parse(String(call.arguments[0])))
  assert.ok(
    parsedLogs.some(
      (entry) =>
        entry.event === 'media_upload_completed' &&
        entry.purpose === 'display' &&
        entry.mimeType === 'image/png' &&
        entry.byteSize === bytes.length,
    ),
  )
  assert.ok(
    parsedLogs.some(
      (entry) =>
        entry.event === 'http_request' &&
        entry.method === 'POST' &&
        entry.route === '/api/v1/media/:id/complete' &&
        entry.status === 200 &&
        typeof entry.durationMs === 'number' &&
        typeof entry.requestId === 'string',
    ),
  )
})

// 两张 2 × 2 测试图均含半透明像素。HEIC 使用 macOS 图像编码器，WebP 使用 cwebp。
const alphaImages = [
  [
    'image/heic',
    'heic',
    'AAAAKGZ0eXBoZWljAAAAAG1pZjFNaUhFTWlQcm1pYWZNaUhCaGVpYwAAAoJtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0' +
      'AAAAAAAAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAA5waXRtAAAAAAABAAAAOGlpbmYA' +
      'AAAAAAIAAAAVaW5mZQIAAAAAAQAAaHZjMQAAAAAVaW5mZQIAAAEAAgAAaHZjMQAAAAAaaXJlZgAAAAAAAAAOYXV4bAACAAEA' +
      'AQAAAaVpcHJwAAABfGlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAAgAAAAIAAAAJ' +
      'aXJvdAAAAAAQcGl4aQAAAAADCAgIAAAADnBpeGkAAAAAAQgAAAA3YXV4QwAAAAB1cm46bXBlZzpoZXZjOjIwMTU6YXV4aWQ6' +
      'MQAAAAAMAAAACE4BpQQAAf5AAAAAcmh2Y0MBA3AAAACwAAAAAAAe8AD8/fj4AAALA6AAAQAXQAEMAf//A3AAAAMAsAAAAwAA' +
      'AwAecCShAAEAJEIBAQNwAAADALAAAAMAAAMAHqAUIEHAoQQYh7kWVTcCAgYAgKIAAQAJRAHAYXLIRFNkAAAAcWh2Y0MBBAgA' +
      'AAC/yAAAAAAe8AD8/Pj4AAALA6AAAQAXQAEMAf//BAgAAAMAv8gAAAMAAB4XAkChAAEAI0IBAQQIAAADAL/IAAADAAAewFCB' +
      'BwE/B/iBe5FlU3AgICAIogABAAlEAcBh0shEU2QAAAAhaXBtYQAAAAAAAAACAAEGgQIDhAWIAAIFA4QGh4kAAAAsaWxvYwAA' +
      'AABEAAACAAEAAAABAAACugAAAFoAAgAAAAEAAAMUAAAANgAAAAFtZGF0AAAAAAAAAKAAAABWKAGvo2EqjjA5GSTir63ULtF8' +
      'H+DdLulCSJxGMH/9G+xKr//6te84X//qmi0+g3x+dlcWuvUgOkGWETp2wPjQ83SmOxrCHz47urmXSOZUdK40U6FhK8AAAAAy' +
      'KAGvRoo1tW5PnHGCHBdZ6JAfnP1B1BtZdZP/ratBevnbCflGRWgKgFi7P/72/rSLwcA=',
  ],
  [
    'image/webp',
    'webp',
    'UklGRmAAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAA/0D/QABWUDggNAAAADACAJ0BKgIAAgACADQloAJ0ugH4' +
      'AAMhBvuAAM4+b/zhItX/yC5YXXI1/7Kx9Kx9Kx+5QAA=',
  ],
] as const

for (const [mimeType, extension, encoded] of alphaImages) {
  test(`${mimeType} 带 Alpha 的图片可上传、确认和下载，伪造文件头不能确认`, async (t) => {
    const account = await createAccount(t)
    const bytes = Buffer.from(encoded, 'base64')
    const wrongBytes = Buffer.alloc(bytes.length)
    const invalid = await prepare(account, { ...uploadInput(wrongBytes), mimeType })
    await put(invalid.upload, wrongBytes)
    await expectError(await complete(account, invalid.asset.id), 'MEDIA_VERIFICATION_FAILED')
    assert.equal((await assetRow(account, invalid.asset.id)).status, 'pending')

    const input = { ...uploadInput(bytes), mimeType, purpose: 'edible' as const, width: 2, height: 2 }
    const pending = await prepare(account, input)
    assert.equal(pending.upload.headers['Content-Type'], mimeType)
    assert.ok((await assetRow(account, pending.asset.id)).objectKey.endsWith('.' + extension))
    await put(pending.upload, bytes)

    const { asset } = await readJson<CompletedUpload>(await complete(account, pending.asset.id), 200)
    assert.equal(asset.mimeType, mimeType)
    assert.equal(asset.byteSize, bytes.length)
    assert.equal(asset.status, 'ready')
    const {
      items: [item],
    } = await readJson<DownloadUrls>(await request(account, 'POST', downloadsPath, { assetIds: [asset.id] }), 200)
    assert.equal(item.status, 'ok')
    if (item.status !== 'ok') throw new Error('媒体下载不可用')
    const response = await fetch(item.url)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), mimeType)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  })
}

test('GC 回收超期 pending 和待补偿对象，保留边界内上传及旧就绪资产', async (t) => {
  const account = await createAccount(t)
  const now = new Date()
  const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  const bytes = pngWithHeader()
  const withObject = await prepare(account, uploadInput(bytes))
  await put(withObject.upload, bytes)
  const noObject = await prepare(account)
  const boundary = await prepare(account)
  const ready = await createReady(account)
  const retry = await createReady(account)
  await repo.deleteAssetIfUnreferenced(account.id, retry.id)

  for (const id of [withObject.asset.id, noObject.asset.id, ready.id]) {
    await db
      .update(mediaAssets)
      .set({ createdAt: new Date(cutoff.getTime() - 1) })
      .where(eq(mediaAssets.id, id))
  }
  await db.update(mediaAssets).set({ createdAt: cutoff }).where(eq(mediaAssets.id, boundary.asset.id))

  const warn = t.mock.method(console, 'warn', () => {})
  let unavailable = true
  const sweep = createMediaGcService(repo, {
    async deleteObject(key) {
      if (key === retry.objectKey && unavailable) throw new Error(key)
      await storage.deleteObject(key)
    },
  })
  await sweep(now)
  for (const expired of [withObject, noObject]) {
    const row = await assetRow(account, expired.asset.id)
    assert.equal(row.status, 'deleted')
    assert.ok(row.deletedAt && row.storageDeletedAt)
    assert.equal(await storage.headObject(row.objectKey), null)
  }
  await expectError(await complete(account, withObject.asset.id), 'MEDIA_DELETED')
  assert.equal((await assetRow(account, boundary.asset.id)).status, 'pending')
  assert.equal((await assetRow(account, ready.id)).status, 'ready')
  assert.ok(await storage.headObject(ready.objectKey))
  assert.equal((await assetRow(account, retry.id)).storageDeletedAt, null)
  assert.equal(warn.mock.callCount(), 1)
  const gcWarnEntry = JSON.parse(String(warn.mock.calls[0].arguments[0]))
  assert.equal(gcWarnEntry.event, 'media_cleanup_deferred')
  assert.equal(gcWarnEntry.errorCode, 'MEDIA_CLEANUP_DEFERRED')

  unavailable = false
  await sweep(now)
  assert.ok((await assetRow(account, retry.id)).storageDeletedAt)
  assert.equal(await storage.headObject(retry.objectKey), null)
})
