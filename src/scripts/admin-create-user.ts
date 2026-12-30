/**
 * [INPUT]: 读取 DATABASE_URL、CLI 参数（--username/--password/--display-name）或环境变量及可选标准输入密码。
 * [OUTPUT]: 创建运营后台管理员账号并输出脱敏 JSON（id、username、displayName）。
 * [POS]: 运营后台初始化与日常运维创建管理员账号的独立 CLI 入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { env, getDatabaseUrl } from '../config.js'
import { createDatabase } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { createAdminAuthRepository } from '../repositories/admin-auth-repository.js'
import { adminCreateUserSchema } from '../schemas/admin.js'
import { createAdminAuthService } from '../services/admin-auth-service.js'

async function readPasswordFromStdin(): Promise<string> {
  if (!process.stdin.isTTY) {
    process.stdin.setEncoding('utf8')
    let password = ''
    for await (const chunk of process.stdin) password += chunk
    return password.replace(/\r?\n$/, '')
  }

  const muted = new Writable({
    write(_chunk, _encoding, done) {
      done()
    },
  })
  const terminal = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 })
  process.stderr.write('输入管理员密码：')
  try {
    return await new Promise<string>((resolve, reject) => {
      terminal.once('close', reject)
      terminal.once('SIGINT', () => terminal.close())
      terminal.question('', resolve)
    })
  } finally {
    terminal.close()
    process.stderr.write('\n')
  }
}

async function main() {
  const settings = env()
  let databaseUrl: string
  try {
    databaseUrl = getDatabaseUrl(settings)
  } catch (error) {
    console.error(error instanceof Error ? error.message : '数据库配置无效')
    process.exitCode = 1
    return
  }

  const { values } = parseArgs({
    options: {
      username: { type: 'string' },
      password: { type: 'string' },
      'display-name': { type: 'string' },
    },
  })

  const username = values.username?.trim() || settings.ADMIN_USERNAME?.trim()
  const displayName = values['display-name']?.trim() || settings.ADMIN_DISPLAY_NAME?.trim() || username
  const providedPassword = values.password ?? settings.ADMIN_PASSWORD

  if (!username || !displayName) {
    console.error('请通过 --username（或 ADMIN_USERNAME）指定管理员用户名，可选 --display-name 与 --password')
    process.exitCode = 1
    return
  }

  const password =
    providedPassword !== undefined && providedPassword !== '' ? providedPassword : await readPasswordFromStdin()
  const parsed = adminCreateUserSchema.safeParse({ username, password, displayName })
  if (!parsed.success) {
    console.error(`参数校验失败：${parsed.error.issues.map((issue) => issue.message).join('；')}`)
    process.exitCode = 1
    return
  }

  const { db, pool } = createDatabase(databaseUrl)
  try {
    const adminAuth = createAdminAuthService(createAdminAuthRepository(db))
    const created = await adminAuth.createAdminUser(parsed.data)
    console.log(JSON.stringify({ id: created.id, username: created.username, displayName: created.displayName }))
  } finally {
    await pool.end()
  }
}

main().catch((error) => {
  if (error instanceof AppError) {
    console.error(error.message)
  } else {
    console.error('创建管理员账号失败')
  }
  process.exitCode = 1
})
