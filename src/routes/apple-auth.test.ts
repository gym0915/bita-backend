/**
 * [INPUT]: 使用 Hono 应用、bita_test 数据库、本地 HTTP JWKS 服务与 jose RS256 密钥对。
 * [OUTPUT]: 验证 Apple 首次建号与兜底昵称、幂等重登与并发建号、注销态拒绝、真实验签与错误码、通用接管及 /me 扩展。
 * [POS]: Story 8.1 服务端 Apple 登录验签与通用单设备接管端到端集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { after, afterEach, before, test } from 'node:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { createApp } from '../app.js'
import { getDevUserConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import { refreshSessions, sessionTakeovers, userDevices, userIdentities, users } from '../db/schema.js'
import { hashPassword } from '../lib/crypto.js'

const APPLE_ISSUER = 'https://appleid.apple.com'
const BUNDLE_ID = 'com.guqinghua.bita'

type AppleAuthMode = 'disabled' | 'mock' | 'apple'

const baseSettings = {
  devAuthEnabled: true,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 3,
  apnsAllowedBundleIds: [BUNDLE_ID],
  appleAuthMode: 'mock' as AppleAuthMode,
  appleAllowedAudiences: [BUNDLE_ID],
  appleJwksUrl: 'https://appleid.apple.com/auth/keys',
}

type LoginUserPayload = {
  userId: string
  shortId: string
  account: string | null
  provider: 'apple' | 'dev_password'
  displayName: string
  email: string | null
}

type LoginSuccessPayload = {
  user: LoginUserPayload
  sessionId: string
  accessToken: string
  refreshToken: string
  expiresIn: number
}

type TakeoverRequiredPayload = {
  code: string
  message: string
  takeoverToken: string
  expiresIn: number
}

type ErrorPayload = {
  code: string
  message: string
}

type MePayload = {
  userId: string
  account: string | null
  provider: 'apple' | 'dev_password'
  displayName: string
  email: string | null
  isPrivateEmail: boolean
  status: string
  sessionId: string
  installationId: string
}

let database: ReturnType<typeof createDatabase>
let db: ReturnType<typeof createDatabase>['db']

const trackedSubjects = new Set<string>()
const trackedUserIds = new Set<string>()

function trackSubject(subject: string) {
  trackedSubjects.add(subject)
  return subject
}

function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function createRawNonce() {
  return randomBytes(24).toString('hex')
}

function createMockAppleToken(sub: string, rawNonce: string, email?: string) {
  const nonceHash = sha256Hex(rawNonce)
  return email ? `mock-apple:${sub}:${nonceHash}:${email}` : `mock-apple:${sub}:${nonceHash}`
}

function buildApp(overrides: Partial<typeof baseSettings> = {}) {
  return createApp({
    db,
    settings: {
      ...baseSettings,
      ...overrides,
    },
    enqueueRecipeJob: async () => {},
  })
}

function postJson(
  app: ReturnType<typeof createApp>,
  path: string,
  body: Record<string, unknown>,
  accessToken?: string,
) {
  return app.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

async function createDevAccount(displayName = '开发测试账号') {
  const userId = randomUUID()
  const account = trackSubject(`dev_${randomUUID().slice(0, 8)}`)
  const password = 'DevPassword123!'
  trackedUserIds.add(userId)
  await db.insert(users).values({ id: userId, displayName })
  await db.insert(userIdentities).values({
    userId,
    provider: 'dev_password',
    providerSubject: account,
    passwordHash: await hashPassword(password),
  })
  return { userId, account, password, displayName }
}

async function startLocalJwksServer() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const { privateKey: wrongPrivateKey } = await generateKeyPair('RS256')
  const kid = 'apple-test-kid-1'
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' }
  const jwksBody = JSON.stringify({ keys: [publicJwk] })

  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/auth/keys') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(jwksBody)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('无法获取本地 JWKS 监听端口')
  }

  const jwksUrl = `http://127.0.0.1:${address.port}/auth/keys`

  async function signToken(options: {
    sub: string
    rawNonce: string
    nonceOverride?: string
    iss?: string
    aud?: string
    email?: string
    emailVerified?: boolean
    isPrivateEmail?: boolean
    expiresInSeconds?: number
    useWrongKey?: boolean
  }) {
    const now = Math.floor(Date.now() / 1000)
    const exp = now + (options.expiresInSeconds ?? 600)
    const payload: Record<string, unknown> = {
      nonce: options.nonceOverride ?? sha256Hex(options.rawNonce),
    }
    if (options.email !== undefined) payload.email = options.email
    if (options.emailVerified !== undefined) payload.email_verified = options.emailVerified
    if (options.isPrivateEmail !== undefined) payload.is_private_email = options.isPrivateEmail

    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(options.iss ?? APPLE_ISSUER)
      .setAudience(options.aud ?? BUNDLE_ID)
      .setSubject(options.sub)
      .setIssuedAt(Math.min(now, exp - 10))
      .setExpirationTime(exp)
      .sign(options.useWrongKey ? wrongPrivateKey : privateKey)
  }

  async function close() {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }

  return { jwksUrl, signToken, close }
}

before(async () => {
  const baseUrl = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (baseUrl?.pathname !== '/bita_test') throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  database = createDatabase(baseUrl.toString())
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: 'drizzle' })
})

afterEach(async () => {
  if (trackedSubjects.size > 0) {
    const matched = await db
      .select({ userId: userIdentities.userId })
      .from(userIdentities)
      .where(inArray(userIdentities.providerSubject, [...trackedSubjects]))
    for (const row of matched) {
      trackedUserIds.add(row.userId)
    }
  }

  if (trackedUserIds.size > 0) {
    const ids = [...trackedUserIds]
    await db.delete(userDevices).where(inArray(userDevices.userId, ids))
    await db.delete(sessionTakeovers).where(inArray(sessionTakeovers.userId, ids))
    await db.delete(refreshSessions).where(inArray(refreshSessions.userId, ids))
    await db.delete(userIdentities).where(inArray(userIdentities.userId, ids))
    await db.delete(users).where(inArray(users.id, ids))
  }

  trackedSubjects.clear()
  trackedUserIds.clear()
})

after(async () => {
  await database?.pool.end()
})

// ============================================================================
// 1. 首次 Apple 登录自动建号、固定昵称兜底与 displayName 优先级
// ============================================================================

test('首次 Apple 登录自动建号并返回 provider=apple，优先使用去除首尾空白的 Apple 名字', async () => {
  const app = buildApp({ appleAuthMode: 'mock' })

  const subDefault = trackSubject(`apple-default-${randomUUID()}`)
  const nonceDefault = createRawNonce()
  const relayEmail = 'relay01@privaterelay.appleid.com'
  const resDefault = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(subDefault, nonceDefault, relayEmail),
    rawNonce: nonceDefault,
    installationId: randomUUID(),
  })
  assert.equal(resDefault.status, 200)
  const bodyDefault = (await resDefault.json()) as LoginSuccessPayload
  assert.equal(bodyDefault.user.provider, 'apple')
  assert.equal(bodyDefault.user.account, null)
  assert.equal(bodyDefault.user.email, relayEmail)
  assert.equal(bodyDefault.user.displayName, '食不食用户')
  assert.equal(bodyDefault.expiresIn, baseSettings.accessTokenTtl)
  assert.ok(bodyDefault.sessionId)
  assert.ok(bodyDefault.accessToken)
  assert.ok(bodyDefault.refreshToken)

  const [identityDefault] = await db
    .select()
    .from(userIdentities)
    .where(and(eq(userIdentities.provider, 'apple'), eq(userIdentities.providerSubject, subDefault)))
  assert.ok(identityDefault)
  assert.equal(identityDefault.userId, bodyDefault.user.userId)
  assert.equal(identityDefault.email, relayEmail)
  assert.equal(identityDefault.isPrivateEmail, true)

  const blankNonce = createRawNonce()
  const blankSubject = trackSubject(`apple-blank-${randomUUID()}`)
  const blank = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(blankSubject, blankNonce),
    rawNonce: blankNonce,
    installationId: randomUUID(),
    displayName: '   ',
  })
  assert.equal(blank.status, 200)
  assert.equal(((await blank.json()) as LoginSuccessPayload).user.displayName, '食不食用户')

  const subNamed = trackSubject(`apple-named-${randomUUID()}`)
  const nonceNamed = createRawNonce()
  const normalEmail = 'chef@example.com'
  const resNamed = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(subNamed, nonceNamed, normalEmail),
    rawNonce: nonceNamed,
    installationId: randomUUID(),
    displayName: '  林小厨  ',
  })
  assert.equal(resNamed.status, 200)
  const bodyNamed = (await resNamed.json()) as LoginSuccessPayload
  assert.equal(bodyNamed.user.provider, 'apple')
  assert.equal(bodyNamed.user.account, null)
  assert.equal(bodyNamed.user.displayName, '林小厨')
  assert.equal(bodyNamed.user.email, normalEmail)

  const [identityNamed] = await db
    .select()
    .from(userIdentities)
    .where(and(eq(userIdentities.provider, 'apple'), eq(userIdentities.providerSubject, subNamed)))
  assert.ok(identityNamed)
  assert.equal(identityNamed.email, normalEmail)
  assert.equal(identityNamed.isPrivateEmail, false)
})

// ============================================================================
// 2. 同 sub 复登、邮箱回填、并发首次登录幂等与注销态拒绝
// ============================================================================

test('同 sub 再次登录命中同一 userId 且支持邮箱回填，并发首次登录不重复建号，注销态统一返回 401 ACCOUNT_DELETED', async () => {
  const app = buildApp({ appleAuthMode: 'mock' })

  // 同一 sub 同机重登复用 userId 并回填首次缺失的邮箱
  const sub = trackSubject(`apple-relogin-${randomUUID()}`)
  const installationId = randomUUID()
  const nonce1 = createRawNonce()
  const firstRes = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(sub, nonce1),
    rawNonce: nonce1,
    installationId,
    displayName: '小食客',
  })
  assert.equal(firstRes.status, 200)
  const firstBody = (await firstRes.json()) as LoginSuccessPayload
  assert.equal(firstBody.user.email, null)

  const nonce2 = createRawNonce()
  const backfilledEmail = 'backfill@privaterelay.appleid.com'
  const secondRes = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(sub, nonce2, backfilledEmail),
    rawNonce: nonce2,
    installationId,
  })
  assert.equal(secondRes.status, 200)
  const secondBody = (await secondRes.json()) as LoginSuccessPayload
  assert.equal(secondBody.user.userId, firstBody.user.userId)
  assert.notEqual(secondBody.sessionId, firstBody.sessionId)
  assert.equal(secondBody.user.displayName, '小食客')
  assert.equal(secondBody.user.email, backfilledEmail)

  const [backfilledIdentity] = await db
    .select()
    .from(userIdentities)
    .where(and(eq(userIdentities.provider, 'apple'), eq(userIdentities.providerSubject, sub)))
  assert.ok(backfilledIdentity)
  assert.equal(backfilledIdentity.email, backfilledEmail)
  assert.equal(backfilledIdentity.isPrivateEmail, true)

  // 并发首次登录命中唯一键冲突 23505 时幂等回查，不报错也不产生重复账号
  const [{ count: userCountBefore }] = await db.select({ count: sql<number>`count(*)::int` }).from(users)
  const raceSub = trackSubject(`apple-race-${randomUUID()}`)
  const raceInstall = randomUUID()
  const raceNonceA = createRawNonce()
  const raceNonceB = createRawNonce()
  const [raceResA, raceResB] = await Promise.all([
    postJson(app, '/api/v1/auth/apple', {
      identityToken: createMockAppleToken(raceSub, raceNonceA, 'race@example.com'),
      rawNonce: raceNonceA,
      installationId: raceInstall,
    }),
    postJson(app, '/api/v1/auth/apple', {
      identityToken: createMockAppleToken(raceSub, raceNonceB, 'race@example.com'),
      rawNonce: raceNonceB,
      installationId: raceInstall,
    }),
  ])
  assert.equal(raceResA.status, 200)
  assert.equal(raceResB.status, 200)
  const raceBodyA = (await raceResA.json()) as LoginSuccessPayload
  const raceBodyB = (await raceResB.json()) as LoginSuccessPayload
  assert.equal(raceBodyA.user.userId, raceBodyB.user.userId)

  const raceIdentities = await db
    .select()
    .from(userIdentities)
    .where(and(eq(userIdentities.provider, 'apple'), eq(userIdentities.providerSubject, raceSub)))
  assert.equal(raceIdentities.length, 1)

  const [{ count: userCountAfter }] = await db.select({ count: sql<number>`count(*)::int` }).from(users)
  assert.equal(userCountAfter - userCountBefore, 1)

  // deleting 与 deleted 状态统一返回 401 ACCOUNT_DELETED
  await db.update(users).set({ status: 'deleting' }).where(eq(users.id, firstBody.user.userId))
  const nonceDeleting = createRawNonce()
  const deletingRes = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(sub, nonceDeleting, backfilledEmail),
    rawNonce: nonceDeleting,
    installationId,
  })
  assert.equal(deletingRes.status, 401)
  assert.equal(((await deletingRes.json()) as ErrorPayload).code, 'ACCOUNT_DELETED')

  await db.update(users).set({ status: 'deleted', deletedAt: new Date() }).where(eq(users.id, firstBody.user.userId))
  const nonceDeleted = createRawNonce()
  const deletedRes = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(sub, nonceDeleted, backfilledEmail),
    rawNonce: nonceDeleted,
    installationId,
  })
  assert.equal(deletedRes.status, 401)
  assert.equal(((await deletedRes.json()) as ErrorPayload).code, 'ACCOUNT_DELETED')
})

// ============================================================================
// 3. 本地 HTTP JWKS 真实验签错误码与 disabled 模式 503
// ============================================================================

test('本地 HTTP JWKS 真实验签校验签名、iss、aud、过期与 nonce，disabled 模式返回 503 APPLE_AUTH_UNAVAILABLE', async () => {
  const jwksServer = await startLocalJwksServer()
  try {
    const appleApp = buildApp({
      appleAuthMode: 'apple',
      appleAllowedAudiences: [BUNDLE_ID],
      appleJwksUrl: jwksServer.jwksUrl,
    })

    const sub = trackSubject(`apple-jwks-${randomUUID()}`)
    const installationId = randomUUID()

    // 正常 RS256 令牌通过本地 JWKS 验签
    const validNonce = createRawNonce()
    const validToken = await jwksServer.signToken({
      sub,
      rawNonce: validNonce,
      email: 'jwks@privaterelay.appleid.com',
      emailVerified: true,
      isPrivateEmail: true,
    })
    const validRes = await postJson(appleApp, '/api/v1/auth/apple', {
      identityToken: validToken,
      rawNonce: validNonce,
      installationId,
      displayName: '真实验签用户',
    })
    assert.equal(validRes.status, 200)
    const validBody = (await validRes.json()) as LoginSuccessPayload
    assert.equal(validBody.user.provider, 'apple')
    assert.equal(validBody.user.email, 'jwks@privaterelay.appleid.com')
    assert.equal(validBody.user.displayName, '真实验签用户')

    for (const options of [
      { useWrongKey: true },
      { iss: 'https://invalid.example' },
      { aud: 'invalid.bundle' },
      { expiresInSeconds: -120 },
      { sub: ' ' },
      { nonceOverride: sha256Hex(createRawNonce()) },
    ]) {
      const rawNonce = createRawNonce()
      const identityToken = await jwksServer.signToken({ sub, rawNonce, ...options })
      const res = await postJson(appleApp, '/api/v1/auth/apple', { identityToken, rawNonce, installationId })
      assert.equal(res.status, 401)
      assert.equal(
        ((await res.json()) as ErrorPayload).code,
        options.nonceOverride ? 'APPLE_NONCE_MISMATCH' : 'APPLE_TOKEN_INVALID',
      )
    }
    const mockMismatch = await postJson(buildApp(), '/api/v1/auth/apple', {
      identityToken: createMockAppleToken(sub, validNonce),
      rawNonce: createRawNonce(),
      installationId,
    })
    assert.equal(mockMismatch.status, 401)
    assert.equal(((await mockMismatch.json()) as ErrorPayload).code, 'APPLE_NONCE_MISMATCH')

    // APPLE_AUTH_MODE=disabled -> 503 APPLE_AUTH_UNAVAILABLE
    const disabledApp = buildApp({ appleAuthMode: 'disabled' })
    const disabledNonce = createRawNonce()
    const disabledRes = await postJson(disabledApp, '/api/v1/auth/apple', {
      identityToken: createMockAppleToken(sub, disabledNonce),
      rawNonce: disabledNonce,
      installationId,
    })
    assert.equal(disabledRes.status, 503)
    assert.equal(((await disabledRes.json()) as ErrorPayload).code, 'APPLE_AUTH_UNAVAILABLE')
  } finally {
    await jwksServer.close()
  }
})

// ============================================================================
// 4. 异机 Apple 409、通用接管（关闭开发登录）联动停用设备与旧别名兼容
// ============================================================================

test('异机 Apple 登录返回 409，关闭 DEV_AUTH_ENABLED 时通用接管生效并停用旧会话与设备，开发模式兼容别名仍可用', async () => {
  // 关闭开发登录，验证通用接管路由 /api/v1/auth/takeover
  const prodLikeApp = buildApp({ devAuthEnabled: false, appleAuthMode: 'mock' })
  const sub = trackSubject(`apple-takeover-${randomUUID()}`)
  const email = 'switch@privaterelay.appleid.com'
  const installA = randomUUID()
  const installB = randomUUID()

  const nonceA = createRawNonce()
  const loginARes = await postJson(prodLikeApp, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(sub, nonceA, email),
    rawNonce: nonceA,
    installationId: installA,
    displayName: '换机测试',
  })
  assert.equal(loginARes.status, 200)
  const loginA = (await loginARes.json()) as LoginSuccessPayload

  // 旧设备登记 APNs 推送令牌
  const pushToken = randomBytes(32).toString('hex')
  const deviceRes = await postJson(
    prodLikeApp,
    '/api/v1/devices',
    {
      pushToken,
      apnsEnvironment: 'sandbox',
      bundleId: BUNDLE_ID,
    },
    loginA.accessToken,
  )
  assert.equal(deviceRes.status, 200)
  const { device } = (await deviceRes.json()) as { device: { id: string; enabled: boolean } }
  assert.equal(device.enabled, true)

  // 新设备异机登录触发 409 TAKEOVER_REQUIRED
  const nonceB = createRawNonce()
  const conflictRes = await postJson(prodLikeApp, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(sub, nonceB, email),
    rawNonce: nonceB,
    installationId: installB,
  })
  assert.equal(conflictRes.status, 409)
  const conflictBody = (await conflictRes.json()) as TakeoverRequiredPayload
  assert.equal(conflictBody.code, 'TAKEOVER_REQUIRED')
  assert.equal(conflictBody.message, '继续登录后，其他设备将退出登录')
  assert.equal(conflictBody.expiresIn, baseSettings.takeoverTokenTtl)
  assert.match(conflictBody.takeoverToken, /^[A-Za-z0-9_-]{43}$/)

  // DEV_AUTH_ENABLED=false 时老别名不可用
  const legacyDisabledRes = await postJson(prodLikeApp, '/api/v1/auth/dev-login/takeover', {
    takeoverToken: conflictBody.takeoverToken,
    installationId: installB,
  })
  assert.equal(legacyDisabledRes.status, 404)

  // 通用接管接口在 DEV_AUTH_ENABLED=false 时正常工作
  const takeoverRes = await postJson(prodLikeApp, '/api/v1/auth/takeover', {
    takeoverToken: conflictBody.takeoverToken,
    installationId: installB,
  })
  assert.equal(takeoverRes.status, 200)
  const takeoverBody = (await takeoverRes.json()) as LoginSuccessPayload
  assert.equal(takeoverBody.user.userId, loginA.user.userId)
  assert.equal(takeoverBody.user.provider, 'apple')
  assert.equal(takeoverBody.user.account, null)
  assert.equal(takeoverBody.user.email, email)
  assert.notEqual(takeoverBody.sessionId, loginA.sessionId)

  // 旧会话被撤销且无法继续访问 /me
  const oldMeRes = await prodLikeApp.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${loginA.accessToken}` },
  })
  assert.equal(oldMeRes.status, 401)
  assert.equal(((await oldMeRes.json()) as ErrorPayload).code, 'SESSION_REVOKED')

  const [revokedSession] = await db.select().from(refreshSessions).where(eq(refreshSessions.id, loginA.sessionId))
  assert.ok(revokedSession)
  assert.ok(revokedSession.revokedAt)
  assert.equal(revokedSession.revokedReason, 'takeover')

  // 旧会话关联的 user_devices 已联动停用
  const [disabledDevice] = await db.select().from(userDevices).where(eq(userDevices.id, device.id))
  assert.ok(disabledDevice)
  assert.equal(disabledDevice.enabled, false)
  assert.equal(disabledDevice.disabledReason, 'session_revoked')
  assert.ok(disabledDevice.disabledAt)

  // 新会话可正常访问 /me
  const newMeRes = await prodLikeApp.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${takeoverBody.accessToken}` },
  })
  assert.equal(newMeRes.status, 200)
  const newMeBody = (await newMeRes.json()) as MePayload
  assert.equal(newMeBody.sessionId, takeoverBody.sessionId)
  assert.equal(newMeBody.installationId, installB)

  // 开发模式开启时，兼容别名 /api/v1/auth/dev-login/takeover 仍可用
  const devApp = buildApp({ devAuthEnabled: true, appleAuthMode: 'mock' })
  const devUser = await createDevAccount('开发接管测试')
  const devInstallA = randomUUID()
  const devInstallB = randomUUID()

  const devLoginARes = await postJson(devApp, '/api/v1/auth/dev-login', {
    account: devUser.account,
    password: devUser.password,
    installationId: devInstallA,
  })
  assert.equal(devLoginARes.status, 200)
  const devLoginA = (await devLoginARes.json()) as LoginSuccessPayload

  const devConflictRes = await postJson(devApp, '/api/v1/auth/dev-login', {
    account: devUser.account,
    password: devUser.password,
    installationId: devInstallB,
  })
  assert.equal(devConflictRes.status, 409)
  const devConflict = (await devConflictRes.json()) as TakeoverRequiredPayload

  const devTakeoverRes = await postJson(devApp, '/api/v1/auth/dev-login/takeover', {
    takeoverToken: devConflict.takeoverToken,
    installationId: devInstallB,
  })
  assert.equal(devTakeoverRes.status, 200)
  const devTakeover = (await devTakeoverRes.json()) as LoginSuccessPayload
  assert.equal(devTakeover.user.userId, devUser.userId)
  assert.equal(devTakeover.user.account, devUser.account)
  assert.equal(devTakeover.user.provider, 'dev_password')
  assert.equal(devTakeover.user.email, null)

  const oldDevMeRes = await devApp.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${devLoginA.accessToken}` },
  })
  assert.equal(oldDevMeRes.status, 401)
  assert.equal(((await oldDevMeRes.json()) as ErrorPayload).code, 'SESSION_REVOKED')
})

// ============================================================================
// 5. GET /api/v1/me 返回扩展字段并保持旧字段兼容
// ============================================================================

test('GET /api/v1/me 对 Apple 隐私中继邮箱、普通邮箱与开发账号返回正确 provider/email/isPrivateEmail/status 与兼容字段', async () => {
  const app = buildApp({ devAuthEnabled: true, appleAuthMode: 'mock' })

  // Apple 隐私中继邮箱用户
  const subPrivate = trackSubject(`apple-me-private-${randomUUID()}`)
  const installPrivate = randomUUID()
  const noncePrivate = createRawNonce()
  const privateEmail = 'hide01@privaterelay.appleid.com'
  const privateLoginRes = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(subPrivate, noncePrivate, privateEmail),
    rawNonce: noncePrivate,
    installationId: installPrivate,
    displayName: '隐身食客',
  })
  assert.equal(privateLoginRes.status, 200)
  const privateLogin = (await privateLoginRes.json()) as LoginSuccessPayload

  const privateMeRes = await app.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${privateLogin.accessToken}` },
  })
  assert.equal(privateMeRes.status, 200)
  assert.deepEqual(await privateMeRes.json(), {
    userId: privateLogin.user.userId,
    shortId: privateLogin.user.shortId,
    account: null,
    provider: 'apple',
    displayName: '隐身食客',
    email: privateEmail,
    isPrivateEmail: true,
    status: 'active',
    sessionId: privateLogin.sessionId,
    installationId: installPrivate,
  })

  // Apple 普通邮箱用户
  const subNormal = trackSubject(`apple-me-normal-${randomUUID()}`)
  const installNormal = randomUUID()
  const nonceNormal = createRawNonce()
  const normalEmail = 'real01@example.com'
  const normalLoginRes = await postJson(app, '/api/v1/auth/apple', {
    identityToken: createMockAppleToken(subNormal, nonceNormal, normalEmail),
    rawNonce: nonceNormal,
    installationId: installNormal,
    displayName: '明文食客',
  })
  assert.equal(normalLoginRes.status, 200)
  const normalLogin = (await normalLoginRes.json()) as LoginSuccessPayload

  const normalMeRes = await app.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${normalLogin.accessToken}` },
  })
  assert.equal(normalMeRes.status, 200)
  assert.deepEqual(await normalMeRes.json(), {
    userId: normalLogin.user.userId,
    shortId: normalLogin.user.shortId,
    account: null,
    provider: 'apple',
    displayName: '明文食客',
    email: normalEmail,
    isPrivateEmail: false,
    status: 'active',
    sessionId: normalLogin.sessionId,
    installationId: installNormal,
  })

  // 开发账号兼容既有字段并补充扩展字段
  const devUser = await createDevAccount('开发兼容性测试')
  const installDev = randomUUID()
  const devLoginRes = await postJson(app, '/api/v1/auth/dev-login', {
    account: devUser.account,
    password: devUser.password,
    installationId: installDev,
  })
  assert.equal(devLoginRes.status, 200)
  const devLogin = (await devLoginRes.json()) as LoginSuccessPayload

  const devMeRes = await app.request('/api/v1/me', {
    headers: { Authorization: `Bearer ${devLogin.accessToken}` },
  })
  assert.equal(devMeRes.status, 200)
  assert.deepEqual(await devMeRes.json(), {
    userId: devUser.userId,
    shortId: devLogin.user.shortId,
    account: devUser.account,
    provider: 'dev_password',
    displayName: devUser.displayName,
    email: null,
    isPrivateEmail: false,
    status: 'active',
    sessionId: devLogin.sessionId,
    installationId: installDev,
  })
})

test('Apple 验签配置区分默认值和显式空列表', () => {
  const settings = { DATABASE_URL: 'postgresql://localhost/bita_test', JWT_SECRET: randomUUID() }
  assert.equal(getDevUserConfig(settings).appleAuthMode, 'disabled')
  const apple = { ...settings, APPLE_AUTH_MODE: 'apple' }
  assert.deepEqual(getDevUserConfig(apple).appleAllowedAudiences, [BUNDLE_ID])
  assert.deepEqual(getDevUserConfig({ ...apple, APPLE_ALLOWED_AUDIENCES: 'one, two, ' }).appleAllowedAudiences, [
    'one',
    'two',
  ])
  for (const value of ['', ' , '])
    assert.throws(() => getDevUserConfig({ ...apple, APPLE_ALLOWED_AUDIENCES: value }), /APPLE_ALLOWED_AUDIENCES/)
})
