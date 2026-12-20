/**
 * [INPUT]: 调用 scripts/backup/ 下的 Shell 脚本与函数，不依赖真实云存储或生产密钥。
 * [OUTPUT]: 验证脚本语法、media 备份禁 --delete、隔离恢复防呆护栏、脱敏告警 JSON 与 age 加解密往返。
 * [POS]: Story 7.6 备份与恢复脚本的 CI 自动化防线（与真实隔离演练互补）。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const BACKUP_DIR = resolve(process.cwd(), 'scripts/backup')
const COMMON_SH = join(BACKUP_DIR, 'common.sh')
const SCRIPTS = ['common.sh', 'backup-db.sh', 'backup-media.sh', 'restore-verify.sh']

function hasCommand(cmd: string): boolean {
  const result = spawnSync('which', [cmd], { encoding: 'utf8' })
  return result.status === 0
}

test('全部备份脚本通过 bash -n 语法检查且 backup-media.sh 不使用 --delete', async () => {
  for (const script of SCRIPTS) {
    const fullPath = join(BACKUP_DIR, script)
    const check = spawnSync('bash', ['-n', fullPath], { encoding: 'utf8' })
    assert.equal(check.status, 0, `${script} 语法检查失败: ${check.stderr}`)
  }

  const mediaScript = await readFile(join(BACKUP_DIR, 'backup-media.sh'), 'utf8')
  const executableSyncLines = mediaScript
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('#') && line.includes('s3 sync'))
  assert.ok(executableSyncLines.length >= 1, '未找到 s3 sync 调用')
  for (const line of executableSyncLines) {
    assert.equal(line.includes('--delete'), false, `s3 sync 严禁携带 --delete: ${line}`)
  }
})

test('restore-verify 防呆函数拒绝真实数据库与受保护存储桶', () => {
  const forbiddenDbs = ['bita_dev', 'bita_staging', 'bita_prod', 'postgres', 'template0', 'bita_dev_copy', '']
  for (const db of forbiddenDbs) {
    const result = spawnSync('bash', ['-c', `source "${COMMON_SH}" && assert_restore_test_db "$1"`, '_', db], {
      encoding: 'utf8',
    })
    assert.notEqual(result.status, 0, `应拒绝数据库名: ${db}`)
  }

  const allowedDb = spawnSync('bash', ['-c', `source "${COMMON_SH}" && assert_restore_test_db "bita_restore_test"`], {
    encoding: 'utf8',
  })
  assert.equal(allowedDb.status, 0)

  const forbiddenBuckets = ['bita-media-prod', 'bita-media-staging', 'bita-backup', 'bita-backup-sh', 'my-bucket', '']
  for (const bucket of forbiddenBuckets) {
    const result = spawnSync('bash', ['-c', `source "${COMMON_SH}" && assert_restore_test_bucket "$1"`, '_', bucket], {
      encoding: 'utf8',
    })
    assert.notEqual(result.status, 0, `应拒绝存储桶名: ${bucket}`)
  }

  const allowedBucket = spawnSync(
    'bash',
    ['-c', `source "${COMMON_SH}" && assert_restore_test_bucket "bita-restore-test"`],
    { encoding: 'utf8' },
  )
  assert.equal(allowedBucket.status, 0)
})

test('backup-db.sh 在缺少配置或收到非法参数时触发脱敏告警且不泄露敏感值', () => {
  const fakeSecret = 'super-secret-password-do-not-leak'
  const result = spawnSync('bash', [join(BACKUP_DIR, 'backup-db.sh')], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      BACKUP_ENV: 'staging',
      BACKUP_BUCKET: '',
      BACKUP_AGE_PUBLIC_KEY: 'invalid-key',
      PG_DUMP_PASSWORD: fakeSecret,
      BACKUP_AWS_SECRET_ACCESS_KEY: fakeSecret,
      ALERT_WEBHOOK_URL: '',
    },
  })
  assert.notEqual(result.status, 0)
  assert.equal(result.stdout.includes(fakeSecret), false)
  assert.equal(result.stderr.includes(fakeSecret), false)
  assert.ok(result.stdout.includes('backup_db_failed'))
  assert.ok(result.stdout.includes('alert_dry_run'))
})

test('common.sh send_backup_alert 输出与 alert-probe.mjs 兼容的 JSON 载荷', () => {
  const result = spawnSync(
    'bash',
    [
      '-c',
      `source "${COMMON_SH}" && send_backup_alert "backup_media_failed" "P1" "staging" "图片备份失败" "stage=sync_media"`,
    ],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ALERT_WEBHOOK_URL: '' },
    },
  )
  assert.equal(result.status, 0)
  const parsed = JSON.parse(result.stdout.trim())
  assert.equal(parsed.event, 'alert_dry_run')
  assert.equal(parsed.key, 'backup_media_failed')
  assert.equal(parsed.severity, 'P1')
  assert.equal(parsed.env, 'staging')
  assert.equal(parsed.status, 'firing')
})

test('age 公私钥加密、SHA-256 校验与解密往返验证（未解密不可读明文）', async (t) => {
  if (!hasCommand('age') || !hasCommand('age-keygen')) {
    t.skip('当前环境未安装 age / age-keygen')
    return
  }

  const dir = await mkdtemp(join(tmpdir(), 'bita-age-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const identityFile = join(dir, 'identity.txt')
  const keygenOut = execFileSync('age-keygen', ['-o', identityFile], { encoding: 'utf8' })
  await chmod(identityFile, 0o600)
  const identityContent = await readFile(identityFile, 'utf8')
  const publicKeyMatch = /public key:\s*(age1[0-9a-z]+)/i.exec(`${keygenOut}\n${identityContent}`)
  assert.ok(publicKeyMatch?.[1], '未能解析 age 公钥')
  const publicKey = publicKeyMatch[1]

  const plainFile = join(dir, 'sample.sql')
  const encryptedFile = join(dir, 'sample.sql.age')
  const decryptedFile = join(dir, 'restored.sql')
  const sentinel = 'BITA_RECIPE_SENTINEL_红烧肉_2026'
  await writeFile(plainFile, `INSERT INTO recipes (title) VALUES ('${sentinel}');\n`, 'utf8')

  execFileSync('age', ['-r', publicKey, '-o', encryptedFile, plainFile])
  const cipherBytes = await readFile(encryptedFile)
  assert.equal(cipherBytes.includes(Buffer.from(sentinel, 'utf8')), false, '密文不应包含明文内容')

  const shaBefore = execFileSync('bash', ['-c', `source "${COMMON_SH}" && sha256_file "$1"`, '_', encryptedFile], {
    encoding: 'utf8',
  }).trim()
  assert.match(shaBefore, /^[0-9a-f]{64}$/)

  execFileSync('age', ['-d', '-i', identityFile, '-o', decryptedFile, encryptedFile])
  const restoredContent = await readFile(decryptedFile, 'utf8')
  assert.equal(restoredContent, `INSERT INTO recipes (title) VALUES ('${sentinel}');\n`)
})
