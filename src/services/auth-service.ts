/**
 * [INPUT]: 使用 Apple 验签、认证仓储、令牌有效期、加密函数与可选用户活跃埋点回调。
 * [OUTPUT]: 提供 Apple 和开发登录、建号、单设备登录、接管、鉴权、刷新、退出与活跃埋点触发。
 * [POS]: HTTP 和 CLI 共用的认证业务层。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomUUID } from 'node:crypto'
import type { getConfig } from '../config.js'
import { createOpaqueToken, digestOpaqueToken, hashPassword, verifyPassword } from '../lib/crypto.js'
import { AppError } from '../lib/errors.js'
import { createAccessTokens } from '../lib/jwt.js'
import { apiLogger } from '../lib/logger.js'
import type { createAuthRepository, LockedSession } from '../repositories/auth-repository.js'
import type { UserActivitySource } from '../schemas/admin.js'

import { type AppleConfig, createAppleVerifier } from './apple-auth-verifier.js'

function activeUser(user: { status: string; deletedAt: Date | null }) {
  return user.status === 'active' && user.deletedAt === null
}

export function createAuthService(
  repository: ReturnType<typeof createAuthRepository>,
  config: Pick<
    ReturnType<typeof getConfig>,
    'devAuthEnabled' | 'jwtSecret' | 'accessTokenTtl' | 'refreshTokenTtl' | 'takeoverTokenTtl'
  > &
    AppleConfig,
  hooks?: {
    onUserActivity?: (userId: string, source: UserActivitySource) => Promise<boolean | undefined> | boolean | undefined
  },
) {
  const verifyApple = createAppleVerifier(config)
  const jwt = createAccessTokens(config.jwtSecret, config.accessTokenTtl)
  const refreshExpiry = (now: Date) => new Date(now.getTime() + config.refreshTokenTtl * 1000)

  async function recordUserActivity(userId: string, source: UserActivitySource): Promise<boolean> {
    if (!hooks?.onUserActivity) return true
    try {
      const recorded = await hooks.onUserActivity(userId, source)
      return recorded !== false
    } catch (error) {
      apiLogger.warn({
        event: 'user_activity_record_failed',
        userId,
        source,
        errorName: error instanceof Error ? error.name : undefined,
      })
      return false
    }
  }
  async function issueTokens(userId: string, sessionId: string) {
    return {
      accessToken: await jwt.sign(userId, sessionId),
      refreshToken: createOpaqueToken(),
      expiresIn: config.accessTokenTtl,
    }
  }

  async function createSession(locked: LockedSession, installationId: string, now: Date) {
    const sessionId = randomUUID()
    const refreshToken = createOpaqueToken()
    await locked.createSession({
      id: sessionId,
      installationId,
      refreshTokenHash: digestOpaqueToken(refreshToken),
      expiresAt: refreshExpiry(now),
    })
    const { id: userId, shortId, displayName } = locked.user
    const { account, provider, email } = await locked.profile()
    return { user: { userId, shortId, account, displayName, provider, email }, sessionId, refreshToken }
  }

  async function loginResponse(session: Awaited<ReturnType<typeof createSession>>) {
    return {
      ...session,
      accessToken: await jwt.sign(session.user.userId, session.sessionId),
      expiresIn: config.accessTokenTtl,
    }
  }

  async function login(userId: string, installationId: string, apple?: Awaited<ReturnType<typeof verifyApple>>) {
    const result = await repository.withSessionLock(userId, async (locked) => {
      const { user, session } = locked
      if (!user || !activeUser(user)) throw new AppError(apple ? 'ACCOUNT_DELETED' : 'INVALID_CREDENTIALS')
      if (apple?.email) {
        const { sub, ...details } = apple
        await locked.fillAppleEmail(sub, details)
      }
      const now = new Date()
      if (session && session.expiresAt > now && session.installationId !== installationId) {
        const takeoverToken = createOpaqueToken()
        const expiresIn = config.takeoverTokenTtl
        await locked.replaceTakeover(
          {
            installationId,
            targetSessionId: session.id,
            expectedSessionVersion: user.sessionVersion,
            tokenHash: digestOpaqueToken(takeoverToken),
            expiresAt: new Date(now.getTime() + expiresIn * 1000),
          },
          now,
        )
        return {
          code: 'TAKEOVER_REQUIRED' as const,
          message: '继续登录后，其他设备将退出登录',
          takeoverToken,
          expiresIn,
        }
      }
      if (session) await locked.revoke(session.id, session.expiresAt <= now ? 'expired' : 'relogin', now)
      return createSession(locked, installationId, now)
    })
    if ('code' in result) return result
    await recordUserActivity(result.user.userId, 'login')
    return loginResponse(result)
  }
  return {
    async createDevUser({
      account,
      password,
      displayName,
    }: {
      account: string
      password: string
      displayName: string
    }) {
      if (!config.devAuthEnabled) throw new AppError('NOT_FOUND')
      return repository.createDevUser(account, displayName, await hashPassword(password))
    },
    async devLogin({
      account,
      password,
      installationId,
    }: {
      account: string
      password: string
      installationId: string
    }) {
      if (!config.devAuthEnabled) throw new AppError('NOT_FOUND')
      const identity = await repository.findDevIdentity(account)
      const passwordHash = identity && activeUser(identity.user) ? identity.passwordHash : null
      if (!(await verifyPassword(password, passwordHash)) || !identity) {
        throw new AppError('INVALID_CREDENTIALS')
      }

      return login(identity.user.id, installationId)
    },
    appleEnabled: config.appleAuthMode === 'mock' || config.appleAuthMode === 'apple',
    async appleLogin({
      identityToken,
      rawNonce,
      installationId,
      displayName,
    }: {
      identityToken: string
      rawNonce: string
      installationId: string
      displayName?: string
    }) {
      const apple = await verifyApple(identityToken, rawNonce)
      const { sub, ...details } = apple
      const identity = await repository.resolveAppleUser(sub, details, displayName || '食不食用户')
      return login(identity.userId, installationId, apple)
    },
    async confirmTakeover({ takeoverToken, installationId }: { takeoverToken: string; installationId: string }) {
      const tokenHash = digestOpaqueToken(takeoverToken)
      const userId = await repository.findTakeoverUser(tokenHash)
      if (!userId) throw new AppError('TAKEOVER_TOKEN_INVALID')

      const result = await repository.withSessionLock(userId, async (locked) => {
        const { user, session } = locked
        if (!user || !activeUser(user)) throw new AppError('TAKEOVER_TOKEN_INVALID')
        const takeover = await locked.lockTakeover(tokenHash)
        const now = new Date()
        if (
          !takeover ||
          takeover.consumedAt ||
          takeover.expiresAt <= now ||
          takeover.installationId !== installationId
        ) {
          throw new AppError('TAKEOVER_TOKEN_INVALID')
        }
        if (
          !session ||
          session.id !== takeover.targetSessionId ||
          session.expiresAt <= now ||
          user.sessionVersion !== takeover.expectedSessionVersion
        ) {
          await locked.consumeTakeover(takeover.id, now)
          return 'TAKEOVER_CONFLICT' as const
        }
        await locked.revoke(session.id, 'takeover', now)
        await locked.consumeTakeover(takeover.id, now)
        return createSession(locked, installationId, now)
      })
      if (result === 'TAKEOVER_CONFLICT') throw new AppError(result)
      await recordUserActivity(result.user.userId, 'login')
      return loginResponse(result)
    },
    async authenticate(accessToken: string) {
      const claims = await jwt.verify(accessToken)
      const record = await repository.findSession(claims.sid)
      const now = Date.now()
      if (
        !record ||
        record.user.id !== claims.sub ||
        !activeUser(record.user) ||
        record.session.revokedAt ||
        record.session.expiresAt.getTime() <= now
      ) {
        throw new AppError('SESSION_REVOKED')
      }
      if (claims.exp <= now / 1000) throw new AppError('TOKEN_EXPIRED')
      return {
        userId: record.user.id,
        shortId: record.user.shortId,
        account: record.account,
        provider: record.provider,
        email: record.email,
        isPrivateEmail: record.isPrivateEmail,
        status: record.user.status,
        displayName: record.user.displayName,
        sessionId: claims.sid,
        installationId: record.session.installationId,
      }
    },
    async refresh(refreshToken: string) {
      const result = await repository.withRefreshLock(digestOpaqueToken(refreshToken), async (locked) => {
        const { record } = locked
        if (!record) {
          // 事务提交后再返回 401，确保重放撤销生效。
          return (await locked.revokeReusedToken()) ? 'SESSION_REVOKED' : 'INVALID_REFRESH_TOKEN'
        }
        const now = new Date()
        const { session, user } = record
        if (session.revokedAt || !activeUser(user)) return 'SESSION_REVOKED'
        if (session.expiresAt <= now) return 'INVALID_REFRESH_TOKEN'
        const tokens = await issueTokens(user.id, session.id)
        await locked.rotate(session.id, digestOpaqueToken(tokens.refreshToken), refreshExpiry(now), now)
        return { userId: user.id, tokens }
      })
      if (typeof result === 'string') throw new AppError(result)
      await recordUserActivity(result.userId, 'refresh')
      return result.tokens
    },
    recordApiActivity(userId: string) {
      return recordUserActivity(userId, 'api')
    },
    async logout(userId: string, sessionId: string) {
      await repository.logout(userId, sessionId)
      return { ok: true }
    },
  }
}

export type AuthService = ReturnType<typeof createAuthService>
