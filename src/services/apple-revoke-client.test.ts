/**
 * [INPUT]: 使用 config 校验函数、createAppleRevokeClient 与 jose ES256 测试密钥对。
 * [OUTPUT]: 验证 Apple 撤销配置启动门禁、账号注销轮询配置、多模式撤销行为与真实两步撤销错误分类。
 * [POS]: 不依赖数据库与公网的 Apple 令牌撤销与配置单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose'
import {
  APPLE_CLIENT_ID_DEFAULT,
  getAccountDeletionConfig,
  getAppleRevokeConfig,
  getConfig,
  getWorkerConfig,
} from '../config.js'
import { AppError } from '../lib/errors.js'
import { APPLE_REVOKE_URL_DEFAULT, APPLE_TOKEN_URL_DEFAULT, createAppleRevokeClient } from './apple-revoke-client.js'

// =============================================================================
// 测试夹具
// =============================================================================

const baseApiEnv = {
  DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/bita_test',
  JWT_SECRET: 'x'.repeat(32),
  S3_BUCKET: 'test-bucket',
  S3_ACCESS_KEY: 'test-access',
  S3_SECRET_KEY: 'test-secret',
}

async function createEs256KeyPair() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true })
  const privateKeyPem = await exportPKCS8(privateKey)
  const privateKeyBase64 = Buffer.from(privateKeyPem, 'utf8').toString('base64')
  return { publicKey, privateKeyPem, privateKeyBase64 }
}

function expectAppErrorCode(code: AppError['code']) {
  return (error: unknown) => {
    assert.ok(error instanceof AppError)
    assert.equal(error.code, code)
    return true
  }
}

// =============================================================================
// 配置与启动门禁测试
// =============================================================================

test('APPLE_AUTH_MODE 为 disabled 或非生产 mock 时无需 Apple 撤销私钥配置，生产环境禁止 mock 与明文 JWKS', () => {
  const disabled = getConfig(baseApiEnv)
  assert.equal(disabled.appleAuthMode, 'disabled')
  assert.equal(disabled.appleClientId, APPLE_CLIENT_ID_DEFAULT)
  assert.equal(disabled.appleTeamId, undefined)
  assert.equal(disabled.appleKeyId, undefined)
  assert.equal(disabled.applePrivateKeyPem, undefined)

  const mock = getConfig({ ...baseApiEnv, NODE_ENV: 'test', APPLE_AUTH_MODE: 'mock' })
  assert.equal(mock.appleAuthMode, 'mock')
  assert.equal(mock.appleClientId, APPLE_CLIENT_ID_DEFAULT)
  assert.equal(mock.applePrivateKeyPem, undefined)

  // 缺省 NODE_ENV（默认 production）或显式 production 必须拒绝 mock
  assert.throws(() => getConfig({ ...baseApiEnv, APPLE_AUTH_MODE: 'mock' }), /APPLE_AUTH_MODE/)
  assert.throws(() => getConfig({ ...baseApiEnv, NODE_ENV: 'production', APPLE_AUTH_MODE: 'mock' }), /APPLE_AUTH_MODE/)
  assert.throws(() => getAppleRevokeConfig({ APPLE_AUTH_MODE: 'mock' }), /APPLE_AUTH_MODE/)
  assert.throws(() => getAppleRevokeConfig({ NODE_ENV: 'production', APPLE_AUTH_MODE: 'mock' }), /APPLE_AUTH_MODE/)

  // 生产环境 APPLE_AUTH_MODE=apple 禁止明文 http:// JWKS
  assert.throws(
    () =>
      getConfig({
        ...baseApiEnv,
        NODE_ENV: 'production',
        APPLE_AUTH_MODE: 'apple',
        APPLE_JWKS_URL: 'http://127.0.0.1:9000/jwks',
      }),
    /APPLE_JWKS_URL/,
  )
})

test('APPLE_AUTH_MODE=apple 强制校验独立 Apple 撤销配置，不回退 APNs 且支持 Base64/文件加载', async () => {
  const { privateKeyPem, privateKeyBase64 } = await createEs256KeyPair()
  const appleBase = {
    ...baseApiEnv,
    APPLE_AUTH_MODE: 'apple',
  }

  // 仅配置 APNS_* 时必须抛错，绝不隐式回退
  assert.throws(
    () =>
      getConfig({
        ...appleBase,
        APNS_TEAM_ID: 'APNS_TEAM',
        APNS_KEY_ID: 'APNS_KEY',
        APNS_PRIVATE_KEY_BASE64: privateKeyBase64,
      }),
    /APPLE_TEAM_ID/,
  )

  // 逐项缺失与非法格式校验
  assert.throws(
    () =>
      getConfig({
        ...appleBase,
        APPLE_TEAM_ID: 'TEAM123456',
        APPLE_PRIVATE_KEY_BASE64: privateKeyBase64,
      }),
    /APPLE_KEY_ID/,
  )
  assert.throws(
    () =>
      getConfig({
        ...appleBase,
        APPLE_TEAM_ID: 'TEAM123456',
        APPLE_KEY_ID: 'KEY1234567',
      }),
    /APPLE_PRIVATE_KEY_BASE64/,
  )
  assert.throws(
    () =>
      getConfig({
        ...appleBase,
        APPLE_TEAM_ID: 'TEAM123456',
        APPLE_KEY_ID: 'KEY1234567',
        APPLE_CLIENT_ID: '   ',
        APPLE_PRIVATE_KEY_BASE64: privateKeyBase64,
      }),
    /APPLE_CLIENT_ID/,
  )
  assert.throws(
    () =>
      getConfig({
        ...appleBase,
        APPLE_TEAM_ID: 'TEAM123456',
        APPLE_KEY_ID: 'KEY1234567',
        APPLE_PRIVATE_KEY_BASE64: Buffer.from('not-a-valid-pem', 'utf8').toString('base64'),
      }),
    /APPLE_PRIVATE_KEY_BASE64/,
  )
  assert.throws(
    () =>
      getConfig(
        {
          ...appleBase,
          APPLE_TEAM_ID: 'TEAM123456',
          APPLE_KEY_ID: 'KEY1234567',
          APPLE_PRIVATE_KEY_PATH: '/missing/apple.p8',
        },
        () => {
          throw new Error('ENOENT')
        },
      ),
    /APPLE_PRIVATE_KEY_PATH/,
  )
  assert.throws(
    () =>
      getConfig(
        {
          ...appleBase,
          APPLE_TEAM_ID: 'TEAM123456',
          APPLE_KEY_ID: 'KEY1234567',
          APPLE_PRIVATE_KEY_PATH: '/bad/apple.p8',
        },
        () => 'INVALID KEY CONTENT',
      ),
    /APPLE_PRIVATE_KEY_PATH/,
  )

  const credentials = { ...appleBase, APPLE_TEAM_ID: 'TEAM123456', APPLE_KEY_ID: 'KEY1234567' }
  assert.throws(
    () => getConfig({ ...credentials, APPLE_PRIVATE_KEY_PATH: '/key.p8', APPLE_PRIVATE_KEY_BASE64: privateKeyBase64 }),
    /APPLE_PRIVATE_KEY_BASE64/,
  )
  assert.throws(
    () =>
      getConfig(
        { ...credentials, APPLE_PRIVATE_KEY_PATH: '/key.p8' },
        () => '-----BEGIN PRIVATE KEY-----\nbad\n-----END PRIVATE KEY-----',
      ),
    /APPLE_PRIVATE_KEY_PATH/,
  )

  // Base64 加载成功且默认 APPLE_CLIENT_ID 生效
  const fromBase64 = getConfig({
    ...appleBase,
    APPLE_TEAM_ID: 'TEAM123456',
    APPLE_KEY_ID: 'KEY1234567',
    APPLE_PRIVATE_KEY_BASE64: privateKeyBase64,
  })
  assert.equal(fromBase64.appleTeamId, 'TEAM123456')
  assert.equal(fromBase64.appleClientId, APPLE_CLIENT_ID_DEFAULT)
  assert.equal(fromBase64.appleKeyId, 'KEY1234567')
  assert.equal(fromBase64.applePrivateKeyPem, privateKeyPem)

  // 文件路径加载成功（含 Base64 留空回退与自定义 Client ID）
  const fromPath = getConfig(
    {
      ...appleBase,
      APPLE_TEAM_ID: 'TEAM123456',
      APPLE_CLIENT_ID: 'com.guqinghua.bita.staging',
      APPLE_KEY_ID: 'KEY1234567',
      APPLE_PRIVATE_KEY_BASE64: '',
      APPLE_PRIVATE_KEY_PATH: '/secrets/apple-signin.p8',
    },
    (path) => {
      assert.equal(path, '/secrets/apple-signin.p8')
      return privateKeyPem
    },
  )
  assert.equal(fromPath.appleClientId, 'com.guqinghua.bita.staging')
  assert.equal(fromPath.applePrivateKeyPem, privateKeyPem)
})

test('ACCOUNT_DELETION_POLL_INTERVAL_MS 校验默认值与 500-60000 范围', () => {
  assert.equal(getAccountDeletionConfig({}).accountDeletionPollIntervalMs, 5000)
  assert.equal(
    getAccountDeletionConfig({ ACCOUNT_DELETION_POLL_INTERVAL_MS: '500' }).accountDeletionPollIntervalMs,
    500,
  )
  assert.equal(
    getAccountDeletionConfig({ ACCOUNT_DELETION_POLL_INTERVAL_MS: '60000' }).accountDeletionPollIntervalMs,
    60_000,
  )

  for (const invalid of ['499', '60001', '0', '-100', '1.5', 'abc']) {
    assert.throws(
      () => getAccountDeletionConfig({ ACCOUNT_DELETION_POLL_INTERVAL_MS: invalid }),
      /ACCOUNT_DELETION_POLL_INTERVAL_MS/,
    )
  }

  const worker = getWorkerConfig(
    {
      DATABASE_URL: baseApiEnv.DATABASE_URL,
      NODE_ENV: 'test',
      AI_GENERATOR_MODE: 'mock',
      ACCOUNT_DELETION_POLL_INTERVAL_MS: '2500',
    },
    { enableMealJobs: true },
  )
  assert.equal(worker.accountDeletionPollIntervalMs, 2500)
})

// =============================================================================
// 多模式撤销行为测试
// =============================================================================

test('disabled 与 mock 模式遵循既定错误码与测试触发码', async () => {
  const disabledClient = createAppleRevokeClient({ appleAuthMode: 'disabled' })
  await assert.rejects(
    () => disabledClient.revokeByAuthorizationCode('any-code'),
    expectAppErrorCode('APPLE_AUTH_UNAVAILABLE'),
  )

  const mockClient = createAppleRevokeClient({ appleAuthMode: 'mock' })
  assert.equal(await mockClient.revokeByAuthorizationCode('valid-mock-code'), 'skipped_mock')
  await assert.rejects(() => mockClient.revokeByAuthorizationCode('   '), expectAppErrorCode('ACCOUNT_REAUTH_REQUIRED'))
  await assert.rejects(
    () => mockClient.revokeByAuthorizationCode('mock-revoke-expired'),
    expectAppErrorCode('APPLE_REAUTH_EXPIRED'),
  )
  await assert.rejects(
    () => mockClient.revokeByAuthorizationCode('mock-revoke-fail'),
    expectAppErrorCode('APPLE_REVOKE_FAILED'),
  )
})

// =============================================================================
// 真实 apple 模式两步撤销测试
// =============================================================================

test('apple 模式签发 ES256 client_secret 并用 refresh_token 完成两步撤销', async () => {
  const { publicKey, privateKeyPem } = await createEs256KeyPair()
  const requests: Array<{ url: string; contentType: string | null; params: URLSearchParams }> = []

  const client = createAppleRevokeClient({
    appleAuthMode: 'apple',
    appleTeamId: 'TEAM123456',
    appleClientId: 'com.guqinghua.bita',
    appleKeyId: 'KEY7654321',
    applePrivateKeyPem: privateKeyPem,
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const headers = new Headers(init?.headers)
      const params = new URLSearchParams(String(init?.body ?? ''))
      requests.push({ url, contentType: headers.get('content-type'), params })

      if (url === APPLE_TOKEN_URL_DEFAULT) {
        return new Response(
          JSON.stringify({
            access_token: 'apple-access-token',
            refresh_token: 'apple-refresh-token',
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === APPLE_REVOKE_URL_DEFAULT) {
        return new Response('', { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
  })

  const status = await client.revokeByAuthorizationCode('fresh-auth-code')
  assert.equal(status, 'succeeded')
  assert.equal(requests.length, 2)

  // 验证 /auth/token 表单和 client_secret JWT
  const tokenReq = requests[0]
  assert.equal(tokenReq.url, APPLE_TOKEN_URL_DEFAULT)
  assert.equal(tokenReq.contentType, 'application/x-www-form-urlencoded')
  assert.equal(tokenReq.params.get('client_id'), 'com.guqinghua.bita')
  assert.equal(tokenReq.params.get('code'), 'fresh-auth-code')
  assert.equal(tokenReq.params.get('grant_type'), 'authorization_code')

  const clientSecret = tokenReq.params.get('client_secret')
  assert.ok(clientSecret)
  const verified = await jwtVerify(clientSecret, publicKey, {
    algorithms: ['ES256'],
    issuer: 'TEAM123456',
    subject: 'com.guqinghua.bita',
    audience: 'https://appleid.apple.com',
  })
  assert.equal(verified.protectedHeader.kid, 'KEY7654321')
  assert.equal(typeof verified.payload.iat, 'number')
  assert.equal(typeof verified.payload.exp, 'number')
  assert.equal((verified.payload.exp as number) - (verified.payload.iat as number), 300)

  // 验证 /auth/revoke 优先使用 refresh_token
  const revokeReq = requests[1]
  assert.equal(revokeReq.url, APPLE_REVOKE_URL_DEFAULT)
  assert.equal(revokeReq.contentType, 'application/x-www-form-urlencoded')
  assert.equal(revokeReq.params.get('client_id'), 'com.guqinghua.bita')
  assert.equal(revokeReq.params.get('client_secret'), clientSecret)
  assert.equal(revokeReq.params.get('token'), 'apple-refresh-token')
  assert.equal(revokeReq.params.get('token_type_hint'), 'refresh_token')
})

test('apple 模式在无 refresh_token 时回退撤销 access_token', async () => {
  const { privateKeyPem } = await createEs256KeyPair()
  let revokeParams: URLSearchParams | null = null

  const client = createAppleRevokeClient({
    appleAuthMode: 'apple',
    appleTeamId: 'TEAM123456',
    appleKeyId: 'KEY7654321',
    applePrivateKeyPem: privateKeyPem,
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === APPLE_TOKEN_URL_DEFAULT) {
        return new Response(JSON.stringify({ access_token: 'fallback-access-token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      revokeParams = new URLSearchParams(String(init?.body ?? ''))
      return new Response('', { status: 200 })
    },
  })

  const status = await client.revokeByAuthorizationCode('auth-code-without-refresh')
  assert.equal(status, 'succeeded')
  assert.ok(revokeParams)
  assert.equal((revokeParams as URLSearchParams).get('token'), 'fallback-access-token')
  assert.equal((revokeParams as URLSearchParams).get('token_type_hint'), 'access_token')
})

test('apple 模式将 /auth/token 400 invalid_grant 分类为 APPLE_REAUTH_EXPIRED 且阻断后续撤销', async () => {
  const { privateKeyPem } = await createEs256KeyPair()
  let callCount = 0

  const client = createAppleRevokeClient({
    appleAuthMode: 'apple',
    appleTeamId: 'TEAM123456',
    appleKeyId: 'KEY7654321',
    applePrivateKeyPem: privateKeyPem,
    fetchFn: async () => {
      callCount += 1
      return new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  await assert.rejects(
    () => client.revokeByAuthorizationCode('expired-code'),
    expectAppErrorCode('APPLE_REAUTH_EXPIRED'),
  )
  assert.equal(callCount, 1)
})

test('apple 模式将非 invalid_grant 错误、缺失令牌、超时与撤销失败统一分类为 APPLE_REVOKE_FAILED', async () => {
  const { privateKeyPem } = await createEs256KeyPair()
  const baseConfig = {
    appleAuthMode: 'apple' as const,
    appleTeamId: 'TEAM123456',
    appleKeyId: 'KEY7654321',
    applePrivateKeyPem: privateKeyPem,
  }

  // 1. /auth/token 返回 400 invalid_client
  const invalidClient = createAppleRevokeClient({
    ...baseConfig,
    fetchFn: async () =>
      new Response(JSON.stringify({ error: 'invalid_client' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  })
  await assert.rejects(
    () => invalidClient.revokeByAuthorizationCode('code-1'),
    expectAppErrorCode('APPLE_REVOKE_FAILED'),
  )

  // 2. /auth/token 返回 503
  const token5xx = createAppleRevokeClient({
    ...baseConfig,
    fetchFn: async () => new Response('Service Unavailable', { status: 503 }),
  })
  await assert.rejects(() => token5xx.revokeByAuthorizationCode('code-2'), expectAppErrorCode('APPLE_REVOKE_FAILED'))

  // 3. /auth/token 返回 200 但同时缺少 refresh_token 和 access_token
  const missingTokens = createAppleRevokeClient({
    ...baseConfig,
    fetchFn: async () =>
      new Response(JSON.stringify({ token_type: 'Bearer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  })
  await assert.rejects(
    () => missingTokens.revokeByAuthorizationCode('code-3'),
    expectAppErrorCode('APPLE_REVOKE_FAILED'),
  )

  // 4. /auth/revoke 返回 500
  const revoke5xx = createAppleRevokeClient({
    ...baseConfig,
    fetchFn: async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === APPLE_TOKEN_URL_DEFAULT) {
        return new Response(JSON.stringify({ refresh_token: 'secret-refresh-token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('Internal Server Error', { status: 500 })
    },
  })
  await assert.rejects(
    () => revoke5xx.revokeByAuthorizationCode('sensitive-auth-code'),
    (error: unknown) => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'APPLE_REVOKE_FAILED')
      assert.equal(error.message.includes('secret-refresh-token'), false)
      assert.equal(error.message.includes('sensitive-auth-code'), false)
      return true
    },
  )

  // 5. 请求超时触发 AbortSignal
  const timedOut = createAppleRevokeClient({
    ...baseConfig,
    timeoutMs: 25,
    fetchFn: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }),
  })
  await assert.rejects(
    () => timedOut.revokeByAuthorizationCode('code-timeout'),
    expectAppErrorCode('APPLE_REVOKE_FAILED'),
  )
})
