/**
 * [INPUT]: 依赖 Node test/assert 及短 ID 与额度身份指纹纯函数。
 * [OUTPUT]: 验证 8 位纯数字短 ID 格式、边界校验与 HMAC-SHA256 身份指纹的确定性及密钥隔离。
 * [POS]: Story 10.1 与 10.2 纯函数单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { computeQuotaIdentityHash, resolveQuotaFingerprintSecret } from './quota-fingerprint.js'
import { generateShortId, isValidShortId } from './short-id.js'

test('generateShortId 持续生成首位非 0 的 8 位纯数字短 ID', () => {
  for (let i = 0; i < 200; i += 1) {
    const id = generateShortId()
    assert.equal(id.length, 8)
    assert.equal(isValidShortId(id), true)
    assert.notEqual(id[0], '0')
  }
  assert.equal(isValidShortId('01234567'), false)
  assert.equal(isValidShortId('1234567'), false)
  assert.equal(isValidShortId('123456789'), false)
  assert.equal(isValidShortId('1234567a'), false)
})

test('quota-fingerprint 计算不可逆 64 位十六进制 HMAC 且不同密钥与主体隔离', () => {
  const derived = resolveQuotaFingerprintSecret({ jwtSecret: '0123456789abcdef0123456789abcdef' })
  const explicit = resolveQuotaFingerprintSecret({
    quotaFingerprintSecret: 'fedcba9876543210fedcba9876543210',
    jwtSecret: '0123456789abcdef0123456789abcdef',
  })
  assert.equal(explicit, 'fedcba9876543210fedcba9876543210')
  assert.notEqual(derived, explicit)

  const h1 = computeQuotaIdentityHash('apple', 'sub-1001', explicit)
  const h2 = computeQuotaIdentityHash('apple', 'sub-1001', explicit)
  const h3 = computeQuotaIdentityHash('apple', 'sub-1002', explicit)
  const h4 = computeQuotaIdentityHash('dev_password', 'sub-1001', explicit)

  assert.match(h1, /^[0-9a-f]{64}$/)
  assert.equal(h1, h2)
  assert.notEqual(h1, h3)
  assert.notEqual(h1, h4)
  assert.equal(h1.includes('sub-1001'), false)
})
