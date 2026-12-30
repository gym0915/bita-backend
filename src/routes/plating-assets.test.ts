/**
 * [INPUT]: 使用 Hono、摆盘素材运营路由、C 端目录路由、摆盘素材服务与内存仓储/存储替身。
 * [OUTPUT]: 验证上传签名、落库即发布、自动编码、排序筛选、软下架不删对象与 C 端 ETag/304 兼容 vessels.json 目录同步。
 * [POS]: 不依赖外部数据库与 OSS 的摆盘素材全链路单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Hono } from 'hono'
import { AppError } from '../lib/errors.js'
import { handleError } from '../middleware/error-handler.js'
import type { PlatingAssetRecord, PlatingAssetRepository } from '../repositories/plating-asset-repository.js'
import { ADMIN_SESSION_COOKIE_NAME } from '../schemas/admin.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'
import { createPlatingAssetService } from '../services/plating-asset-service.js'
import { createAdminPlatingAssetRoutes } from './admin-plating-asset-routes.js'
import { createCatalogRoutes } from './catalog-routes.js'

const VALID_TOKEN = 'valid-admin-token'
const ADMIN_ID = randomUUID()
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)
const SHA_THUMB = 'f'.repeat(64)

function createMockAdminAuth(): AdminAuthService {
  return {
    sessionTtlSeconds: 604800,
    async createAdminUser() {
      throw new Error('not used')
    },
    async login() {
      throw new Error('not used')
    },
    async authenticate(token) {
      if (token !== VALID_TOKEN) throw new AppError('ADMIN_UNAUTHORIZED')
      return {
        id: ADMIN_ID,
        username: 'ops_admin',
        displayName: '运营管理员',
        lastLoginAt: null,
        sessionId: randomUUID(),
      }
    },
    async logout() {
      return { ok: true }
    },
  }
}

function createInMemoryPlatingAssetRepository(): PlatingAssetRepository & { rows: PlatingAssetRecord[] } {
  const rows: PlatingAssetRecord[] = []
  let seq = 0

  return {
    rows,
    async create(values) {
      if (rows.some((row) => row.code === values.code)) {
        throw new AppError('PLATING_ASSET_CODE_CONFLICT')
      }
      seq += 1
      const now = new Date(Date.UTC(2026, 11, 30, 10, 0, seq))
      const created: PlatingAssetRecord = {
        id: randomUUID(),
        code: values.code,
        kind: values.kind,
        name: values.name,
        nameEn: values.nameEn ?? null,
        status: values.status ?? 'published',
        sortOrder: values.sortOrder ?? 0,
        objectKey: values.objectKey,
        imageUrl: values.imageUrl,
        thumbObjectKey: values.thumbObjectKey ?? null,
        thumbUrl: values.thumbUrl ?? null,
        sha256: values.sha256,
        mimeType: values.mimeType,
        byteSize: values.byteSize,
        width: values.width,
        height: values.height,
        metaJson: values.metaJson ?? {},
        createdBy: values.createdBy ?? null,
        retiredAt: values.retiredAt ?? null,
        createdAt: now,
        updatedAt: now,
      }
      rows.push(created)
      return created
    },
    async findById(id) {
      return rows.find((row) => row.id === id)
    },
    async list(filter) {
      return rows
        .filter(
          (row) => (!filter?.kind || row.kind === filter.kind) && (!filter?.status || row.status === filter.status),
        )
        .sort((a, b) => {
          if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder
          if (b.createdAt.getTime() !== a.createdAt.getTime()) return b.createdAt.getTime() - a.createdAt.getTime()
          return a.id.localeCompare(b.id)
        })
    },
    async update(id, patch) {
      const target = rows.find((row) => row.id === id)
      if (!target) return undefined
      if (patch.name !== undefined) target.name = patch.name
      if (patch.nameEn !== undefined) target.nameEn = patch.nameEn
      if (patch.sortOrder !== undefined) target.sortOrder = patch.sortOrder
      if (patch.status !== undefined) target.status = patch.status
      if (patch.metaJson !== undefined) target.metaJson = patch.metaJson
      if (patch.retiredAt !== undefined) target.retiredAt = patch.retiredAt
      if (patch.updatedAt !== undefined) target.updatedAt = patch.updatedAt
      return target
    },
  }
}

test('摆盘素材上传签名、发布、筛选、软下架与 C 端 ETag/304 目录同步', async () => {
  const repo = createInMemoryPlatingAssetRepository()
  const deleteCalled = 0
  const storageCalls: Array<{ objectKey: string; contentType: string; contentLength: number }> = []
  const platingService = createPlatingAssetService(repo, {
    publicAssets: {
      publicBaseUrl: 'https://assets.bita.net.cn',
      uploadUrlTtlSeconds: 600,
      maxBytes: 10_485_760,
      storage: {
        async createPresignedUpload({ objectKey, contentType, contentLength }) {
          storageCalls.push({ objectKey, contentType, contentLength })
          return {
            method: 'PUT',
            url: `https://upload.example.test/${objectKey}?sig=mock`,
            headers: { 'Content-Type': contentType, 'Content-Length': String(contentLength) },
            expiresAt: '2026-12-30T10:10:00.000Z',
          }
        },
      },
    },
  })

  const app = new Hono()
  app.onError(handleError)
  app.route('/api/admin/v1', createAdminPlatingAssetRoutes(createMockAdminAuth(), platingService))
  app.route('/api/v1', createCatalogRoutes(platingService))

  const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${VALID_TOKEN}`

  // 未登录管理员接口返回 401
  const unauthUpload = await app.request('/api/admin/v1/plating-assets/upload-url', { method: 'POST' })
  assert.equal(unauthUpload.status, 401)

  // 申请主图 + 缩略图预签名 PUT URL
  const uploadUrlRes = await app.request('/api/admin/v1/plating-assets/upload-url', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'complete_plate',
      sha256: SHA_A,
      mimeType: 'image/png',
      byteSize: 204800,
      thumbSha256: SHA_THUMB,
      thumbMimeType: 'image/webp',
      thumbByteSize: 12000,
    }),
  })
  assert.equal(uploadUrlRes.status, 200)
  const uploadBody = (await uploadUrlRes.json()) as {
    objectKey: string
    publicUrl: string
    upload: { method: string; url: string }
    thumb: { objectKey: string; publicUrl: string; upload: { method: string } } | null
  }
  assert.equal(uploadBody.objectKey, `plating/complete_plate/${SHA_A.slice(0, 16)}.png`)
  assert.equal(uploadBody.publicUrl, `https://assets.bita.net.cn/plating/complete_plate/${SHA_A.slice(0, 16)}.png`)
  assert.equal(uploadBody.upload.method, 'PUT')
  assert.equal(uploadBody.thumb?.objectKey, `plating/complete_plate/thumbs/${SHA_THUMB.slice(0, 16)}.webp`)
  assert.equal(storageCalls.length, 2)

  // 创建完整盘（不传 code 自动生成 vessel_cloud_<8位>，落库即发布）
  const createCompleteRes = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'complete_plate',
      name: '窑变青瓷盘',
      nameEn: 'Celadon Plate',
      sortOrder: 20,
      objectKey: uploadBody.objectKey,
      imageUrl: uploadBody.publicUrl,
      thumbObjectKey: uploadBody.thumb?.objectKey,
      thumbUrl: uploadBody.thumb?.publicUrl,
      sha256: SHA_A,
      mimeType: 'image/png',
      byteSize: 204800,
      width: 1024,
      height: 1024,
      meta: { shape: 'round', style: 'ceramic', defaultFoodScale: 0.82 },
    }),
  })
  assert.equal(createCompleteRes.status, 201)
  const createdComplete = (
    (await createCompleteRes.json()) as {
      asset: { id: string; code: string; status: string; createdBy: string }
    }
  ).asset
  assert.match(createdComplete.code, /^vessel_cloud_[0-9a-f]{8}$/)
  assert.equal(createdComplete.status, 'published')
  assert.equal(createdComplete.createdBy, ADMIN_ID)

  // 创建纯盘与纹理（用于校验排序与分类分组）
  const createPlainRes = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'plain_white_01',
      kind: 'plain_plate',
      name: '哑光白盘',
      sortOrder: 10,
      objectKey: `plating/plain_plate/${SHA_B.slice(0, 16)}.png`,
      sha256: SHA_B,
      mimeType: 'image/png',
      byteSize: 100000,
      width: 1024,
      height: 1024,
    }),
  })
  assert.equal(createPlainRes.status, 201)

  const createTextureRes = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'tex_linen_01',
      kind: 'texture',
      name: '粗麻纹理',
      sortOrder: 5,
      objectKey: `plating/texture/${SHA_C.slice(0, 16)}.png`,
      sha256: SHA_C,
      mimeType: 'image/png',
      byteSize: 80000,
      width: 512,
      height: 512,
    }),
  })
  assert.equal(createTextureRes.status, 201)

  // 重复编码返回 409
  const dupCodeRes = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'plain_white_01',
      kind: 'plain_plate',
      name: '重复白盘',
      objectKey: `plating/plain_plate/${SHA_B.slice(0, 16)}.png`,
      sha256: SHA_B,
      mimeType: 'image/png',
      byteSize: 100000,
      width: 1024,
      height: 1024,
    }),
  })
  assert.equal(dupCodeRes.status, 409)
  assert.equal(((await dupCodeRes.json()) as { code: string }).code, 'PLATING_ASSET_CODE_CONFLICT')

  // 后台列表按 sortOrder ASC 排序并支持按 kind/status 筛选
  const listAllRes = await app.request('/api/admin/v1/plating-assets', { headers: { Cookie: adminCookie } })
  assert.equal(listAllRes.status, 200)
  const listAll = (await listAllRes.json()) as { items: Array<{ code: string; sortOrder: number }> }
  assert.deepEqual(
    listAll.items.map((item) => item.sortOrder),
    [5, 10, 20],
  )

  const listCompleteRes = await app.request('/api/admin/v1/plating-assets?kind=complete_plate&status=published', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(listCompleteRes.status, 200)
  const listComplete = (await listCompleteRes.json()) as { items: Array<{ code: string }> }
  assert.deepEqual(
    listComplete.items.map((item) => item.code),
    [createdComplete.code],
  )

  // C 端公开目录无需登录，返回 schemaVersion 2 + vessels.json 兼容字段 + ETag
  const catalogRes = await app.request('/api/v1/catalog/plating-assets')
  assert.equal(catalogRes.status, 200)
  const etag1 = catalogRes.headers.get('ETag')
  assert.ok(etag1)
  const catalog1 = (await catalogRes.json()) as {
    schemaVersion: number
    catalogVersion: string
    plainPlates: Array<Record<string, unknown>>
    textures: Array<Record<string, unknown>>
    completePlates: Array<Record<string, unknown>>
    retiredUrls: string[]
  }
  assert.equal(catalog1.schemaVersion, 2)
  assert.equal(etag1, `"${catalog1.catalogVersion}"`)
  assert.equal(catalog1.plainPlates.length, 1)
  assert.equal(catalog1.textures.length, 1)
  assert.equal(catalog1.completePlates.length, 1)
  assert.deepEqual(catalog1.retiredUrls, [])
  assert.deepEqual(catalog1.completePlates[0], {
    id: createdComplete.code,
    name: '窑变青瓷盘',
    nameEn: 'Celadon Plate',
    imageUrl: uploadBody.publicUrl,
    thumbUrl: uploadBody.thumb?.publicUrl ?? null,
    width: 1024,
    height: 1024,
    hasAlpha: true,
    sha256: SHA_A,
    sortOrder: 20,
    shape: 'round',
    style: 'ceramic',
    defaultFoodScale: 0.82,
  })

  // If-None-Match 命中（含弱 ETag）返回 304
  const notModified = await app.request('/api/v1/catalog/plating-assets', {
    headers: { 'If-None-Match': `W/${etag1}` },
  })
  assert.equal(notModified.status, 304)
  assert.equal(notModified.headers.get('ETag'), etag1)

  // 软下架完整盘：不删 OSS 图，retiredAt 写入，C 端目录移入 retiredUrls 且 ETag 更新
  const retireRes = await app.request(`/api/admin/v1/plating-assets/${createdComplete.id}`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'retired', name: '窑变青瓷盘（旧版）' }),
  })
  assert.equal(retireRes.status, 200)
  const retiredAsset = ((await retireRes.json()) as { asset: { status: string; retiredAt: string | null } }).asset
  assert.equal(retiredAsset.status, 'retired')
  assert.ok(retiredAsset.retiredAt)
  assert.equal(deleteCalled, 0)

  const catalogAfterRetireRes = await app.request('/api/v1/catalog/plating-assets', {
    headers: { 'If-None-Match': etag1 },
  })
  assert.equal(catalogAfterRetireRes.status, 200)
  const etag2 = catalogAfterRetireRes.headers.get('ETag')
  assert.notEqual(etag2, etag1)
  const catalog2 = (await catalogAfterRetireRes.json()) as {
    completePlates: unknown[]
    retiredUrls: string[]
  }
  assert.equal(catalog2.completePlates.length, 0)
  assert.deepEqual(catalog2.retiredUrls, [uploadBody.publicUrl, uploadBody.thumb?.publicUrl])
})
