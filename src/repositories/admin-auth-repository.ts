/**
 * [INPUT]: 使用 Drizzle 连接与 admin_users、admin_sessions 表。
 * [OUTPUT]: 提供管理员账号查询与创建、会话签发与登录时间更新、会话联表校验及撤销仓储接口。
 * [POS]: 运营后台认证服务访问 PostgreSQL 的唯一数据层边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, isNull } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { adminSessions, adminUsers } from '../db/schema.js'
import { AppError } from '../lib/errors.js'

type Database = ReturnType<typeof createDatabase>['db']

export type AdminUserRecord = typeof adminUsers.$inferSelect
export type AdminSessionWithUser = {
  session: typeof adminSessions.$inferSelect
  admin: AdminUserRecord
}

export interface AdminAuthRepository {
  findByUsername(username: string): Promise<AdminUserRecord | undefined>
  createAdminUser(input: { username: string; passwordHash: string; displayName: string }): Promise<AdminUserRecord>
  createSessionAndMarkLogin(input: {
    adminUserId: string
    tokenHash: string
    expiresAt: Date
    now: Date
  }): Promise<{ sessionId: string }>
  findSessionByTokenHash(tokenHash: string): Promise<AdminSessionWithUser | undefined>
  revokeSessionByTokenHash(tokenHash: string, now: Date): Promise<void>
}

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const direct = (error as { code?: string }).code
  const cause = (error.cause as { code?: string } | undefined)?.code
  return direct === '23505' || cause === '23505'
}

export function createAdminAuthRepository(db: Database): AdminAuthRepository {
  return {
    async findByUsername(username) {
      const [record] = await db.select().from(adminUsers).where(eq(adminUsers.username, username)).limit(1)
      return record
    },

    async createAdminUser({ username, passwordHash, displayName }) {
      try {
        const [created] = await db.insert(adminUsers).values({ username, passwordHash, displayName }).returning()
        if (!created) throw new Error('管理员账号创建失败')
        return created
      } catch (error) {
        if (isUniqueViolation(error)) throw new AppError('ADMIN_USERNAME_TAKEN')
        throw error
      }
    },

    async createSessionAndMarkLogin({ adminUserId, tokenHash, expiresAt, now }) {
      return db.transaction(async (tx) => {
        const [session] = await tx
          .insert(adminSessions)
          .values({ adminUserId, tokenHash, expiresAt })
          .returning({ id: adminSessions.id })
        await tx.update(adminUsers).set({ lastLoginAt: now, updatedAt: now }).where(eq(adminUsers.id, adminUserId))
        if (!session) throw new Error('管理员会话创建失败')
        return { sessionId: session.id }
      })
    },

    async findSessionByTokenHash(tokenHash) {
      const [record] = await db
        .select({ session: adminSessions, admin: adminUsers })
        .from(adminSessions)
        .innerJoin(adminUsers, eq(adminSessions.adminUserId, adminUsers.id))
        .where(eq(adminSessions.tokenHash, tokenHash))
        .limit(1)
      return record
    },

    async revokeSessionByTokenHash(tokenHash, now) {
      await db
        .update(adminSessions)
        .set({ revokedAt: now })
        .where(and(eq(adminSessions.tokenHash, tokenHash), isNull(adminSessions.revokedAt)))
    },
  }
}
