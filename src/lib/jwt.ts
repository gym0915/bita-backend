/**
 * [INPUT]: 使用 jose 校验 HS256 签名，使用 Zod 校验声明。
 * [OUTPUT]: 签发 Access Token，返回验签后的用户、会话和过期时间。
 * [POS]: 会话业务用已验证的声明查询数据库，再判断令牌是否过期。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { compactVerify, SignJWT } from 'jose'
import { z } from 'zod'
import { AppError } from './errors.js'

const claimsSchema = z
  .strictObject({
    sub: z.uuid(),
    sid: z.uuid(),
    iat: z.number().nonnegative(),
    exp: z.number().positive(),
  })
  .refine(({ iat, exp }) => exp > iat)

export function createAccessTokens(secret: string, ttl: number) {
  const key = new TextEncoder().encode(secret)
  let lastIssuedAt = 0
  return {
    sign(userId: string, sessionId: string) {
      // 使用亚秒精度，确保同一秒内刷新时也签发新令牌。
      lastIssuedAt = Math.max(Date.now() * 1000, lastIssuedAt + 1)
      const now = lastIssuedAt / 1_000_000
      return new SignJWT({ sid: sessionId })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(userId)
        .setIssuedAt(now)
        .setExpirationTime(now + ttl)
        .sign(key)
    },
    async verify(token: string) {
      try {
        const { payload } = await compactVerify(token, key, { algorithms: ['HS256'] })
        return claimsSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)))
      } catch {
        throw new AppError('TOKEN_INVALID')
      }
    },
  }
}
