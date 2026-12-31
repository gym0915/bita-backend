/**
 * [INPUT]: 依赖摆盘素材仓储、公共对象存储适配器及摆盘素材契约。
 * [OUTPUT]: 提供槽位预签名上传、素盘维护、器物继承与发布、搜索筛选、图片替换与上下架更新、C 端带 ETag 目录生成及本地只读素材代理读取服务。
 * [POS]: 运营后台素材管理与 C 端公共目录共用的业务服务层，软下架不删除对象存储原图。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createHash, randomBytes } from 'node:crypto'
import { MEDIA_STORAGE_DEFAULTS } from '../config.js'
import { AppError } from '../lib/errors.js'
import {
  buildPlatingAssetObjectKey,
  buildPublicAssetUrl,
  type ObjectStorage,
  type PresignedUpload,
} from '../lib/object-storage.js'
import type { PlatingAssetRecord, PlatingAssetRepository } from '../repositories/plating-asset-repository.js'
import {
  type CatalogVesselItem,
  PLATING_ASSET_KIND_PREFIX,
  type PlainPlateCreate,
  type PlainPlateQuery,
  type PlainPlateUpdate,
  type PlatingAssetCreateRequest,
  type PlatingAssetDto,
  type PlatingAssetKind,
  type PlatingAssetListQuery,
  type PlatingAssetMimeType,
  type PlatingAssetsCatalogResponseDto,
  type PlatingAssetUpdateRequest,
  type PlatingAssetUploadUrlRequest,
  resolvePlatingAssetSlot,
} from '../schemas/plating-assets.js'

// =============================================================================
// 存储适配器契约与序列化辅助
// =============================================================================

export type PublicAssetsUploadClient = {
  storage: Pick<ObjectStorage, 'createPresignedUpload'> & Partial<Pick<ObjectStorage, 'getObject'>>
  publicBaseUrl: string
  uploadUrlTtlSeconds?: number
  maxBytes?: number
}

export type PlatingAssetUploadTarget = {
  objectKey: string
  publicUrl: string
  upload: PresignedUpload
}

// 仅代理签名服务生成的主图和缩略图，响应类型由文件扩展名决定。
const PUBLIC_IMAGE_KEY = /^plating\/(?:plain|texture|complete)\/(?:thumbs\/)?[a-f0-9]{16}\.(png|jpg|webp)$/

function inheritPlate(record: PlatingAssetRecord) {
  const plate = record.plainPlate
  if (!plate) return record
  const { vesselType, shape, innerShape, viewAngle } = plate
  return {
    ...record,
    plainObjectKey: plate.objectKey,
    plainImageUrl: plate.imageUrl,
    plainSha256: plate.sha256,
    metaJson: { ...record.metaJson, vesselType, shape, innerShape: innerShape ?? undefined, viewAngle },
  }
}
function toDto(row: PlatingAssetRecord): PlatingAssetDto {
  const record = inheritPlate(row)
  return {
    id: record.id,
    plainPlateId: record.plainPlateId,
    plainPlateName: record.plainPlate?.name ?? null,
    code: record.code,
    kind: record.kind,
    name: record.name,
    nameEn: record.nameEn,
    status: record.status,
    sortOrder: record.sortOrder,
    imageUrl: record.imageUrl,
    thumbUrl: record.thumbUrl,
    plainImageUrl: record.plainImageUrl,
    plainObjectKey: record.plainObjectKey,
    plainSha256: record.plainSha256,
    textureImageUrl: record.textureImageUrl,
    textureObjectKey: record.textureObjectKey,
    textureSha256: record.textureSha256,
    objectKey: record.objectKey,
    thumbObjectKey: record.thumbObjectKey,
    sha256: record.sha256,
    mimeType: record.mimeType as PlatingAssetMimeType,
    byteSize: record.byteSize,
    width: record.width,
    height: record.height,
    meta: record.metaJson ?? {},
    createdBy: record.createdBy,
    createdAt: record.createdAt.toISOString(),
    uploadedAt: record.uploadedAt.toISOString(),
    publishedAt: record.publishedAt?.toISOString() ?? null,
    updatedAt: record.updatedAt.toISOString(),
    retiredAt: record.retiredAt?.toISOString() ?? null,
  }
}

function toCatalogVesselItem(record: PlatingAssetRecord): CatalogVesselItem {
  const meta = record.metaJson && typeof record.metaJson === 'object' ? record.metaJson : {}
  const hasAlpha = typeof meta.hasAlpha === 'boolean' ? meta.hasAlpha : true
  const isPro = meta.isPro === true
  return {
    ...meta,
    id: record.code,
    name: record.name,
    nameEn: record.nameEn,
    imageUrl: record.imageUrl,
    thumbUrl: record.thumbUrl,
    plainImageUrl: record.plainImageUrl,
    textureImageUrl: record.textureImageUrl,
    width: record.width,
    height: record.height,
    hasAlpha,
    isPro,
    sha256: record.sha256,
    plainSha256: record.plainSha256,
    textureSha256: record.textureSha256,
    sortOrder: record.sortOrder,
  }
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const entries = keys
    .map((key) => {
      const entryValue = (value as Record<string, unknown>)[key]
      if (entryValue === undefined) return null
      return `${JSON.stringify(key)}:${canonicalJsonStringify(entryValue)}`
    })
    .filter((entry): entry is string => entry !== null)
  return `{${entries.join(',')}}`
}

function generateAssetCode(kind: PlatingAssetKind = 'complete_plate'): string {
  return `${PLATING_ASSET_KIND_PREFIX[kind]}_${randomBytes(4).toString('hex')}`
}

export function matchesIfNoneMatch(ifNoneMatchHeader: string | undefined, etag: string): boolean {
  if (!ifNoneMatchHeader) return false
  const normalize = (raw: string) => raw.trim().replace(/^W\//i, '')
  const target = normalize(etag)
  return ifNoneMatchHeader.split(',').some((candidate) => {
    const trimmed = candidate.trim()
    return trimmed === '*' || normalize(trimmed) === target
  })
}

// =============================================================================
// 摆盘素材业务服务
// =============================================================================

export function createPlatingAssetService(
  repository: PlatingAssetRepository,
  options: {
    publicAssets?: PublicAssetsUploadClient
    now?: () => Date
  } = {},
) {
  const nowFn = options.now ?? (() => new Date())
  const publicAssets = options.publicAssets

  function resolveRequiredImageUrl(provided: string | undefined, objectKey: string, fieldLabel: string): string {
    const resolved = provided ?? (publicAssets ? buildPublicAssetUrl(publicAssets.publicBaseUrl, objectKey) : undefined)
    if (!resolved) throw new AppError('VALIDATION_ERROR', `缺少图片公开访问地址 ${fieldLabel}`)
    return resolved
  }

  function plateImage(image: PlainPlateCreate['plainImage']) {
    return { ...image, imageUrl: resolveRequiredImageUrl(image.imageUrl, image.objectKey, 'plainImage.imageUrl') }
  }
  async function readAsset(id: string) {
    const asset = await repository.findById(id)
    if (!asset) throw new AppError('PLATING_ASSET_NOT_FOUND')
    return { asset: toDto(asset) }
  }
  return {
    async listPlain(query: PlainPlateQuery) {
      return { items: await repository.listPlain(query) }
    },
    async createPlain(adminId: string, { plainImage, code, ...fields }: PlainPlateCreate) {
      const plainPlate = await repository.createPlain({
        ...fields,
        ...plateImage(plainImage),
        code: code ?? generateAssetCode('plain_plate'),
        createdBy: adminId,
      })
      return { plainPlate: { ...plainPlate, vesselCount: 0 } }
    },
    async updatePlain(id: string, { plainImage, ...fields }: PlainPlateUpdate) {
      const now = nowFn()
      const plainPlate = await repository.updatePlain(id, {
        ...fields,
        ...(plainImage ? plateImage(plainImage) : {}),
        updatedAt: now,
        ...(fields.status ? { retiredAt: fields.status === 'retired' ? now : null } : {}),
      })
      if (!plainPlate) throw new AppError('PLATING_ASSET_NOT_FOUND')
      return { plainPlate }
    },
    maxBytes: publicAssets?.maxBytes ?? MEDIA_STORAGE_DEFAULTS.maxBytes,

    async createUploadUrl(
      input: PlatingAssetUploadUrlRequest,
    ): Promise<PlatingAssetUploadTarget & { thumb: PlatingAssetUploadTarget | null }> {
      if (!publicAssets) throw new AppError('PUBLIC_ASSETS_UNAVAILABLE')
      const expiresInSeconds = publicAssets.uploadUrlTtlSeconds ?? MEDIA_STORAGE_DEFAULTS.uploadUrlTtlSeconds
      const slot = resolvePlatingAssetSlot(input)

      const objectKey = buildPlatingAssetObjectKey(slot, input.sha256, input.mimeType, 'main')
      const publicUrl = buildPublicAssetUrl(publicAssets.publicBaseUrl, objectKey)
      const upload = await publicAssets.storage.createPresignedUpload({
        objectKey,
        contentType: input.mimeType,
        contentLength: input.byteSize,
        expiresInSeconds,
        allowOverwrite: true,
      })

      let thumb: PlatingAssetUploadTarget | null = null
      if (input.thumbSha256 && input.thumbMimeType && input.thumbByteSize) {
        const thumbObjectKey = buildPlatingAssetObjectKey(slot, input.thumbSha256, input.thumbMimeType, 'thumb')
        const thumbPublicUrl = buildPublicAssetUrl(publicAssets.publicBaseUrl, thumbObjectKey)
        const thumbUpload = await publicAssets.storage.createPresignedUpload({
          objectKey: thumbObjectKey,
          contentType: input.thumbMimeType,
          contentLength: input.thumbByteSize,
          expiresInSeconds,
          allowOverwrite: true,
        })
        thumb = { objectKey: thumbObjectKey, publicUrl: thumbPublicUrl, upload: thumbUpload }
      }

      return { objectKey, publicUrl, upload, thumb }
    },

    async createAsset(adminId: string, input: PlatingAssetCreateRequest) {
      const now = nowFn()
      const textureImageUrl = resolveRequiredImageUrl(
        input.textureImage.imageUrl,
        input.textureImage.objectKey,
        'textureImage.imageUrl',
      )
      const completeImageUrl = resolveRequiredImageUrl(
        input.completeImage.imageUrl,
        input.completeImage.objectKey,
        'completeImage.imageUrl',
      )
      const thumbObjectKey = input.completeImage.thumbObjectKey ?? null
      const thumbUrl =
        input.completeImage.thumbUrl ??
        (thumbObjectKey && publicAssets ? buildPublicAssetUrl(publicAssets.publicBaseUrl, thumbObjectKey) : null)

      const uploadedAt = input.uploadedAt ? new Date(input.uploadedAt) : now
      const maxAttempts = input.code ? 1 : 3
      let lastError: unknown
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const code = input.code ?? generateAssetCode('complete_plate')
        try {
          const created = await repository.create({
            code,
            kind: 'complete_plate',
            name: input.name,
            nameEn: input.nameEn ?? null,
            status: 'published',
            sortOrder: input.sortOrder,
            objectKey: input.completeImage.objectKey,
            imageUrl: completeImageUrl,
            thumbObjectKey,
            thumbUrl,
            sha256: input.completeImage.sha256,
            mimeType: input.completeImage.mimeType,
            byteSize: input.completeImage.byteSize,
            width: input.completeImage.width,
            height: input.completeImage.height,
            plainPlateId: input.plainPlateId,
            textureObjectKey: input.textureImage.objectKey,
            textureImageUrl,
            textureSha256: input.textureImage.sha256,
            metaJson: input.meta ?? {},
            createdBy: adminId,
            uploadedAt,
            publishedAt: now,
            createdAt: now,
            updatedAt: now,
          })
          return readAsset(created.id)
        } catch (error) {
          lastError = error
          if (input.code || !(error instanceof AppError) || error.code !== 'PLATING_ASSET_CODE_CONFLICT') {
            throw error
          }
        }
      }
      throw lastError
    },

    async listAssets(query: PlatingAssetListQuery) {
      const rows = await repository.list(query)
      return { items: rows.map(toDto) }
    },

    async updateAsset(id: string, input: PlatingAssetUpdateRequest) {
      const existing = await repository.findById(id)
      if (!existing) throw new AppError('PLATING_ASSET_NOT_FOUND')

      const now = nowFn()
      const patch: Parameters<PlatingAssetRepository['update']>[1] = { updatedAt: now }
      if (input.name !== undefined) patch.name = input.name
      if (input.nameEn !== undefined) patch.nameEn = input.nameEn
      if (input.sortOrder !== undefined) patch.sortOrder = input.sortOrder
      if (input.meta !== undefined) patch.metaJson = input.meta
      if (input.status !== undefined) {
        patch.status = input.status
        if (input.status === 'retired') {
          patch.retiredAt = existing.retiredAt ?? now
        } else {
          patch.retiredAt = null
          patch.publishedAt = now
        }
      }

      let imageReplaced = false
      if (input.plainPlateId && input.plainPlateId !== existing.plainPlateId) {
        imageReplaced = true
        patch.plainPlateId = input.plainPlateId
      }
      if (input.textureImage !== undefined) {
        imageReplaced = true
        patch.textureObjectKey = input.textureImage.objectKey
        patch.textureImageUrl = resolveRequiredImageUrl(
          input.textureImage.imageUrl,
          input.textureImage.objectKey,
          'textureImage.imageUrl',
        )
        patch.textureSha256 = input.textureImage.sha256
      }
      if (input.completeImage !== undefined) {
        imageReplaced = true
        const thumbObjectKey = input.completeImage.thumbObjectKey ?? null
        patch.objectKey = input.completeImage.objectKey
        patch.imageUrl = resolveRequiredImageUrl(
          input.completeImage.imageUrl,
          input.completeImage.objectKey,
          'completeImage.imageUrl',
        )
        patch.thumbObjectKey = thumbObjectKey
        patch.thumbUrl =
          input.completeImage.thumbUrl ??
          (thumbObjectKey && publicAssets ? buildPublicAssetUrl(publicAssets.publicBaseUrl, thumbObjectKey) : null)
        patch.sha256 = input.completeImage.sha256
        patch.mimeType = input.completeImage.mimeType
        patch.byteSize = input.completeImage.byteSize
        patch.width = input.completeImage.width
        patch.height = input.completeImage.height
      }
      if (imageReplaced) {
        patch.uploadedAt = now
      }

      const updated = await repository.update(id, patch)
      if (!updated) throw new AppError('PLATING_ASSET_NOT_FOUND')
      return readAsset(updated.id)
    },

    async getCatalog(): Promise<{ etag: string; catalog: PlatingAssetsCatalogResponseDto }> {
      const rows = await repository.list()
      const vessels: CatalogVesselItem[] = []
      const retiredUrls: Record<string, string> = {}

      for (const row of rows) {
        if (row.status === 'retired') {
          retiredUrls[row.code] = row.imageUrl
          continue
        }
        if (row.kind === 'complete_plate') {
          vessels.push(toCatalogVesselItem(inheritPlate(row)))
        }
      }

      const payloadForHash = {
        revisions: rows.map((row) => [row.updatedAt.toISOString(), row.plainPlate?.updatedAt.toISOString()]),
        schemaVersion: 2 as const,
        vessels,
        retiredUrls,
      }
      const digest = createHash('sha256').update(canonicalJsonStringify(payloadForHash)).digest('hex').slice(0, 16)
      const catalogVersion = `v2-${digest}`
      const etag = `"${catalogVersion}"`

      return {
        etag,
        catalog: {
          schemaVersion: 2,
          catalogVersion,
          vessels,
          retiredUrls,
        },
      }
    },

    async getPublicAssetObject(objectKey: string): Promise<{ body: Uint8Array; contentType: string }> {
      const extension = PUBLIC_IMAGE_KEY.exec(objectKey)?.[1]
      if (!extension) {
        throw new AppError('VALIDATION_ERROR', '非法的摆盘素材对象键')
      }
      if (!publicAssets?.storage.getObject) {
        throw new AppError('PUBLIC_ASSETS_UNAVAILABLE')
      }
      const stored = await publicAssets.storage.getObject(objectKey)
      if (!stored) {
        throw new AppError('PLATING_ASSET_NOT_FOUND')
      }
      return {
        body: stored.bytes,
        contentType: extension === 'jpg' ? 'image/jpeg' : `image/${extension}`,
      }
    },
  }
}

export type PlatingAssetService = ReturnType<typeof createPlatingAssetService>
