/**
 * [INPUT]: 使用 S3 双端点配置、AWS SDK 和媒体 MIME 白名单。
 * [OUTPUT]: 生成媒体与摆盘公共素材对象键及公开地址。提供按端点兼容性生成的 PUT 签名、下载签名、核验、限量读取和可取消的删除。
 * [POS]: 内部端点执行对象操作。对外端点仅用于签名。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Readable } from 'node:stream'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { z } from 'zod'
import type { getStorageConfig } from '../config.js'
import { MEDIA_MIME_TO_EXTENSION, type MediaMimeType, mediaMimeTypeSchema } from '../schemas/media.js'
import {
  PLATING_ASSET_KIND_TO_SLOT,
  type PlatingAssetKind,
  type PlatingAssetMimeType,
  type PlatingAssetSlot,
  platingAssetKindSchema,
  platingAssetSlotSchema,
} from '../schemas/plating-assets.js'

export type PresignedUpload = {
  method: 'PUT'
  url: string
  headers: Record<string, string>
  expiresAt: string
}

export type PresignedDownload = {
  url: string
  expiresAt: string
}

export type StoredObjectHead = {
  contentLength: number
  contentType: string | null
  etag: string | null
}

export interface ObjectStorage {
  createPresignedUpload(input: {
    objectKey: string
    contentType: string
    contentLength: number
    expiresInSeconds?: number
    allowOverwrite?: boolean
  }): Promise<PresignedUpload>
  createPresignedDownload(input: { objectKey: string; expiresInSeconds?: number }): Promise<PresignedDownload>
  headObject(objectKey: string): Promise<StoredObjectHead | null>
  getObject(objectKey: string): Promise<{ bytes: Uint8Array; contentType: string | null } | null>
  deleteObject(objectKey: string, signal?: AbortSignal): Promise<void>
}

const objectIdSchema = z.uuid()

export function buildMediaObjectKey(userId: string, assetId: string, mimeType: MediaMimeType): string {
  if (!objectIdSchema.safeParse(userId).success || !objectIdSchema.safeParse(assetId).success) {
    throw new Error('媒体对象键的账号或资产 ID 无效')
  }
  const validMime = mediaMimeTypeSchema.safeParse(mimeType)
  if (!validMime.success) throw new Error('媒体对象键的 MIME 类型无效')
  return `users/${userId}/media/${assetId}.${MEDIA_MIME_TO_EXTENSION[validMime.data]}`
}

export function buildPlatingAssetObjectKey(
  slotOrKind: PlatingAssetSlot | PlatingAssetKind,
  sha256: string,
  mimeType: PlatingAssetMimeType,
  variant: 'main' | 'thumb' = 'main',
): string {
  let slot: PlatingAssetSlot
  if (platingAssetSlotSchema.safeParse(slotOrKind).success) {
    slot = slotOrKind as PlatingAssetSlot
  } else if (platingAssetKindSchema.safeParse(slotOrKind).success) {
    slot = PLATING_ASSET_KIND_TO_SLOT[slotOrKind as PlatingAssetKind]
  } else {
    throw new Error('摆盘素材槽位无效')
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('摆盘素材 SHA-256 无效')
  const ext = MEDIA_MIME_TO_EXTENSION[mimeType]
  if (!ext) throw new Error('摆盘素材 MIME 类型无效')
  const prefix = sha256.slice(0, 16)
  return variant === 'thumb' ? `plating/${slot}/thumbs/${prefix}.${ext}` : `plating/${slot}/${prefix}.${ext}`
}

export function buildPublicAssetUrl(publicBaseUrl: string, objectKey: string): string {
  const base = publicBaseUrl.replace(/\/+$/, '')
  const key = objectKey.replace(/^\/+/, '')
  return `${base}/${key}`
}

function isMissingObject(error: unknown) {
  return (
    error instanceof S3ServiceException &&
    (error.$metadata.httpStatusCode === 404 || error.name === 'NotFound' || error.name === 'NoSuchKey')
  )
}

export function createS3ObjectStorage(config: ReturnType<typeof getStorageConfig>): ObjectStorage {
  const clientSettings = {
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
  } as const
  const internalClient = new S3Client({ ...clientSettings, endpoint: config.internalEndpoint })
  const publicClient = new S3Client({ ...clientSettings, endpoint: config.publicEndpoint })

  // 阿里云 OSS 的 S3 接口不支持条件 PUT。
  const isAliyunOss = [config.publicEndpoint, config.internalEndpoint].some((endpoint) =>
    new URL(endpoint).hostname.endsWith('.aliyuncs.com'),
  )

  async function presign(
    command: PutObjectCommand | GetObjectCommand,
    expiresIn: number,
    signableHeaders?: Set<string>,
  ) {
    if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 604800) {
      throw new Error('对象存储签名有效期无效')
    }
    try {
      // SigV4 按整秒记录签名时间。响应使用相同的到期时刻。
      const signingDate = new Date(Math.floor(Date.now() / 1000) * 1000)
      const url = await getSignedUrl(publicClient, command, { expiresIn, signingDate, signableHeaders })
      const expiresAt = new Date(signingDate.getTime() + expiresIn * 1000).toISOString()
      return { url, expiresAt }
    } catch {
      throw new Error('对象存储签名失败')
    }
  }

  return {
    async createPresignedUpload({ objectKey, contentType, contentLength, expiresInSeconds, allowOverwrite = false }) {
      if (!mediaMimeTypeSchema.safeParse(contentType).success) {
        throw new Error('对象上传 MIME 类型无效')
      }
      if (!Number.isInteger(contentLength) || contentLength <= 0 || contentLength > config.maxBytes) {
        throw new Error('对象上传字节数无效')
      }
      const headers: PresignedUpload['headers'] = {
        'Content-Type': contentType,
        'Content-Length': String(contentLength),
      }
      if (!isAliyunOss && !allowOverwrite) headers['If-None-Match'] = '*'
      const command = new PutObjectCommand({
        Bucket: config.bucket,
        Key: objectKey,
        ContentType: contentType,
        ContentLength: contentLength,
        IfNoneMatch: headers['If-None-Match'],
      })
      const signed = await presign(
        command,
        expiresInSeconds ?? config.uploadUrlTtlSeconds,
        new Set(Object.keys(headers).map((name) => name.toLowerCase())),
      )
      return {
        method: 'PUT',
        ...signed,
        headers,
      }
    },

    createPresignedDownload({ objectKey, expiresInSeconds }) {
      const command = new GetObjectCommand({ Bucket: config.bucket, Key: objectKey })
      return presign(command, expiresInSeconds ?? config.downloadUrlTtlSeconds)
    },

    async headObject(objectKey) {
      try {
        const result = await internalClient.send(new HeadObjectCommand({ Bucket: config.bucket, Key: objectKey }))
        if (result.ContentLength === undefined) throw new Error()
        return {
          contentLength: result.ContentLength,
          contentType: result.ContentType ?? null,
          etag: result.ETag ?? null,
        }
      } catch (error) {
        if (isMissingObject(error)) return null
        throw new Error('对象存储核验失败')
      }
    },

    async getObject(objectKey) {
      let body: Readable | undefined
      try {
        const result = await internalClient.send(new GetObjectCommand({ Bucket: config.bucket, Key: objectKey }))
        if (!(result.Body instanceof Readable)) throw new Error()
        body = result.Body
        if (result.ContentLength !== undefined && result.ContentLength > config.maxBytes) throw new Error()

        const chunks: Buffer[] = []
        let length = 0
        for await (const value of body) {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
          length += chunk.length
          if (length > config.maxBytes) throw new Error()
          chunks.push(chunk)
        }
        return { bytes: Buffer.concat(chunks, length), contentType: result.ContentType ?? null }
      } catch (error) {
        body?.destroy()
        if (isMissingObject(error)) return null
        throw new Error('对象存储读取失败')
      }
    },

    async deleteObject(objectKey, signal) {
      try {
        await internalClient.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: objectKey }), {
          abortSignal: signal,
        })
      } catch (error) {
        if (!isMissingObject(error)) throw new Error('对象存储删除失败')
      }
    },
  }
}
