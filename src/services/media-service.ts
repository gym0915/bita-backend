/**
 * [INPUT]: 使用媒体仓储、对象存储、文件头校验和媒体签名配置。
 * [OUTPUT]: 提供上传核验、下载签名、安全删除及共用的对象清理回调。
 * [POS]: 驱动媒体资产状态。数据库提交后清理对象。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { getStorageConfig } from '../config.js'
import { AppError } from '../lib/errors.js'
import { matchesImageFileHeader } from '../lib/image-file-header.js'
import { apiLogger } from '../lib/logger.js'
import type { ObjectStorage } from '../lib/object-storage.js'
import type { createMediaRepository } from '../repositories/media-repository.js'
import { type MediaAssetDto, type MediaUploadRequest, mediaMimeTypeSchema } from '../schemas/media.js'

type MediaRepository = ReturnType<typeof createMediaRepository>
type MediaAsset = NonNullable<Awaited<ReturnType<MediaRepository['findAssetByIdForUser']>>>
type MediaConfig = Pick<
  ReturnType<typeof getStorageConfig>,
  'uploadUrlTtlSeconds' | 'downloadUrlTtlSeconds' | 'maxBytes'
>

function toDto(asset: MediaAsset): MediaAssetDto {
  const { id, sha256, mimeType, byteSize, width, height, purpose, status, verifiedAt, createdAt } = asset
  return {
    id,
    sha256,
    mimeType,
    byteSize,
    width,
    height,
    purpose,
    status,
    verifiedAt: verifiedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
  }
}

export function createMediaObjectCleanup(
  repo: Pick<MediaRepository, 'markStorageDeleted'>,
  storage: Pick<ObjectStorage, 'deleteObject'>,
) {
  return async function cleanUpObject(assetId: string, objectKey: string) {
    try {
      await storage.deleteObject(objectKey)
      await repo.markStorageDeleted(assetId)
    } catch {
      apiLogger.warn({ event: 'media_cleanup_deferred', errorCode: 'MEDIA_CLEANUP_DEFERRED' })
    }
  }
}

export function createMediaService(repo: MediaRepository, storage: ObjectStorage, config: MediaConfig) {
  const cleanUpObject = createMediaObjectCleanup(repo, storage)
  return {
    async requestUpload(userId: string, input: MediaUploadRequest) {
      const existing = await repo.findReadyAssetBySha256(userId, input.sha256)
      if (existing) return { status: 'reused' as const, asset: toDto(existing), upload: null }

      const asset = await repo.createPendingAsset({ ...input, userId })
      const upload = await storage.createPresignedUpload({
        objectKey: asset.objectKey,
        contentType: asset.mimeType,
        contentLength: asset.byteSize,
        expiresInSeconds: config.uploadUrlTtlSeconds,
      })
      return { status: 'upload_required' as const, asset: toDto(asset), upload }
    },

    async completeUpload(userId: string, assetId: string) {
      const asset = await repo.findAssetByIdForUser(userId, assetId)
      if (!asset) throw new AppError('MEDIA_NOT_FOUND')
      if (asset.status === 'deleted' || asset.deletedAt !== null) throw new AppError('MEDIA_DELETED')
      if (asset.status === 'ready') return { asset: toDto(asset), deduplicated: false }

      const head = await storage.headObject(asset.objectKey)
      if (!head) throw new AppError('MEDIA_OBJECT_MISSING')
      const contentType = head.contentType?.split(';', 1)[0]?.trim().toLowerCase()
      if (
        !(head.contentLength > 0 && head.contentLength <= config.maxBytes && head.contentLength === asset.byteSize) ||
        !mediaMimeTypeSchema.safeParse(contentType).success ||
        contentType !== asset.mimeType
      ) {
        throw new AppError('MEDIA_VERIFICATION_FAILED')
      }

      const object = await storage.getObject(asset.objectKey)
      if (!object) throw new AppError('MEDIA_OBJECT_MISSING')
      if (object.bytes.length !== asset.byteSize || !matchesImageFileHeader(object.bytes, asset.mimeType)) {
        throw new AppError('MEDIA_VERIFICATION_FAILED')
      }

      const result = await repo.markAssetReady(userId, asset.id, new Date())
      if (!result) throw new AppError('MEDIA_DELETED')
      if (result.deduplicated) await cleanUpObject(asset.id, result.redundantObjectKey)
      const { purpose, mimeType, byteSize } = asset
      apiLogger.info({ event: 'media_upload_completed', purpose, mimeType, byteSize })
      return { asset: toDto(result.asset), deduplicated: result.deduplicated }
    },

    async createDownloadUrls(userId: string, assetIds: readonly string[]) {
      const uniqueIds = [...new Set(assetIds.map((id) => id.toLowerCase()))]
      const assets = await repo.findReadyAssetsByIdsForUser(userId, uniqueIds)
      const assetsById = new Map(assets.map((asset) => [asset.id, asset]))
      const items = await Promise.all(
        uniqueIds.map(async (assetId) => {
          const asset = assetsById.get(assetId)
          if (!asset) return { assetId, status: 'unavailable' as const }

          const { url, expiresAt } = await storage.createPresignedDownload({
            objectKey: asset.objectKey,
            expiresInSeconds: config.downloadUrlTtlSeconds,
          })
          const { mimeType, byteSize, width, height, sha256 } = asset
          return { assetId, status: 'ok' as const, url, expiresAt, mimeType, byteSize, width, height, sha256 }
        }),
      )
      return { items }
    },

    async deleteAsset(userId: string, assetId: string) {
      const result = await repo.deleteAssetIfUnreferenced(userId, assetId)
      if (result.status === 'not_found') throw new AppError('MEDIA_NOT_FOUND')
      if (result.status === 'in_use') {
        throw new AppError('MEDIA_IN_USE', undefined, { referenceCount: result.referenceCount })
      }
      const { id, objectKey } = result.asset
      if (result.status === 'deleted' || result.asset.storageDeletedAt === null) await cleanUpObject(id, objectKey)
      return { assetId: id, status: 'deleted' as const }
    },
  }
}
