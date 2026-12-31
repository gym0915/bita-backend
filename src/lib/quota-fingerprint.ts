/**
 * [INPUT]: 使用 Node.js 加密模块 node:crypto 执行 HMAC-SHA256 与密钥派生。
 * [OUTPUT]: 提供不可逆第三方身份额度指纹哈希函数，隔离明文主体与反滥用存储。
 * [POS]: 账号注销结转与重登识别共用的无 PII 脱敏指纹计算边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createHash, createHmac } from 'node:crypto'

const FALLBACK_KEY_DOMAIN = 'bita:quota-fingerprint:v1:'

export function resolveQuotaFingerprintSecret(options: {
  quotaFingerprintSecret?: string
  jwtSecret?: string
}): string {
  if (options.quotaFingerprintSecret) return options.quotaFingerprintSecret
  if (options.jwtSecret) {
    return createHash('sha256').update(`${FALLBACK_KEY_DOMAIN}${options.jwtSecret}`).digest('hex')
  }
  throw new Error('缺少 QUOTA_FINGERPRINT_SECRET 或 JWT_SECRET，无法计算身份指纹')
}

export function computeQuotaIdentityHash(provider: string, providerSubject: string, secret: string): string {
  return createHmac('sha256', secret).update(`${provider}:${providerSubject}`).digest('hex')
}
