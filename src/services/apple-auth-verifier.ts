/**
 * [INPUT]: 使用 jose、Apple 公钥配置和 SHA-256 摘要。
 * [OUTPUT]: 校验身份令牌和 nonce，返回主体与邮箱属性。
 * [POS]: 认证业务的 Apple 信任边界，实例内复用公钥缓存。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { timingSafeEqual } from 'node:crypto'
import { createRemoteJWKSet, errors, type JWTPayload, jwtVerify } from 'jose'
import { APPLE_JWKS_URL_DEFAULT, type getConfig, parseAllowedBundleIds } from '../config.js'
import { digestOpaqueToken } from '../lib/crypto.js'
import { AppError } from '../lib/errors.js'

export type AppleConfig = Partial<
  Pick<ReturnType<typeof getConfig>, 'appleAuthMode' | 'appleAllowedAudiences' | 'appleJwksUrl'>
>

function mockClaims(token: string): JWTPayload {
  const match = /^mock-apple:([^:]+):([^:]*)(?::([^:]+))?$/.exec(token)
  if (!match) throw new AppError('APPLE_TOKEN_INVALID')
  const [, sub, nonce, email] = match
  return { sub, nonce, email, email_verified: !!email, is_private_email: email?.endsWith('@privaterelay.appleid.com') }
}

export function createAppleVerifier(config: AppleConfig) {
  const keys =
    config.appleAuthMode === 'apple'
      ? createRemoteJWKSet(new URL(config.appleJwksUrl ?? APPLE_JWKS_URL_DEFAULT))
      : undefined
  async function claims(token: string) {
    if (config.appleAuthMode === 'mock') return mockClaims(token)
    if (!keys) throw new AppError('APPLE_AUTH_UNAVAILABLE')
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        issuer: 'https://appleid.apple.com',
        audience: config.appleAllowedAudiences ?? parseAllowedBundleIds(),
        requiredClaims: ['exp', 'sub'],
        clockTolerance: 60,
      })
      return payload
    } catch (error) {
      if (
        error instanceof errors.JOSEError &&
        !(error instanceof errors.JWKSTimeout) &&
        !(error instanceof errors.JWKSInvalid) &&
        error.code !== 'ERR_JOSE_GENERIC'
      )
        throw new AppError('APPLE_TOKEN_INVALID')
      throw new AppError('APPLE_AUTH_UNAVAILABLE')
    }
  }
  return async (token: string, rawNonce: string) => {
    const payload = await claims(token)
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) throw new AppError('APPLE_TOKEN_INVALID')
    const expected = Buffer.from(digestOpaqueToken(rawNonce))
    const actual = Buffer.from(typeof payload.nonce === 'string' ? payload.nonce : '')
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      throw new AppError('APPLE_NONCE_MISMATCH')
    const email = typeof payload.email === 'string' ? payload.email.trim() || null : null
    return {
      sub: payload.sub,
      email,
      emailVerified: !!email && (payload.email_verified === true || payload.email_verified === 'true'),
      isPrivateEmail: !!email && (payload.is_private_email === true || payload.is_private_email === 'true'),
    }
  }
}
