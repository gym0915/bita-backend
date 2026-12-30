/**
 * [INPUT]: 依赖管理员认证仓储、密码加密/令牌工具及会话 TTL 配置。
 * [OUTPUT]: 提供管理员登录、Cookie 会话鉴权、退出注销及 CLI 管理员建号服务。
 * [POS]: 运营后台认证业务核心，与 HTTP 传输解耦，供路由与 CLI 共同复用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { ADMIN_SESSION_DEFAULTS } from '../config.js'
import { createOpaqueToken, digestOpaqueToken, hashPassword, verifyPassword } from '../lib/crypto.js'
import { AppError } from '../lib/errors.js'
import type { AdminAuthRepository } from '../repositories/admin-auth-repository.js'
import type { AdminProfileDto } from '../schemas/admin.js'

export type AuthenticatedAdmin = AdminProfileDto & {
  sessionId: string
}

export function createAdminAuthService(
  repository: AdminAuthRepository,
  config: { sessionTtlSeconds?: number; now?: () => Date } = {},
) {
  const sessionTtlSeconds = config.sessionTtlSeconds ?? ADMIN_SESSION_DEFAULTS.sessionTtlSeconds
  const nowFn = config.now ?? (() => new Date())

  return {
    sessionTtlSeconds,

    async createAdminUser(input: { username: string; password: string; displayName: string }) {
      const passwordHash = await hashPassword(input.password)
      const created = await repository.createAdminUser({
        username: input.username.trim(),
        passwordHash,
        displayName: input.displayName.trim(),
      })
      return {
        id: created.id,
        username: created.username,
        displayName: created.displayName,
        isActive: created.isActive,
        createdAt: created.createdAt.toISOString(),
      }
    },

    async login(input: { username: string; password: string }) {
      const admin = await repository.findByUsername(input.username.trim())
      const valid = await verifyPassword(input.password, admin?.passwordHash ?? null)
      if (!admin || !valid) throw new AppError('INVALID_CREDENTIALS')
      if (!admin.isActive) throw new AppError('ADMIN_DISABLED')

      const now = nowFn()
      const sessionToken = createOpaqueToken()
      const expiresAt = new Date(now.getTime() + sessionTtlSeconds * 1000)
      await repository.createSessionAndMarkLogin({
        adminUserId: admin.id,
        tokenHash: digestOpaqueToken(sessionToken),
        expiresAt,
        now,
      })

      return {
        sessionToken,
        expiresAt,
        admin: {
          id: admin.id,
          username: admin.username,
          displayName: admin.displayName,
          lastLoginAt: now.toISOString(),
        } satisfies AdminProfileDto,
      }
    },

    async authenticate(sessionToken: string | undefined): Promise<AuthenticatedAdmin> {
      if (!sessionToken) throw new AppError('ADMIN_UNAUTHORIZED')
      const record = await repository.findSessionByTokenHash(digestOpaqueToken(sessionToken))
      const now = nowFn()
      if (
        !record ||
        record.session.revokedAt !== null ||
        record.session.expiresAt.getTime() <= now.getTime() ||
        !record.admin.isActive
      ) {
        throw new AppError('ADMIN_UNAUTHORIZED')
      }
      return {
        id: record.admin.id,
        username: record.admin.username,
        displayName: record.admin.displayName,
        lastLoginAt: record.admin.lastLoginAt?.toISOString() ?? null,
        sessionId: record.session.id,
      }
    },

    async logout(sessionToken: string | undefined) {
      if (sessionToken) {
        await repository.revokeSessionByTokenHash(digestOpaqueToken(sessionToken), nowFn())
      }
      return { ok: true as const }
    },
  }
}

export type AdminAuthService = ReturnType<typeof createAdminAuthService>
