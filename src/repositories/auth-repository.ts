/**
 * [INPUT]: 使用 Drizzle 连接及账号、会话与接管凭证表。
 * [OUTPUT]: 按 Apple 主体建号，查询身份和会话，按统一锁序执行会话变更与设备停用。
 * [POS]: 认证业务访问 PostgreSQL 的入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import {
  refreshSessions,
  rotatedRefreshTokens,
  sessionTakeovers,
  userDevices,
  userIdentities,
  users,
} from '../db/schema.js'

const devProvider = 'dev_password'
type Database = ReturnType<typeof createDatabase>['db']
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

type AppleEmail = Pick<typeof userIdentities.$inferSelect, 'email' | 'emailVerified' | 'isPrivateEmail'>
const profile = {
  account: sql<
    string | null
  >`case when ${userIdentities.provider} = 'dev_password' then ${userIdentities.providerSubject} end`,
  provider: userIdentities.provider,
  email: userIdentities.email,
  isPrivateEmail: userIdentities.isPrivateEmail,
}

function lockUser(tx: Transaction, userId: string) {
  return tx.select().from(users).where(eq(users.id, userId)).for('update')
}

function incrementSessionVersion(tx: Transaction, userId: string) {
  return tx
    .update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(eq(users.id, userId))
}

async function revokeSession(
  tx: Transaction,
  userId: string,
  sessionId: string,
  reason: 'logout' | 'token_reuse' | 'expired' | 'relogin' | 'takeover' | 'account_deleted',
  now: Date,
) {
  const revoked = await tx
    .update(refreshSessions)
    .set({ revokedAt: now, revokedReason: reason })
    .where(
      and(
        eq(refreshSessions.userId, userId),
        eq(refreshSessions.id, sessionId),
        isNull(refreshSessions.revokedAt),
        reason === 'logout' ? gt(refreshSessions.expiresAt, now) : undefined,
      ),
    )
    .returning({ id: refreshSessions.id })
  if (revoked.length > 0) {
    await tx
      .update(userDevices)
      .set({
        enabled: false,
        disabledReason: reason === 'logout' || reason === 'account_deleted' ? reason : 'session_revoked',
        disabledAt: now,
        updatedAt: now,
      })
      .where(and(eq(userDevices.sessionId, sessionId), eq(userDevices.enabled, true)))
  }
  return revoked
}

async function lockSessionState(tx: Transaction, userId: string) {
  const [user] = await lockUser(tx, userId)
  const [session] = await tx
    .select()
    .from(refreshSessions)
    .where(and(eq(refreshSessions.userId, userId), isNull(refreshSessions.revokedAt)))
    .for('update')
  return {
    user,
    session,
    revoke: (sessionId: string, reason: 'expired' | 'relogin' | 'takeover' | 'account_deleted', now: Date) =>
      revokeSession(tx, userId, sessionId, reason, now),
    async createSession(values: Omit<typeof refreshSessions.$inferInsert, 'userId'>) {
      await incrementSessionVersion(tx, userId)
      await tx.insert(refreshSessions).values({ ...values, userId })
    },
    async replaceTakeover(values: Omit<typeof sessionTakeovers.$inferInsert, 'userId'>, now: Date) {
      await tx
        .update(sessionTakeovers)
        .set({ consumedAt: now })
        .where(
          and(
            eq(sessionTakeovers.userId, userId),
            eq(sessionTakeovers.installationId, values.installationId),
            isNull(sessionTakeovers.consumedAt),
          ),
        )
      await tx.insert(sessionTakeovers).values({ ...values, userId })
    },
    async lockTakeover(tokenHash: string) {
      const [takeover] = await tx
        .select()
        .from(sessionTakeovers)
        .where(and(eq(sessionTakeovers.userId, userId), eq(sessionTakeovers.tokenHash, tokenHash)))
        .for('update')
      return takeover
    },
    consumeTakeover: (id: string, now: Date) =>
      tx.update(sessionTakeovers).set({ consumedAt: now }).where(eq(sessionTakeovers.id, id)),
    async fillAppleEmail(sub: string, details: AppleEmail) {
      await tx
        .update(userIdentities)
        .set({ ...details, updatedAt: new Date() })
        .where(
          and(
            eq(userIdentities.userId, userId),
            eq(userIdentities.provider, 'apple'),
            eq(userIdentities.providerSubject, sub),
            isNull(userIdentities.email),
          ),
        )
    },
    async profile() {
      const [identity] = await tx.select(profile).from(userIdentities).where(eq(userIdentities.userId, userId)).limit(1)
      return identity
    },
  }
}

export type LockedSession = Awaited<ReturnType<typeof lockSessionState>>

export function createAuthRepository(db: Database) {
  return {
    async resolveAppleUser(sub: string, details: AppleEmail, displayName: string) {
      async function lookup() {
        const [record] = await db
          .select({ userId: userIdentities.userId })
          .from(userIdentities)
          .where(and(eq(userIdentities.provider, 'apple'), eq(userIdentities.providerSubject, sub)))
        return record
      }
      const existing = await lookup()
      if (existing) return existing
      try {
        return await db.transaction(async (tx) => {
          const [{ id: userId }] = await tx.insert(users).values({ displayName }).returning({ id: users.id })
          await tx.insert(userIdentities).values({ userId, provider: 'apple', providerSubject: sub, ...details })
          return { userId }
        })
      } catch (error) {
        const cause =
          error instanceof Error ? (error.cause as { code?: string; constraint?: string } | undefined) : undefined
        if (cause?.code !== '23505' || cause.constraint !== 'user_identities_provider_subject_idx') throw error
        const winner = await lookup()
        if (!winner) throw error
        return winner
      }
    },
    async findDevIdentity(account: string) {
      const [record] = await db
        .select({ user: users, passwordHash: userIdentities.passwordHash })
        .from(userIdentities)
        .innerJoin(users, eq(userIdentities.userId, users.id))
        .where(and(eq(userIdentities.provider, devProvider), eq(userIdentities.providerSubject, account)))
      return record
    },
    createDevUser(account: string, displayName: string, passwordHash: string) {
      return db.transaction(async (tx) => {
        const [{ id }] = await tx.insert(users).values({ displayName }).returning({ id: users.id })
        await tx
          .insert(userIdentities)
          .values({ userId: id, provider: devProvider, providerSubject: account, passwordHash })
        return { userId: id, account }
      })
    },
    withSessionLock<T>(userId: string, run: (locked: LockedSession) => Promise<T>) {
      return db.transaction(async (tx) => run(await lockSessionState(tx, userId)))
    },
    async findTakeoverUser(tokenHash: string) {
      const [takeover] = await db
        .select({ userId: sessionTakeovers.userId })
        .from(sessionTakeovers)
        .where(eq(sessionTakeovers.tokenHash, tokenHash))
      return takeover?.userId
    },
    async findSession(sessionId: string) {
      const [record] = await db
        .select({
          session: refreshSessions,
          user: users,
          ...profile,
        })
        .from(refreshSessions)
        .innerJoin(users, eq(refreshSessions.userId, users.id))
        .leftJoin(userIdentities, eq(userIdentities.userId, users.id))
        .where(eq(refreshSessions.id, sessionId))
        .limit(1)
      return record
    },
    logout(userId: string, sessionId: string) {
      return db.transaction(async (tx) => {
        await lockUser(tx, userId)
        const revoked = await revokeSession(tx, userId, sessionId, 'logout', new Date())
        if (revoked.length) await incrementSessionVersion(tx, userId)
      })
    },
    withRefreshLock<T>(
      tokenHash: string,
      run: (locked: {
        record: { session: typeof refreshSessions.$inferSelect; user: typeof users.$inferSelect } | undefined
        revokeReusedToken: () => Promise<boolean>
        rotate: (sessionId: string, newHash: string, expiresAt: Date, now: Date) => Promise<void>
      }) => Promise<T>,
    ) {
      return db.transaction(
        async (tx) => {
          const [record] = await tx
            .select({ session: refreshSessions, user: users })
            .from(refreshSessions)
            .innerJoin(users, eq(refreshSessions.userId, users.id))
            .where(eq(refreshSessions.refreshTokenHash, tokenHash))
            .for('update', { of: refreshSessions })
          return run({
            record,
            async revokeReusedToken() {
              // 使用新查询读取并发轮换事务已提交的摘要。
              const [rotated] = await tx
                .select({
                  sessionId: rotatedRefreshTokens.sessionId,
                  userId: refreshSessions.userId,
                })
                .from(rotatedRefreshTokens)
                .innerJoin(refreshSessions, eq(rotatedRefreshTokens.sessionId, refreshSessions.id))
                .where(eq(rotatedRefreshTokens.tokenHash, tokenHash))
              if (!rotated) return false
              await lockUser(tx, rotated.userId)
              const revoked = await revokeSession(tx, rotated.userId, rotated.sessionId, 'token_reuse', new Date())
              if (revoked.length) await incrementSessionVersion(tx, rotated.userId)
              return true
            },
            async rotate(sessionId, newHash, expiresAt, now) {
              await tx.insert(rotatedRefreshTokens).values({ sessionId, tokenHash, rotatedAt: now })
              await tx
                .update(refreshSessions)
                .set({ refreshTokenHash: newHash, expiresAt, lastRefreshedAt: now })
                .where(eq(refreshSessions.id, sessionId))
            },
          })
        },
        { isolationLevel: 'read committed' },
      )
    },
  }
}
