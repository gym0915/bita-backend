/**
 * [INPUT]: 使用统一日志器、上下文绑定与脱敏函数。
 * [OUTPUT]: 验证单行 JSON 格式、上下文 requestId 继承、Apple 凭证与注销查询凭证、敏感字段黑名单与密钥/签名模式脱敏。
 * [POS]: 保障生产日志在任何路径下均不会泄露凭据、令牌、签名 URL 或用户原文。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLogger, redactLogString, redactLogValue, runWithLogContext } from './logger.js'

test('输出标准单行 JSON 日志并支持 AsyncLocalStorage requestId 继承', (t) => {
  const infoLogs: string[] = []
  const warnLogs: string[] = []
  const errorLogs: string[] = []
  t.mock.method(console, 'log', (line: string) => infoLogs.push(line))
  t.mock.method(console, 'warn', (line: string) => warnLogs.push(line))
  t.mock.method(console, 'error', (line: string) => errorLogs.push(line))

  const logger = createLogger('api')
  runWithLogContext({ requestId: 'req-trace-1234' }, () => {
    logger.info({ event: 'http_request', route: '/api/v1/jobs', status: 202, durationMs: 12 })
    logger.warn({ event: 'slow_query', requestId: 'req-override-99', durationMs: 900 })
  })
  logger.error({ event: 'startup_failed', errorCode: 'CONFIG_INVALID' })

  const parsedInfo = JSON.parse(infoLogs[0])
  assert.ok(parsedInfo.ts)
  assert.equal(parsedInfo.level, 'info')
  assert.equal(parsedInfo.service, 'api')
  assert.equal(parsedInfo.event, 'http_request')
  assert.equal(parsedInfo.requestId, 'req-trace-1234')
  assert.equal(parsedInfo.status, 202)

  const parsedWarn = JSON.parse(warnLogs[0])
  assert.equal(parsedWarn.level, 'warn')
  assert.equal(parsedWarn.requestId, 'req-override-99')

  const parsedError = JSON.parse(errorLogs[0])
  assert.equal(parsedError.level, 'error')
  assert.equal(parsedError.requestId, undefined)
})

test('强制脱敏黑名单键名，且不误伤安全指标字段', (t) => {
  const logs: string[] = []
  t.mock.method(console, 'log', (line: string) => logs.push(line))
  const logger = createLogger('worker')

  logger.info({
    event: 'sensitive_test',
    password: 'my-secret-password',
    authorization: 'Bearer abc.def.ghi',
    token: 'raw-token',
    refreshToken: 'refresh-123',
    accessToken: 'access-123',
    statusToken: 'sensitive',
    statusTokenHash: 'sensitive',
    'X-Deletion-Status-Token': 'sensitive',
    applePrivateKeyPem: 'sensitive',
    APPLE_PRIVATE_KEY_BASE64: 'sensitive',
    identityToken: 'sensitive',
    rawNonce: 'sensitive',
    authorizationCode: 'sensitive',
    appleRefreshToken: 'sensitive',
    clientSecret: 'sensitive',
    secret: 'top-secret',
    apiKey: 'key-123',
    privateKey: 'pem-body',
    pushToken: 'a'.repeat(64),
    signedUrl: 'https://oss.example.com/a.jpg?X-Amz-Signature=sig',
    uploadUrl: 'https://oss.example.com/up',
    downloadUrl: 'https://oss.example.com/down',
    sourceText: '用户输入的隐私菜谱原文',
    nested: {
      jwt_secret: 'nested-jwt',
      imageBase64: 'AAAA',
    },
    tokenPrefix: 'abcdef',
    totalTokens: 128,
    inputTokens: 80,
    outputTokens: 48,
  })

  const entry = JSON.parse(logs[0])
  for (const key of [
    'password',
    'authorization',
    'token',
    'refreshToken',
    'accessToken',
    'statusToken',
    'statusTokenHash',
    'X-Deletion-Status-Token',
    'applePrivateKeyPem',
    'APPLE_PRIVATE_KEY_BASE64',
    'identityToken',
    'rawNonce',
    'authorizationCode',
    'appleRefreshToken',
    'clientSecret',
    'secret',
    'apiKey',
    'privateKey',
    'pushToken',
    'signedUrl',
    'uploadUrl',
    'downloadUrl',
    'sourceText',
  ]) {
    assert.equal(entry[key], '[REDACTED]', `${key} 必须被脱敏`)
  }
  assert.equal(entry.nested.jwt_secret, '[REDACTED]')
  assert.equal(entry.nested.imageBase64, '[REDACTED]')
  assert.equal(entry.tokenPrefix, 'abcdef')
  assert.equal(entry.totalTokens, 128)
  assert.equal(entry.inputTokens, 80)
  assert.equal(entry.outputTokens, 48)
})

test('强制脱敏字符串值中的 Bearer、S3 签名 URL、私钥、sk- 密钥、连接串密码与 Base64 图片', () => {
  const samples = [
    'Authorization failed: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'Put failed on https://s3.example.com/bucket/key?X-Amz-Signature=deadbeef123&Expires=999',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----',
    'Upstream error with sk-1234567890abcdef1234',
    'postgres://bita_user:SuperSecretPwd@127.0.0.1:5432/bita_prod',
    'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD',
  ]
  for (const sample of samples) {
    const redacted = redactLogString(sample)
    assert.ok(redacted.includes('[REDACTED_SECRET]'), `未匹配脱敏: ${sample}`)
    assert.equal(redacted.includes('eyJhbGci'), false)
    assert.equal(redacted.includes('deadbeef123'), false)
    assert.equal(redacted.includes('MIIEvQIBADAN'), false)
    assert.equal(redacted.includes('sk-1234567890abcdef1234'), false)
    assert.equal(redacted.includes('SuperSecretPwd'), false)
    assert.equal(redacted.includes('/9j/4AAQSkZJRg'), false)
  }

  const sanitizedError = redactLogValue(new Error('connect postgres://user:pass123@db:5432/app failed')) as Record<
    string,
    unknown
  >
  assert.equal(sanitizedError.stack, undefined)
  assert.equal(String(sanitizedError.message).includes('pass123'), false)
})
