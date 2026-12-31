/**
 * [INPUT]: 使用 Hono、摆盘素材运营路由、C 端目录与代理路由、摆盘素材服务与内存仓储/存储替身。
 * [OUTPUT]: 验证槽位上传签名、素盘必选与器物发布、关键词搜索、图片替换与上下架时间、C 端 ETag/304 目录及本地只读图片代理与路径穿越防护。
 * [POS]: 不依赖外部数据库与 OSS 的摆盘素材全链路单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Hono } from 'hono'
import { AppError } from '../lib/errors.js'
import { handleError } from '../middleware/error-handler.js'
import type {
  PlainPlateRecord,
  PlatingAssetRecord,
  PlatingAssetRepository,
} from '../repositories/plating-asset-repository.js'
import { ADMIN_SESSION_COOKIE_NAME } from '../schemas/admin.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'
import { createPlatingAssetService } from '../services/plating-asset-service.js'
import { createAdminPlatingAssetRoutes } from './admin-plating-asset-routes.js'
import { createCatalogRoutes } from './catalog-routes.js'

const VALID_TOKEN = 'valid-admin-token'
const ADMIN_ID = randomUUID()
const SHA_PLAIN = 'a'.repeat(64)
const SHA_TEXTURE = 'b'.repeat(64)
const SHA_COMPLETE = 'c'.repeat(64)
const SHA_COMPLETE_V2 = 'd'.repeat(64)
const SHA_PLAIN_2 = 'e'.repeat(64)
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
  const plates: PlainPlateRecord[] = []
  let seq = 0

  return {
    rows,
    async createPlain(values) {
      const plate: PlainPlateRecord = {
        id: randomUUID(),
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
        sortOrder: 0,
        innerShape: 'circle',
        vesselType: 'plate',
        shape: 'circle',
        viewAngle: 'top',
        createdBy: null,
        retiredAt: null,
        ...values,
      }
      plates.push(plate)
      return plate
    },
    async updatePlain(id, values) {
      const plate = plates.find((item) => item.id === id)
      if (plate) Object.assign(plate, values)
      return plate && { ...plate, vesselCount: rows.filter((row) => row.plainPlateId === id).length }
    },
    async listPlain() {
      return plates.map((plate) => ({
        ...plate,
        vesselCount: rows.filter((row) => row.plainPlateId === plate.id).length,
      }))
    },
    async create(values) {
      if (rows.some((row) => row.code === values.code)) {
        throw new AppError('PLATING_ASSET_CODE_CONFLICT')
      }
      const plainPlate = plates.find((item) => item.id === values.plainPlateId)
      if (plainPlate?.status !== 'active') throw new AppError('VALIDATION_ERROR')
      seq += 1
      const fallbackNow = new Date(Date.UTC(2026, 11, 30, 10, 0, seq))
      const created: PlatingAssetRecord = {
        id: randomUUID(),
        code: values.code,
        kind: values.kind ?? 'complete_plate',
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
        plainPlateId: values.plainPlateId,
        plainPlate,
        plainObjectKey: plainPlate.objectKey,
        plainImageUrl: plainPlate.imageUrl,
        plainSha256: plainPlate.sha256,
        textureObjectKey: values.textureObjectKey ?? null,
        textureImageUrl: values.textureImageUrl ?? null,
        textureSha256: values.textureSha256 ?? null,
        metaJson: values.metaJson ?? {},
        createdBy: values.createdBy ?? null,
        uploadedAt: values.uploadedAt ?? fallbackNow,
        publishedAt: values.publishedAt ?? null,
        retiredAt: values.retiredAt ?? null,
        createdAt: values.createdAt ?? fallbackNow,
        updatedAt: values.updatedAt ?? fallbackNow,
      }
      rows.push(created)
      return created
    },
    async findById(id) {
      return rows.find((row) => row.id === id)
    },
    async list(filter) {
      const keyword = filter?.q?.toLowerCase()
      return rows
        .filter((row) => {
          if (filter?.kind && row.kind !== filter.kind) return false
          if (filter?.status && row.status !== filter.status) return false
          if (keyword) {
            const matched =
              row.name.toLowerCase().includes(keyword) ||
              (row.nameEn?.toLowerCase().includes(keyword) ?? false) ||
              row.code.toLowerCase().includes(keyword)
            if (!matched) return false
          }
          return true
        })
        .sort((a, b) => {
          if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder
          if (b.createdAt.getTime() !== a.createdAt.getTime()) return b.createdAt.getTime() - a.createdAt.getTime()
          return a.id.localeCompare(b.id)
        })
    },
    async update(id, patch) {
      const target = rows.find((row) => row.id === id)
      if (!target) return undefined
      Object.assign(target, patch)
      return target
    },
  }
}

test('素盘必选与器物发布、槽位上传签名、关键词筛选、图片替换、上下架与 C 端 ETag/304 及本地代理读图', async () => {
  let currentTime = new Date('2026-12-30T10:00:00.000Z')
  const repo = createInMemoryPlatingAssetRepository()
  const storageCalls: Array<{ objectKey: string; contentType: string; contentLength: number }> = []
  const getObjectCalls: string[] = []
  const storedObjects = new Map<string, { bytes: Uint8Array; contentType: string | null }>()
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const platingService = createPlatingAssetService(repo, {
    now: () => currentTime,
    publicAssets: {
      publicBaseUrl: '/api/v1/catalog/assets',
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
        async getObject(objectKey) {
          getObjectCalls.push(objectKey)
          return storedObjects.get(objectKey) ?? null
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

  // 申请三个槽位预签名 PUT URL（素盘、纹理、完整盘 + 缩略图）
  const uploadPlainRes = await app.request('/api/admin/v1/plating-assets/upload-url', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      slot: 'plain',
      sha256: SHA_PLAIN,
      mimeType: 'image/png',
      byteSize: 102400,
    }),
  })
  assert.equal(uploadPlainRes.status, 200)
  const uploadPlain = (await uploadPlainRes.json()) as { objectKey: string; publicUrl: string }
  assert.equal(uploadPlain.objectKey, `plating/plain/${SHA_PLAIN.slice(0, 16)}.png`)
  assert.equal(uploadPlain.publicUrl, `/api/v1/catalog/assets/plating/plain/${SHA_PLAIN.slice(0, 16)}.png`)

  const uploadTextureRes = await app.request('/api/admin/v1/plating-assets/upload-url', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      slot: 'texture',
      sha256: SHA_TEXTURE,
      mimeType: 'image/webp',
      byteSize: 80000,
    }),
  })
  assert.equal(uploadTextureRes.status, 200)
  const uploadTexture = (await uploadTextureRes.json()) as { objectKey: string; publicUrl: string }
  assert.equal(uploadTexture.objectKey, `plating/texture/${SHA_TEXTURE.slice(0, 16)}.webp`)

  // 向后兼容旧 kind 字段（complete_plate -> plating/complete/...）
  const uploadCompleteRes = await app.request('/api/admin/v1/plating-assets/upload-url', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'complete_plate',
      sha256: SHA_COMPLETE,
      mimeType: 'image/png',
      byteSize: 204800,
      thumbSha256: SHA_THUMB,
      thumbMimeType: 'image/webp',
      thumbByteSize: 12000,
    }),
  })
  assert.equal(uploadCompleteRes.status, 200)
  const uploadComplete = (await uploadCompleteRes.json()) as {
    objectKey: string
    publicUrl: string
    upload: { method: string; url: string }
    thumb: { objectKey: string; publicUrl: string; upload: { method: string } } | null
  }
  assert.equal(uploadComplete.objectKey, `plating/complete/${SHA_COMPLETE.slice(0, 16)}.png`)
  assert.equal(uploadComplete.publicUrl, `/api/v1/catalog/assets/plating/complete/${SHA_COMPLETE.slice(0, 16)}.png`)
  assert.equal(uploadComplete.upload.method, 'PUT')
  assert.equal(uploadComplete.thumb?.objectKey, `plating/complete/thumbs/${SHA_THUMB.slice(0, 16)}.webp`)
  assert.equal(storageCalls.length, 4)

  // 写入内存存储并验证本地只读代理端点
  storedObjects.set(uploadComplete.objectKey, { bytes: pngBytes, contentType: 'text/html' })
  const proxyOk = await app.request(uploadComplete.publicUrl)
  assert.equal(proxyOk.status, 200)
  assert.equal(proxyOk.headers.get('Content-Type'), 'image/png')
  assert.equal(proxyOk.headers.get('Cache-Control'), 'public, max-age=31536000, immutable')
  assert.deepEqual(new Uint8Array(await proxyOk.arrayBuffer()), pngBytes)

  // 路径穿越与非 plating/ 前缀一律拒绝，且不触达对象存储
  const getCallsBeforeInvalid = getObjectCalls.length
  const proxyOutside = await app.request('/api/v1/catalog/assets/users/secret-user/media/a.png')
  assert.equal(proxyOutside.status, 400)
  const proxyTraversal = await app.request('/api/v1/catalog/assets/plating/..%2Fusers/secret.png')
  assert.equal(proxyTraversal.status, 400)
  for (const key of [
    'plating/other.txt',
    'plating/complete/%252e%252e%252fsecret.png',
    'plating/complete/0000000000000000.svg',
  ]) {
    const rejected = await app.request(`/api/v1/catalog/assets/${key}`)
    assert.equal(rejected.status, 400)
  }
  assert.equal(getObjectCalls.length, getCallsBeforeInvalid)

  // 不存在的 plating/ 对象返回 404
  const proxyMissing = await app.request('/api/v1/catalog/assets/plating/complete/0000000000000000.png')
  assert.equal(proxyMissing.status, 404)

  // 三图合发创建完整盘（支持相对路径 URL、自动生成 vessel_cloud_<8位>、记录 uploadedAt 与 publishedAt）
  const customUploadedAt = '2026-12-30T09:55:00.000Z'
  const vesselMeta = {
    vesselType: 'plate',
    shape: 'circle',
    innerShape: 'circle',
    material: 'ceramic',
    viewAngle: 'top_down',
    primaryColor: '青色',
    secondaryColors: ['米白', '灰蓝'],
    innerColor: '浅青',
    themePrimaryColor: '#8FB2A8',
    style: 'ceramic',
    pattern: 'kiln_glaze',
    visualComplexity: 'medium',
    patternPlacement: 'rim',
  }
  const headers = { Cookie: adminCookie, 'Content-Type': 'application/json' }
  const plateRes = await app.request('/api/admin/v1/plain-plates', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: '青瓷素盘',
      vesselType: 'plate',
      shape: 'circle',
      viewAngle: 'top_down',
      plainImage: {
        objectKey: uploadPlain.objectKey,
        imageUrl: uploadPlain.publicUrl,
        sha256: SHA_PLAIN,
        mimeType: 'image/png',
        byteSize: 102400,
        width: 1024,
        height: 1024,
      },
    }),
  })
  assert.equal(plateRes.status, 201)
  const {
    plainPlate: { id: plainPlateId },
  } = (await plateRes.json()) as { plainPlate: { id: string } }
  const vesselInput = {
    name: '窑变青瓷盘',
    nameEn: 'Celadon Plate',
    sortOrder: 20,
    uploadedAt: customUploadedAt,
    plainPlateId,
    textureImage: {
      objectKey: uploadTexture.objectKey,
      imageUrl: uploadTexture.publicUrl,
      sha256: SHA_TEXTURE,
    },
    completeImage: {
      objectKey: uploadComplete.objectKey,
      imageUrl: uploadComplete.publicUrl,
      thumbObjectKey: uploadComplete.thumb?.objectKey,
      thumbUrl: uploadComplete.thumb?.publicUrl,
      sha256: SHA_COMPLETE,
      mimeType: 'image/png',
      byteSize: 204800,
      width: 1024,
      height: 1024,
    },
    meta: { ...vesselMeta, shape: 'oval' },
  }
  const missingPlate = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...vesselInput, plainPlateId: undefined }),
  })
  assert.equal(missingPlate.status, 400)
  const createRes = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers,
    body: JSON.stringify(vesselInput),
  })
  assert.equal(createRes.status, 201)
  const created = (
    (await createRes.json()) as {
      asset: Record<string, unknown> & { id: string; code: string }
    }
  ).asset
  assert.match(created.code, /^vessel_cloud_[0-9a-f]{8}$/)
  assert.equal(created.status, 'published')
  assert.equal(created.createdBy, ADMIN_ID)
  assert.equal(created.plainObjectKey, uploadPlain.objectKey)
  assert.equal(created.plainImageUrl, uploadPlain.publicUrl)
  assert.equal(created.plainSha256, SHA_PLAIN)
  assert.equal(created.textureObjectKey, uploadTexture.objectKey)
  assert.equal(created.textureImageUrl, uploadTexture.publicUrl)
  assert.equal(created.textureSha256, SHA_TEXTURE)
  assert.equal(created.imageUrl, uploadComplete.publicUrl)
  assert.equal(created.uploadedAt, customUploadedAt)
  assert.equal(created.publishedAt, currentTime.toISOString())
  assert.equal(created.retiredAt, null)

  // 再创建一个手动 code 的盘子用于排序、关键词搜索和重复 code 冲突校验
  currentTime = new Date('2026-12-30T10:05:00.000Z')
  const createSecondRes = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'vessel_linen_01',
      name: '亚麻粗陶碗',
      nameEn: 'Linen Ceramic Bowl',
      sortOrder: 5,
      plainPlateId,
      textureImage: {
        objectKey: uploadTexture.objectKey,
        imageUrl: uploadTexture.publicUrl,
        sha256: SHA_TEXTURE,
      },
      completeImage: {
        objectKey: `plating/complete/${SHA_PLAIN_2.slice(0, 16)}.png`,
        imageUrl: `https://assets.bita.net.cn/plating/complete/${SHA_PLAIN_2.slice(0, 16)}.png`,
        sha256: SHA_PLAIN_2,
        mimeType: 'image/png',
        byteSize: 150000,
        width: 1024,
        height: 1024,
      },
    }),
  })
  assert.equal(createSecondRes.status, 201)

  // 重复 code 返回 409
  const dupCodeRes = await app.request('/api/admin/v1/plating-assets', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'vessel_linen_01',
      name: '重复碗',
      plainPlateId,
      textureImage: { objectKey: uploadTexture.objectKey, imageUrl: uploadTexture.publicUrl, sha256: SHA_TEXTURE },
      completeImage: {
        objectKey: uploadComplete.objectKey,
        imageUrl: uploadComplete.publicUrl,
        sha256: SHA_COMPLETE,
        mimeType: 'image/png',
        byteSize: 1000,
        width: 512,
        height: 512,
      },
    }),
  })
  assert.equal(dupCodeRes.status, 409)
  assert.equal(((await dupCodeRes.json()) as { code: string }).code, 'PLATING_ASSET_CODE_CONFLICT')

  // 列表排序（sortOrder ASC）与关键词 q 模糊匹配（中文名、英文名、code）
  const listAllRes = await app.request('/api/admin/v1/plating-assets', { headers: { Cookie: adminCookie } })
  assert.equal(listAllRes.status, 200)
  const listAll = (await listAllRes.json()) as { items: Array<{ code: string; sortOrder: number }> }
  assert.deepEqual(
    listAll.items.map((item) => item.sortOrder),
    [5, 20],
  )

  const searchEnRes = await app.request('/api/admin/v1/plating-assets?status=published&q=celadon', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(searchEnRes.status, 200)
  const searchEn = (await searchEnRes.json()) as { items: Array<{ code: string }> }
  assert.deepEqual(
    searchEn.items.map((item) => item.code),
    [created.code],
  )

  const searchCodeRes = await app.request('/api/admin/v1/plating-assets?q=linen_01', {
    headers: { Cookie: adminCookie },
  })
  assert.equal(searchCodeRes.status, 200)
  assert.deepEqual(
    ((await searchCodeRes.json()) as { items: Array<{ code: string }> }).items.map((item) => item.code),
    ['vessel_linen_01'],
  )

  // C 端公开目录返回 vessels + retiredUrls (Record<string, string>) + ETag
  const catalogRes = await app.request('/api/v1/catalog/plating-assets')
  assert.equal(catalogRes.status, 200)
  const etag1 = catalogRes.headers.get('ETag')
  assert.ok(etag1)
  const catalog1 = (await catalogRes.json()) as {
    schemaVersion: number
    catalogVersion: string
    vessels: Array<Record<string, unknown>>
    retiredUrls: Record<string, string>
  }
  assert.equal(catalog1.schemaVersion, 2)
  assert.equal(etag1, `"${catalog1.catalogVersion}"`)
  assert.equal(catalog1.vessels.length, 2)
  assert.deepEqual(catalog1.retiredUrls, {})
  assert.deepEqual(catalog1.vessels[1], {
    ...vesselMeta,
    isPro: false,
    id: created.code,
    name: '窑变青瓷盘',
    nameEn: 'Celadon Plate',
    imageUrl: uploadComplete.publicUrl,
    thumbUrl: uploadComplete.thumb?.publicUrl ?? null,
    plainImageUrl: uploadPlain.publicUrl,
    textureImageUrl: uploadTexture.publicUrl,
    width: 1024,
    height: 1024,
    hasAlpha: true,
    sha256: SHA_COMPLETE,
    plainSha256: SHA_PLAIN,
    textureSha256: SHA_TEXTURE,
    sortOrder: 20,
  })

  // If-None-Match 命中返回 304
  const notModified = await app.request('/api/v1/catalog/plating-assets', {
    headers: { 'If-None-Match': `W/${etag1}` },
  })
  assert.equal(notModified.status, 304)
  assert.equal(notModified.headers.get('ETag'), etag1)

  assert.equal(created.plainPlateName, '青瓷素盘')
  const plates = await app.request('/api/admin/v1/plain-plates', { headers })
  assert.equal(((await plates.json()) as { items: { vesselCount: number }[] }).items[0]?.vesselCount, 2)
  const edit = await app.request(`/api/admin/v1/plain-plates/${plainPlateId}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      shape: 'oval',
      status: 'retired',
      plainImage: {
        objectKey: `plating/plain/${SHA_PLAIN_2.slice(0, 16)}.png`,
        sha256: SHA_PLAIN_2,
        mimeType: 'image/png',
        byteSize: 512,
        width: 512,
        height: 512,
      },
    }),
  })
  assert.equal(edit.status, 200)
  const refreshed = await app.request('/api/v1/catalog/plating-assets', { headers: { 'If-None-Match': etag1 } })
  assert.equal(refreshed.status, 200)
  assert.notEqual(refreshed.headers.get('ETag'), etag1)
  const refreshedCatalog = (await refreshed.json()) as typeof catalog1
  assert.equal(refreshedCatalog.vessels[0]?.plainSha256, SHA_PLAIN_2)
  assert.deepEqual(
    refreshedCatalog.vessels.map((item) => item.shape),
    ['oval', 'oval'],
  )
  // PATCH 替换完整盘图片更新 uploadedAt；软下架更新 retiredAt；重新发布更新 publishedAt
  currentTime = new Date('2026-12-30T11:00:00.000Z')
  const replaceImgRes = await app.request(`/api/admin/v1/plating-assets/${created.id}`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      completeImage: {
        objectKey: `plating/complete/${SHA_COMPLETE_V2.slice(0, 16)}.png`,
        imageUrl: `/api/v1/catalog/assets/plating/complete/${SHA_COMPLETE_V2.slice(0, 16)}.png`,
        sha256: SHA_COMPLETE_V2,
        mimeType: 'image/png',
        byteSize: 210000,
        width: 1024,
        height: 1024,
      },
    }),
  })
  assert.equal(replaceImgRes.status, 200)
  const replaced = ((await replaceImgRes.json()) as { asset: { sha256: string; uploadedAt: string; imageUrl: string } })
    .asset
  assert.equal(replaced.sha256, SHA_COMPLETE_V2)
  assert.equal(replaced.uploadedAt, '2026-12-30T11:00:00.000Z')

  currentTime = new Date('2026-12-30T12:00:00.000Z')
  const retireRes = await app.request(`/api/admin/v1/plating-assets/${created.id}`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'retired', name: '窑变青瓷盘（旧版）' }),
  })
  assert.equal(retireRes.status, 200)
  const retired = ((await retireRes.json()) as { asset: { status: string; retiredAt: string | null } }).asset
  assert.equal(retired.status, 'retired')
  assert.equal(retired.retiredAt, '2026-12-30T12:00:00.000Z')

  // 下架后 C 端目录从 vessels 移出并记录到 retiredUrls[code] = imageUrl，ETag 变化
  const catalogAfterRetireRes = await app.request('/api/v1/catalog/plating-assets', {
    headers: { 'If-None-Match': etag1 },
  })
  assert.equal(catalogAfterRetireRes.status, 200)
  const etag2 = catalogAfterRetireRes.headers.get('ETag')
  assert.notEqual(etag2, etag1)
  const catalog2 = (await catalogAfterRetireRes.json()) as {
    vessels: Array<{ id: string }>
    retiredUrls: Record<string, string>
  }
  assert.deepEqual(
    catalog2.vessels.map((v) => v.id),
    ['vessel_linen_01'],
  )
  assert.deepEqual(catalog2.retiredUrls, {
    [created.code]: replaced.imageUrl,
  })

  // 重新发布清空 retiredAt 并更新 publishedAt
  currentTime = new Date('2026-12-30T13:00:00.000Z')
  const republishRes = await app.request(`/api/admin/v1/plating-assets/${created.id}`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'published' }),
  })
  assert.equal(republishRes.status, 200)
  const republished = (
    (await republishRes.json()) as { asset: { status: string; retiredAt: string | null; publishedAt: string | null } }
  ).asset
  assert.equal(republished.status, 'published')
  assert.equal(republished.retiredAt, null)
  assert.equal(republished.publishedAt, '2026-12-30T13:00:00.000Z')
})
