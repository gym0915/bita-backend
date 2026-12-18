/**
 * [INPUT]: 使用 node:http2、jose ES256 签名与 APNs 配置。
 * [OUTPUT]: 提供 APNs HTTP/2 发送器与 mock 发送器，封装 JWT 50 分钟缓存与错误分类。
 * [POS]: 推送发送底层适配器。被 push-dispatcher-service 调用，严禁输出私钥、JWT 或完整 Token。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import http2 from 'node:http2'
import { importPKCS8, SignJWT } from 'jose'
import type { ApnsEnvironment, PushPayload } from '../schemas/devices.js'

const APNS_JWT_CACHE_MS = 50 * 60 * 1000
const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
}

export type ApnsSendRequest = {
  deviceToken: string
  apnsEnvironment: ApnsEnvironment
  bundleId: string
  payload: PushPayload
}

export type ApnsSendResult =
  | { ok: true; status: 200 }
  | {
      ok: false
      status: number
      reason: string
      permanentInvalidToken: boolean
      retryable: boolean
    }

export type ApnsClient = {
  send(request: ApnsSendRequest): Promise<ApnsSendResult>
}

export function classifyApnsResponse(status: number, reason: string): ApnsSendResult {
  if (status === 200) return { ok: true, status: 200 }
  const normalizedReason = reason || `HTTP_${status}`
  if (
    status === 410 ||
    (status === 400 && (normalizedReason === 'BadDeviceToken' || normalizedReason === 'DeviceTokenNotForTopic'))
  ) {
    return {
      ok: false,
      status,
      reason: normalizedReason,
      permanentInvalidToken: true,
      retryable: false,
    }
  }
  if (status === 429 || status >= 500 || status === 0) {
    return {
      ok: false,
      status,
      reason: normalizedReason,
      permanentInvalidToken: false,
      retryable: true,
    }
  }
  return {
    ok: false,
    status,
    reason: normalizedReason,
    permanentInvalidToken: false,
    retryable: false,
  }
}

export function buildApnsBody(payload: PushPayload) {
  return JSON.stringify({
    aps: {
      alert: {
        title: payload.title,
        body: payload.body,
      },
      sound: 'default',
    },
    route: payload.route,
  })
}

export function createMockApnsClient(): ApnsClient {
  return {
    async send() {
      return { ok: true, status: 200 }
    },
  }
}

export function createApnsClient(config: {
  teamId: string
  keyId: string
  privateKeyPem: string
  defaultTopic: string
  timeoutMs?: number
}): ApnsClient {
  const timeoutMs = config.timeoutMs ?? 10_000
  let keyPromise: Promise<Awaited<ReturnType<typeof importPKCS8>>> | null = null
  let cachedJwt: { token: string; issuedAtMs: number } | null = null

  async function getProviderJwt() {
    const nowMs = Date.now()
    if (cachedJwt && nowMs - cachedJwt.issuedAtMs < APNS_JWT_CACHE_MS) {
      return cachedJwt.token
    }
    keyPromise ??= importPKCS8(config.privateKeyPem, 'ES256')
    const key = await keyPromise
    const issuedAtSec = Math.floor(nowMs / 1000)
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: config.keyId })
      .setIssuer(config.teamId)
      .setIssuedAt(issuedAtSec)
      .sign(key)
    cachedJwt = { token, issuedAtMs: nowMs }
    return token
  }

  return {
    async send(request) {
      const jwt = await getProviderJwt()
      const authority = APNS_HOSTS[request.apnsEnvironment]
      const topic = request.bundleId || config.defaultTopic
      const body = buildApnsBody(request.payload)

      return new Promise<ApnsSendResult>((resolve) => {
        let settled = false
        const finish = (result: ApnsSendResult) => {
          if (settled) return
          settled = true
          resolve(result)
        }

        const client = http2.connect(authority)
        client.on('error', () => {
          client.close()
          finish(classifyApnsResponse(0, 'NETWORK_ERROR'))
        })

        const req = client.request({
          ':method': 'POST',
          ':path': `/3/device/${request.deviceToken}`,
          authorization: `bearer ${jwt}`,
          'apns-topic': topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'content-type': 'application/json',
        })

        req.setTimeout(timeoutMs, () => {
          req.close(http2.constants.NGHTTP2_CANCEL)
          client.close()
          finish(classifyApnsResponse(0, 'TIMEOUT'))
        })

        let status = 0
        const chunks: Buffer[] = []
        req.on('response', (headers) => {
          const rawStatus = headers[':status']
          status = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus ?? 0)
        })
        req.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        req.on('error', () => {
          client.close()
          finish(classifyApnsResponse(0, 'NETWORK_ERROR'))
        })
        req.on('end', () => {
          client.close()
          let reason = ''
          if (chunks.length > 0) {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reason?: unknown }
              if (typeof parsed.reason === 'string') reason = parsed.reason
            } catch {
              reason = ''
            }
          }
          finish(classifyApnsResponse(status, reason))
        })

        req.end(body)
      })
    },
  }
}
