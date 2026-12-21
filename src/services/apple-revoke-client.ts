/**
 * [INPUT]: 使用 jose ES256 签名、Apple 认证与撤销配置和 fetch 客户端。
 * [OUTPUT]: 提供 createAppleRevokeClient，通过授权码执行 Apple /auth/token 换取与 /auth/revoke 撤销。
 * [POS]: 账号注销业务的 Apple 外部撤销边界，仅在内存中流转临时令牌，不落库且不输出敏感信息。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { importPKCS8, SignJWT } from 'jose'
import { APPLE_CLIENT_ID_DEFAULT, type getConfig } from '../config.js'
import { AppError } from '../lib/errors.js'
import type { AppleRevokeStatus } from '../schemas/account-deletion.js'

// =============================================================================
// 常量与类型定义
// =============================================================================

export const APPLE_TOKEN_URL_DEFAULT = 'https://appleid.apple.com/auth/token'
export const APPLE_REVOKE_URL_DEFAULT = 'https://appleid.apple.com/auth/revoke'

const APPLE_AUDIENCE = 'https://appleid.apple.com'
const APPLE_CLIENT_SECRET_TTL_SECONDS = 300
const APPLE_REVOKE_STEP_TIMEOUT_MS = 8_000

const MOCK_REVOKE_EXPIRED_CODE = 'mock-revoke-expired'
const MOCK_REVOKE_FAIL_CODE = 'mock-revoke-fail'

type RevokeResult = Exclude<AppleRevokeStatus, 'not_applicable'>

export type AppleRevokeClientConfig = Partial<
  Pick<
    ReturnType<typeof getConfig>,
    'appleAuthMode' | 'appleTeamId' | 'appleClientId' | 'appleKeyId' | 'applePrivateKeyPem'
  >
> & {
  timeoutMs?: number
  fetchFn?: typeof fetch
}

export type AppleRevokeClient = {
  revokeByAuthorizationCode(authorizationCode: string): Promise<RevokeResult>
}

type AppleTokenPayload = {
  refresh_token?: unknown
  access_token?: unknown
  error?: unknown
}

// =============================================================================
// HTTP 与响应解析工具
// =============================================================================

async function postFormWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  params: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; body: AppleTokenPayload | null }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchFn(url, {
      redirect: 'error',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
      signal: controller.signal,
    })
    if ('code' in params) return { status: response.status, body: await parseJsonObject(response) }
    await response.body?.cancel()
    return { status: response.status, body: null }
  } catch {
    throw new AppError('APPLE_REVOKE_FAILED')
  } finally {
    clearTimeout(timer)
  }
}

async function parseJsonObject(response: Response): Promise<AppleTokenPayload | null> {
  try {
    const text = await response.text()
    if (!text) return null
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as AppleTokenPayload)
      : null
  } catch {
    return null
  }
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

// =============================================================================
// Apple 令牌撤销客户端工厂
// =============================================================================

export function createAppleRevokeClient(config: AppleRevokeClientConfig): AppleRevokeClient {
  const mode = config.appleAuthMode ?? 'disabled'
  const timeoutMs = config.timeoutMs ?? APPLE_REVOKE_STEP_TIMEOUT_MS
  const fetchFn = config.fetchFn ?? fetch

  let keyPromise: Promise<Awaited<ReturnType<typeof importPKCS8>>> | null = null

  async function signClientSecret(teamId: string, clientId: string, keyId: string, privateKeyPem: string) {
    try {
      keyPromise ??= importPKCS8(privateKeyPem, 'ES256')
      const key = await keyPromise
      const nowSec = Math.floor(Date.now() / 1000)
      return await new SignJWT({})
        .setProtectedHeader({ alg: 'ES256', kid: keyId })
        .setIssuer(teamId)
        .setSubject(clientId)
        .setAudience(APPLE_AUDIENCE)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + APPLE_CLIENT_SECRET_TTL_SECONDS)
        .sign(key)
    } catch {
      keyPromise = null
      throw new AppError('APPLE_REVOKE_FAILED')
    }
  }

  return {
    async revokeByAuthorizationCode(authorizationCode: string): Promise<RevokeResult> {
      if (mode === 'disabled') {
        throw new AppError('APPLE_AUTH_UNAVAILABLE')
      }

      const code = authorizationCode.trim()
      if (!code) {
        throw new AppError('ACCOUNT_REAUTH_REQUIRED')
      }

      if (mode === 'mock') {
        if (code === MOCK_REVOKE_EXPIRED_CODE) throw new AppError('APPLE_REAUTH_EXPIRED')
        if (code === MOCK_REVOKE_FAIL_CODE) throw new AppError('APPLE_REVOKE_FAILED')
        return 'skipped_mock'
      }

      const teamId = config.appleTeamId?.trim()
      const clientId = config.appleClientId?.trim() || APPLE_CLIENT_ID_DEFAULT
      const keyId = config.appleKeyId?.trim()
      const privateKeyPem = config.applePrivateKeyPem
      if (!teamId || !keyId || !privateKeyPem) {
        throw new AppError('APPLE_REVOKE_FAILED')
      }

      const clientSecret = await signClientSecret(teamId, clientId, keyId, privateKeyPem)

      // 步骤 1：用一次性 authorizationCode 换取 refresh_token（无则回退 access_token）
      const tokenResponse = await postFormWithTimeout(
        fetchFn,
        APPLE_TOKEN_URL_DEFAULT,
        {
          client_id: clientId,
          client_secret: clientSecret,
          code,
          grant_type: 'authorization_code',
        },
        timeoutMs,
      )
      const tokenBody = tokenResponse.body

      if (tokenResponse.status !== 200) {
        if (tokenResponse.status === 400 && tokenBody?.error === 'invalid_grant') {
          throw new AppError('APPLE_REAUTH_EXPIRED')
        }
        throw new AppError('APPLE_REVOKE_FAILED')
      }

      const refreshToken = readNonEmptyString(tokenBody?.refresh_token)
      const accessToken = readNonEmptyString(tokenBody?.access_token)
      const tokenToRevoke = refreshToken ?? accessToken
      const tokenTypeHint = refreshToken ? 'refresh_token' : 'access_token'
      if (!tokenToRevoke) {
        throw new AppError('APPLE_REVOKE_FAILED')
      }

      // 步骤 2：立即撤销已换取的 Apple 令牌
      const revokeResponse = await postFormWithTimeout(
        fetchFn,
        APPLE_REVOKE_URL_DEFAULT,
        {
          client_id: clientId,
          client_secret: clientSecret,
          token: tokenToRevoke,
          token_type_hint: tokenTypeHint,
        },
        timeoutMs,
      )

      if (revokeResponse.status !== 200) {
        throw new AppError('APPLE_REVOKE_FAILED')
      }

      return 'succeeded'
    },
  }
}
