/**
 * [INPUT]: 使用 Zod 校验 Apple 与开发登录、接管、刷新和建号输入。
 * [OUTPUT]: 提供认证入口共用的校验规则。
 * [POS]: HTTP 路由和脚本在调用业务层前校验输入。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

const account = z.string().trim().min(1)
const password = z.string().min(1)

export const appleLoginSchema = z.object({
  identityToken: z.string().min(1),
  rawNonce: z.string().min(32).max(128),
  installationId: z.uuid(),
  displayName: z.string().trim().max(64).optional(),
})
export const devLoginSchema = z.object({ account, password, installationId: z.uuid() })
export const createUserSchema = z.object({ account, password, displayName: z.string().trim().min(1) })
export const refreshSchema = z.object({ refreshToken: z.string() })
export const opaqueTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const takeoverSchema = z.object({ takeoverToken: z.string(), installationId: z.uuid() })
