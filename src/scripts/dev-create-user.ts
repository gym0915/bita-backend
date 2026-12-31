/**
 * [INPUT]: 读取数据库与开发认证配置、命令参数和标准输入。
 * [OUTPUT]: 创建开发账号，输出用户 ID 和账号名。
 * [POS]: 调用认证业务的本地建号入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { getDevUserConfig } from '../config.js'
import { createDatabase } from '../db/client.js'
import { createAuthRepository } from '../repositories/auth-repository.js'
import { createUserSchema } from '../schemas/auth.js'
import { createAuthService } from '../services/auth-service.js'

async function readPassword() {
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
  process.stderr.write('输入开发账号密码：')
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
  let config: ReturnType<typeof getDevUserConfig>
  try {
    config = getDevUserConfig()
  } catch (error) {
    console.error(error instanceof Error ? error.message : '配置无效')
    process.exitCode = 1
    return
  }
  if (!config.devAuthEnabled) {
    console.error('本地建号需要开启开发认证')
    process.exitCode = 1
    return
  }

  const { values } = parseArgs({ options: { account: { type: 'string' }, name: { type: 'string' } } })
  if (!values.account?.trim() || !values.name?.trim()) {
    console.error('请指定 --account 和 --name')
    process.exitCode = 1
    return
  }
  const input = createUserSchema.parse({
    account: values.account,
    displayName: values.name,
    password: await readPassword(),
  })

  const { db, pool } = createDatabase(config.databaseUrl)
  try {
    const auth = createAuthService(
      createAuthRepository(db, {
        quotaFingerprintSecret: config.quotaFingerprintSecret,
        jwtSecret: config.jwtSecret,
      }),
      config,
    )
    console.log(JSON.stringify(await auth.createDevUser(input)))
  } finally {
    await pool.end()
  }
}

main().catch(() => {
  console.error('建号失败')
  process.exitCode = 1
})
