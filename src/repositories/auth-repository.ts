/**
 * [INPUT]: 使用 Drizzle 连接、账号/会话/接管凭证/反滥用表及营销注册与登录发券服务。
 * [OUTPUT]: 按 Apple 与开发主体原子建号并触发新客发券与注销重登结转，查询身份和会话，按统一锁序执行会话变更与设备停用。
 * [POS]: 认证业务访问 PostgreSQL 的入口，Web/iOS Apple 注册与 CLI 建号共用建号发券事务。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import {
  quotaIdentityFingerprints,
  refreshSessions,
  rotatedRefreshTokens,
  sessionTakeovers,
  userDevices,
  userIdentities,
  userQuotaAdjustments,
  users,
} from '../db/schema.js'
import { apiLogger } from '../lib/logger.js'
import { computeQuotaIdentityHash, resolveQuotaFingerprintSecret } from '../lib/quota-fingerprint.js'
import { generateShortId, SHORT_ID_MAX_INSERT_ATTEMPTS } from '../lib/short-id.js'
import { formatShanghaiPeriodKey } from '../lib/usage-config.js'
import { type MarketingService, marketingService } from '../services/marketing-service.js'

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
      if (values.id) await marketingService.onEventInTx(tx, { userId, event: 'user_login', eventKey: values.id })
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

export type AuthRepositoryOptions = {
  quotaFingerprintSecret?: string
  jwtSecret?: string
  generateShortId?: () => string
  now?: () => Date
  marketingService?: Pick<MarketingService, 'onUserRegisteredInTx'>
}

function getPgErrorCause(error: unknown): { code?: string; constraint?: string } | undefined {
  if (!(error instanceof Error)) return undefined
  return error.cause as { code?: string; constraint?: string } | undefined
}

async function applyReentryQuotaAdjustments(
  tx: Transaction,
  input: {
    userId: string
    identityHash: string
    now: Date
  },
) {
  const [fingerprint] = await tx
    .select()
    .from(quotaIdentityFingerprints)
    .where(eq(quotaIdentityFingerprints.identityHash, input.identityHash))
    .limit(1)
  if (!fingerprint) return

  const adjustments: (typeof userQuotaAdjustments.$inferInsert)[] = []
  if (fingerprint.firstMonthBonusClaimed) {
    adjustments.push({
      userId: input.userId,
      kind: 'revoke_first_month_bonus',
      periodKey: null,
      units: 0,
      reason: 'account_deletion_reentry',
    })
  }
  const currentPeriodKey = formatShanghaiPeriodKey(input.now)
  if (fingerprint.lastPeriodKey === currentPeriodKey && fingerprint.lastPeriodFreeUsed > 0) {
    adjustments.push({
      userId: input.userId,
      kind: 'carryover_free_usage',
      periodKey: currentPeriodKey,
      units: fingerprint.lastPeriodFreeUsed,
      reason: 'account_deletion_reentry',
    })
  }
  if (adjustments.length > 0) {
    await tx.insert(userQuotaAdjustments).values(adjustments)
  }
}

async function finalizeNewUserRegistrationInTx(
  tx: Transaction,
  input: {
    userId: string
    provider: 'apple' | 'dev_password'
    providerSubject: string
    fingerprintSecret: string | undefined
    now: Date
    marketing: Pick<MarketingService, 'onUserRegisteredInTx'>
  },
) {
  const identityHash = input.fingerprintSecret
    ? computeQuotaIdentityHash(input.provider, input.providerSubject, input.fingerprintSecret)
    : null

  if (identityHash) {
    await applyReentryQuotaAdjustments(tx, {
      userId: input.userId,
      identityHash,
      now: input.now,
    })
  }

  await input.marketing.onUserRegisteredInTx(tx, {
    userId: input.userId,
    identityHash,
    now: input.now,
  })
}

export function createAuthRepository(db: Database, options: AuthRepositoryOptions = {}) {
  const nextShortId = options.generateShortId ?? generateShortId
  const nowFn = options.now ?? (() => new Date())
  const registrationMarketing = options.marketingService ?? marketingService
  const fingerprintSecret =
    options.quotaFingerprintSecret || options.jwtSecret
      ? resolveQuotaFingerprintSecret({
          quotaFingerprintSecret: options.quotaFingerprintSecret,
          jwtSecret: options.jwtSecret,
        })
      : undefined

  async function insertUserWithRetry(
    displayName: string,
    afterInsert: (tx: Transaction, user: { id: string; shortId: string }) => Promise<void>,
  ): Promise<{ id: string; shortId: string }> {
    for (let attempt = 1; attempt <= SHORT_ID_MAX_INSERT_ATTEMPTS; attempt += 1) {
      const shortId = nextShortId()
      try {
        return await db.transaction(async (tx) => {
          const [created] = await tx
            .insert(users)
            .values({ displayName, shortId })
            .returning({ id: users.id, shortId: users.shortId })
          await afterInsert(tx, created)
          return created
        })
      } catch (error) {
        const cause = getPgErrorCause(error)
        if (cause?.code === '23505' && cause.constraint === 'users_short_id_idx') {
          if (attempt < SHORT_ID_MAX_INSERT_ATTEMPTS) continue
          apiLogger.error({
            event: 'user_short_id_exhausted',
            attempts: SHORT_ID_MAX_INSERT_ATTEMPTS,
          })
        }
        throw error
      }
    }
    throw new Error('生成唯一短 ID 失败')
  }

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
        const created = await insertUserWithRetry(displayName, async (tx, user) => {
          await tx
            .insert(userIdentities)
            .values({ userId: user.id, provider: 'apple', providerSubject: sub, ...details })
          await finalizeNewUserRegistrationInTx(tx, {
            userId: user.id,
            provider: 'apple',
            providerSubject: sub,
            fingerprintSecret,
            now: nowFn(),
            marketing: registrationMarketing,
          })
        })
        return { userId: created.id }
      } catch (error) {
        const cause = getPgErrorCause(error)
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
    async createDevUser(account: string, displayName: string, passwordHash: string) {
      const created = await insertUserWithRetry(displayName, async (tx, user) => {
        await tx
          .insert(userIdentities)
          .values({ userId: user.id, provider: devProvider, providerSubject: account, passwordHash })
        await finalizeNewUserRegistrationInTx(tx, {
          userId: user.id,
          provider: devProvider,
          providerSubject: account,
          fingerprintSecret,
          now: nowFn(),
          marketing: registrationMarketing,
        })
      })
      return { userId: created.id, shortId: created.shortId, account }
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
