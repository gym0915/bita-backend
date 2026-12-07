/**
 * [INPUT]: 使用 Node.js 加密模块和 Argon2id。
 * [OUTPUT]: 哈希和校验密码，为刷新和接管生成随机令牌及摘要。
 * [POS]: 业务层的凭证加密边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createHash, randomBytes } from 'node:crypto'
import { Algorithm, hash, verify } from '@node-rs/argon2'

const passwordOptions = { algorithm: Algorithm.Argon2id } as const
// 虚拟哈希只用于消耗与真实账号相同的校验成本。
const dummyHash = "$argon2id$v=19$m=19456,t=2,p=1$2ngg7MoRGFW9Pvx4RDGpWg$YyChKTzn5MVB/45ENQlh4YPFCGC0Khx8+3ZDCuAH+MM"

export function hashPassword(password: string) {
  return hash(password, passwordOptions)
}

export async function verifyPassword(password: string, passwordHash?: string | null) {
  if (passwordHash) return verify(passwordHash, password)
  await verify(dummyHash, password)
  return false
}

export function createOpaqueToken() {
  return randomBytes(32).toString('base64url')
}

export function digestOpaqueToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}
