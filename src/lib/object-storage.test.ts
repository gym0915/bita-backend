/**
 * [INPUT]: 使用 S3 配置、本地 SeaweedFS 和临时媒体对象。
 * [OUTPUT]: 验证对象键、配置边界、双端点签名、对象读取上限和删除。
 * [POS]: 离线验证 OSS 签名。通过 HTTP 请求验证 SeaweedFS 兼容性。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { getConfig, getDatabaseUrl, getDevUserConfig, getStorageConfig, getWorkerConfig } from '../config.js'
import type { MediaMimeType } from '../schemas/media.js'
import { buildMediaObjectKey, createS3ObjectStorage } from './object-storage.js'

const storageEnv = { S3_BUCKET: 'test-bucket', S3_ACCESS_KEY: 'test-access', S3_SECRET_KEY: 'test-secret' }

test('媒体对象键使用 UUID 和 MIME 白名单扩展名', () => {
  const userId = randomUUID()
  const assetId = randomUUID()
  assert.equal(buildMediaObjectKey(userId, assetId, 'image/png'), `users/${userId}/media/${assetId}.png`)
  assert.equal(buildMediaObjectKey(userId, assetId, 'image/jpeg'), `users/${userId}/media/${assetId}.jpg`)
  assert.equal(buildMediaObjectKey(userId, assetId, 'image/webp'), `users/${userId}/media/${assetId}.webp`)
  assert.equal(buildMediaObjectKey(userId, assetId, 'image/heic'), `users/${userId}/media/${assetId}.heic`)
  assert.throws(() => buildMediaObjectKey('../outside', assetId, 'image/png'), /ID 无效/)
  assert.throws(() => buildMediaObjectKey(userId, `${assetId}/..`, 'image/png'), /ID 无效/)
  assert.throws(() => buildMediaObjectKey(userId, assetId, 'text/plain' as MediaMimeType), /MIME 类型无效/)
})

test('API 校验 S3 配置与默认值，迁移、建号和 Worker 独立加载配置', () => {
  const defaults = getStorageConfig(storageEnv)
  assert.equal(defaults.internalEndpoint, 'http://127.0.0.1:8333')
  assert.equal(defaults.publicEndpoint, defaults.internalEndpoint)
  assert.equal(defaults.region, 'us-east-1')
  assert.equal(defaults.forcePathStyle, true)
  assert.equal(defaults.uploadUrlTtlSeconds, 600)
  assert.equal(defaults.downloadUrlTtlSeconds, 900)
  assert.equal(defaults.maxBytes, 10_485_760)

  const databaseUrl = 'postgresql://localhost/bita_test'
  const apiEnv = { DATABASE_URL: databaseUrl, JWT_SECRET: 'x'.repeat(32) }
  assert.throws(() => getConfig(apiEnv), /S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY/)
  const storage = getConfig({
    ...apiEnv,
    ...storageEnv,
    S3_PUBLIC_ENDPOINT: 'https://assets.example.test',
    S3_FORCE_PATH_STYLE: 'false',
  }).storage
  assert.equal(storage.publicEndpoint, 'https://assets.example.test')
  assert.equal(storage.forcePathStyle, false)
  assert.equal(getDatabaseUrl(apiEnv), databaseUrl)
  assert.equal(getDevUserConfig(apiEnv).databaseUrl, databaseUrl)
  assert.equal(getWorkerConfig({ ...apiEnv, NODE_ENV: 'test', RECIPE_GENERATOR_MODE: 'mock' }).databaseUrl, databaseUrl)

  for (const [key, value] of [
    ['S3_INTERNAL_ENDPOINT', 'not-a-url'],
    ['S3_PUBLIC_ENDPOINT', 'ftp://example.test'],
    ['S3_FORCE_PATH_STYLE', '1'],
    ['S3_SECRET_KEY', ''],
    ['MEDIA_UPLOAD_URL_TTL_SECONDS', '59'],
    ['MEDIA_DOWNLOAD_URL_TTL_SECONDS', '3601'],
    ['MEDIA_MAX_BYTES', '52428801'],
    ['MEDIA_MAX_BYTES', '1023'],
  ]) {
    assert.throws(() => getStorageConfig({ ...storageEnv, [key]: value }), new RegExp(key))
  }
})

test('阿里云 OSS 公网或内网端点的 PUT 签名和客户端请求头均省略 If-None-Match', async () => {
  for (const endpoints of [
    { publicEndpoint: 'https://oss-cn-shanghai.aliyuncs.com', internalEndpoint: 'https://storage.example.test' },
    {
      publicEndpoint: 'https://assets.example.test',
      internalEndpoint: 'https://oss-cn-shanghai-internal.aliyuncs.com',
    },
  ]) {
    const storage = createS3ObjectStorage({ ...getStorageConfig(storageEnv), ...endpoints, forcePathStyle: false })
    const upload = await storage.createPresignedUpload({
      objectKey: buildMediaObjectKey(randomUUID(), randomUUID(), 'image/png'),
      contentType: 'image/png',
      contentLength: 100,
    })
    assert.deepEqual(upload.headers, { 'Content-Type': 'image/png', 'Content-Length': '100' })
    assert.equal(new URL(upload.url).searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host')
  }
})

test('SeaweedFS 使用对外端点签名直传直下，内部端点核验并幂等删除', async (t) => {
  const config = getStorageConfig()
  const storage = createS3ObjectStorage(config)
  const internalOnly = createS3ObjectStorage({ ...config, publicEndpoint: 'http://127.0.0.1:1' })
  const objectKey = buildMediaObjectKey(randomUUID(), randomUUID(), 'image/png')
  t.after(() => internalOnly.deleteObject(objectKey))
  const bytes = Buffer.from('有谱 SeaweedFS 图片字节')
  const contentType = 'image/png'
  const upload = await storage.createPresignedUpload({ objectKey, contentType, contentLength: bytes.length })
  const publicHost = new URL(config.publicEndpoint).host
  const uploadURL = new URL(upload.url)
  assert.equal(uploadURL.host, config.forcePathStyle ? publicHost : `${config.bucket}.${publicHost}`)
  assert.equal(uploadURL.searchParams.get('X-Amz-Expires'), String(config.uploadUrlTtlSeconds))
  assert.equal(uploadURL.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;if-none-match')
  assert.equal(
    [...uploadURL.searchParams.keys()].some((name) => name.toLowerCase().includes('checksum')),
    false,
  )
  assert.deepEqual(upload.headers, {
    'Content-Type': contentType,
    'Content-Length': String(bytes.length),
    'If-None-Match': '*',
  })

  const tampered = await fetch(upload.url, {
    method: upload.method,
    headers: { ...upload.headers, 'Content-Type': 'image/jpeg' },
    body: bytes,
  })
  await tampered.body?.cancel()
  assert.equal(tampered.ok, false, 'SeaweedFS 必须拒绝变更后的 Content-Type')

  const written = await fetch(upload.url, { method: upload.method, headers: upload.headers, body: bytes })
  await written.body?.cancel()
  assert.ok(written.ok, `签名 PUT 返回 HTTP ${written.status}`)
  const replay = await fetch(upload.url, {
    method: upload.method,
    headers: upload.headers,
    body: Buffer.alloc(bytes.length),
  })
  await replay.body?.cancel()
  assert.equal(replay.status, 412, '重复 PUT 必须保留已有对象')
  const head = await internalOnly.headObject(objectKey)
  assert.equal(head?.contentLength, bytes.length)
  assert.equal(head.contentType, contentType)
  assert.ok(head.etag)
  const read = await internalOnly.getObject(objectKey)
  assert.deepEqual(read && { bytes: Buffer.from(read.bytes), contentType: read.contentType }, { bytes, contentType })
  const exactLimit = createS3ObjectStorage({ ...config, maxBytes: bytes.length })
  assert.equal((await exactLimit.getObject(objectKey))?.bytes.length, bytes.length)
  const smallLimit = createS3ObjectStorage({ ...config, maxBytes: bytes.length - 1 })
  await assert.rejects(smallLimit.getObject(objectKey), { message: '对象存储读取失败' })

  const download = await storage.createPresignedDownload({ objectKey, expiresInSeconds: 120 })
  const downloadURL = new URL(download.url)
  assert.equal(downloadURL.host, uploadURL.host)
  assert.equal(downloadURL.searchParams.get('X-Amz-Expires'), '120')
  const received = await fetch(download.url)
  assert.ok(received.ok, `签名 GET 返回 HTTP ${received.status}`)
  assert.deepEqual(Buffer.from(await received.arrayBuffer()), bytes)

  const unsignedURL = downloadURL.origin + downloadURL.pathname
  const unsignedGet = await fetch(unsignedURL)
  await unsignedGet.body?.cancel()
  assert.equal(unsignedGet.ok, false, 'SeaweedFS 必须拒绝未签名 GET')
  const unsignedPut = await fetch(unsignedURL, {
    method: 'PUT',
    headers: { 'Content-Type': contentType, 'Content-Length': String(bytes.length) },
    body: bytes,
  })
  await unsignedPut.body?.cancel()
  assert.equal(unsignedPut.ok, false, 'SeaweedFS 必须拒绝未签名 PUT')

  await internalOnly.deleteObject(objectKey)
  assert.equal(await internalOnly.headObject(objectKey), null)
  assert.equal(await internalOnly.getObject(objectKey), null)
  await internalOnly.deleteObject(objectKey)
})

test('对象存储签名拒绝非法 MIME、超限字节数和无效有效期', async () => {
  const storage = createS3ObjectStorage(getStorageConfig(storageEnv))
  const objectKey = buildMediaObjectKey(randomUUID(), randomUUID(), 'image/png')
  await assert.rejects(
    storage.createPresignedUpload({ objectKey, contentType: 'text/html', contentLength: 100 }),
    /MIME 类型无效/,
  )
  await assert.rejects(
    storage.createPresignedUpload({ objectKey, contentType: 'image/png', contentLength: 0 }),
    /字节数无效/,
  )
  await assert.rejects(
    storage.createPresignedUpload({ objectKey, contentType: 'image/png', contentLength: 10_485_761 }),
    /字节数无效/,
  )
  await assert.rejects(storage.createPresignedDownload({ objectKey, expiresInSeconds: 0 }), /有效期无效/)
})
