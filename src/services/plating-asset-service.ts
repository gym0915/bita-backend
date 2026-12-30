/**
 * [INPUT]: 依赖摆盘素材仓储、公共对象存储适配器及摆盘素材契约。
 * [OUTPUT]: 提供预签名上传地址签发、落库即发布、列表筛选、软下架更新及带 ETag 的 C 端目录生成服务。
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
  type CatalogPlatingAssetItem,
  PLATING_ASSET_KIND_PREFIX,
  type PlatingAssetCreateRequest,
  type PlatingAssetDto,
  type PlatingAssetKind,
  type PlatingAssetListQuery,
  type PlatingAssetMimeType,
  type PlatingAssetsCatalogResponseDto,
  type PlatingAssetUpdateRequest,
  type PlatingAssetUploadUrlRequest,
} from '../schemas/plating-assets.js'

export type PublicAssetsUploadClient = {
  storage: Pick<ObjectStorage, 'createPresignedUpload'>
  publicBaseUrl: string
  uploadUrlTtlSeconds?: number
  maxBytes?: number
}

export type PlatingAssetUploadTarget = {
  objectKey: string
  publicUrl: string
  upload: PresignedUpload
}

function toDto(record: PlatingAssetRecord): PlatingAssetDto {
  return {
    id: record.id,
    code: record.code,
    kind: record.kind,
    name: record.name,
    nameEn: record.nameEn,
    status: record.status,
    sortOrder: record.sortOrder,
    objectKey: record.objectKey,
    imageUrl: record.imageUrl,
    thumbObjectKey: record.thumbObjectKey,
    thumbUrl: record.thumbUrl,
    sha256: record.sha256,
    mimeType: record.mimeType as PlatingAssetMimeType,
    byteSize: record.byteSize,
    width: record.width,
    height: record.height,
    meta: record.metaJson ?? {},
    createdBy: record.createdBy,
    retiredAt: record.retiredAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

function toCatalogItem(record: PlatingAssetRecord): CatalogPlatingAssetItem {
  const meta = record.metaJson && typeof record.metaJson === 'object' ? record.metaJson : {}
  const hasAlpha = typeof meta.hasAlpha === 'boolean' ? meta.hasAlpha : true
  return {
    ...meta,
    id: record.code,
    name: record.name,
    nameEn: record.nameEn,
    imageUrl: record.imageUrl,
    thumbUrl: record.thumbUrl,
    width: record.width,
    height: record.height,
    hasAlpha,
    sha256: record.sha256,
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

function generateAssetCode(kind: PlatingAssetKind): string {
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

export function createPlatingAssetService(
  repository: PlatingAssetRepository,
  options: {
    publicAssets?: PublicAssetsUploadClient
    now?: () => Date
  } = {},
) {
  const nowFn = options.now ?? (() => new Date())
  const publicAssets = options.publicAssets

  return {
    maxBytes: publicAssets?.maxBytes ?? MEDIA_STORAGE_DEFAULTS.maxBytes,

    async createUploadUrl(
      input: PlatingAssetUploadUrlRequest,
    ): Promise<PlatingAssetUploadTarget & { thumb: PlatingAssetUploadTarget | null }> {
      if (!publicAssets) throw new AppError('PUBLIC_ASSETS_UNAVAILABLE')
      const expiresInSeconds = publicAssets.uploadUrlTtlSeconds ?? MEDIA_STORAGE_DEFAULTS.uploadUrlTtlSeconds

      const objectKey = buildPlatingAssetObjectKey(input.kind, input.sha256, input.mimeType, 'main')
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
        const thumbObjectKey = buildPlatingAssetObjectKey(input.kind, input.thumbSha256, input.thumbMimeType, 'thumb')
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
      const imageUrl =
        input.imageUrl ?? (publicAssets ? buildPublicAssetUrl(publicAssets.publicBaseUrl, input.objectKey) : undefined)
      if (!imageUrl) throw new AppError('VALIDATION_ERROR', '缺少主图公开访问地址 imageUrl')

      const thumbObjectKey = input.thumbObjectKey ?? null
      const thumbUrl =
        input.thumbUrl ??
        (thumbObjectKey && publicAssets ? buildPublicAssetUrl(publicAssets.publicBaseUrl, thumbObjectKey) : null)

      const maxAttempts = input.code ? 1 : 3
      let lastError: unknown
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const code = input.code ?? generateAssetCode(input.kind)
        try {
          const created = await repository.create({
            code,
            kind: input.kind,
            name: input.name,
            nameEn: input.nameEn ?? null,
            status: 'published',
            sortOrder: input.sortOrder,
            objectKey: input.objectKey,
            imageUrl,
            thumbObjectKey,
            thumbUrl,
            sha256: input.sha256,
            mimeType: input.mimeType,
            byteSize: input.byteSize,
            width: input.width,
            height: input.height,
            metaJson: input.meta ?? {},
            createdBy: adminId,
          })
          return { asset: toDto(created) }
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
        patch.retiredAt = input.status === 'retired' ? (existing.retiredAt ?? now) : null
      }

      const updated = await repository.update(id, patch)
      if (!updated) throw new AppError('PLATING_ASSET_NOT_FOUND')
      return { asset: toDto(updated) }
    },

    async getCatalog(): Promise<{ etag: string; catalog: PlatingAssetsCatalogResponseDto }> {
      const rows = await repository.list()
      const plainPlates: CatalogPlatingAssetItem[] = []
      const textures: CatalogPlatingAssetItem[] = []
      const completePlates: CatalogPlatingAssetItem[] = []
      const retiredUrlSet = new Set<string>()

      for (const row of rows) {
        if (row.status === 'retired') {
          retiredUrlSet.add(row.imageUrl)
          if (row.thumbUrl) retiredUrlSet.add(row.thumbUrl)
          continue
        }
        const item = toCatalogItem(row)
        if (row.kind === 'plain_plate') plainPlates.push(item)
        else if (row.kind === 'texture') textures.push(item)
        else completePlates.push(item)
      }

      const retiredUrls = [...retiredUrlSet]
      const payloadForHash = {
        schemaVersion: 2 as const,
        plainPlates,
        textures,
        completePlates,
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
          plainPlates,
          textures,
          completePlates,
          retiredUrls,
        },
      }
    },
  }
}

export type PlatingAssetService = ReturnType<typeof createPlatingAssetService>
