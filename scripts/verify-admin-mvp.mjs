/**
 * [INPUT]: 从同名环境变量或 --admin-base-url、--api-base-url、--admin-username、--admin-password 读取配置。
 * [OUTPUT]: 输出检查结果，失败时返回非零退出码。
 * [POS]: 用原生 fetch 验证后台会话、用户接口、公开目录缓存与网关隔离。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { parseArgs } from 'node:util'

let stage = '读取配置'
function check(ok) {
  if (!ok) throw new Error()
}

async function request(base, path, options = {}, expected = [200]) {
  stage = path
  const response = await fetch(base + path, { ...options, redirect: 'manual', signal: AbortSignal.timeout(15000) })
  stage += ` (HTTP ${response.status})`
  check(expected.includes(response.status))
  return response
}

const count = (value) => Number.isSafeInteger(value) && value >= 0
const string = (value) => typeof value === 'string'
const nullable = (value) => value === null || string(value)
function fields(row, keys, valid) {
  return keys.split(' ').every((key) => valid(row[key]))
}

async function verify() {
  const names = ['admin-base-url', 'api-base-url', 'admin-username', 'admin-password']
  const { values } = parseArgs({ options: Object.fromEntries(names.map((name) => [name, { type: 'string' }])) })
  const [adminUrl, apiUrl, username, password] = names.map(
    (name) => values[name] ?? process.env[name.replaceAll('-', '_').toUpperCase()],
  )
  check(adminUrl && username && password)
  const admin = new URL(adminUrl).origin
  const api = new URL(apiUrl ?? admin).origin
  const root = '/api/admin/v1'
  const login = await request(admin, `${root}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const cookie = login.headers
    .getSetCookie()
    .find((value) => value.startsWith('bita_admin_session='))
    ?.split(';')[0]
  check(cookie?.split('=')[1])
  const session = { headers: { cookie } }
  try {
    const profile = (await login.json()).admin
    const me = (await (await request(admin, `${root}/auth/me`, session)).json()).admin
    check(
      me.id &&
        me.id === profile.id &&
        me.username === profile.username &&
        string(me.username) &&
        string(me.displayName) &&
        nullable(me.lastLoginAt),
    )
    console.log('通过：登录与会话')
    const stats = await (await request(admin, `${root}/users/stats`, session)).json()
    check(
      stats.timezone === 'Asia/Shanghai' &&
        fields(
          stats.summary,
          'totalUsers todayNewUsers todayReturningUsers todayDau yesterdayNewUsers yesterdayD1RetainedUsers',
          count,
        ) &&
        Number.isFinite(stats.summary.yesterdayD1RetentionRate),
    )
    check(
      Array.isArray(stats.daily) &&
        stats.daily.every(
          (day) => string(day.date) && fields(day, 'newUsers returningUsers dau d1RetainedFromPrevDay', count),
        ),
    )
    const users = await (await request(admin, `${root}/users`, session)).json()
    check(
      fields(users, 'page pageSize total', count) && users.page > 0 && users.pageSize > 0 && Array.isArray(users.items),
    )
    check(
      users.items.every(
        (user) =>
          fields(user, 'id displayName status createdAt registeredDate', string) &&
          fields(user, 'provider account email lastActiveDate lastSeenAt', nullable) &&
          count(user.activeDaysAfterRegister) &&
          typeof user.returnedAfterRegister === 'boolean',
      ),
    )
    console.log('通过：用户统计与列表')
  } finally {
    const previous = stage
    await request(admin, `${root}/auth/logout`, { ...session, method: 'POST' })
    stage = previous
  }
  const path = '/api/v1/catalog/plating-assets'
  const headers = { 'Accept-Encoding': 'identity' }
  const catalog = await request(api, path, { headers })
  const etag = catalog.headers.get('etag')
  check(etag)
  const payload = await catalog.json()
  check(payload.schemaVersion === 2 && Array.isArray(payload.vessels))
  check(payload.retiredUrls && typeof payload.retiredUrls === 'object' && !Array.isArray(payload.retiredUrls))
  await request(api, path, { headers: { ...headers, 'If-None-Match': etag } }, [304])
  console.log('通过：目录 ETag 与 304')
  if (api !== admin) {
    await request(api, `${root}/auth/me`, {}, [403, 404])
    console.log('通过：网关隔离')
  }
}
verify().catch(() => {
  console.error(`验收失败：${stage}`)
  process.exitCode = 1
})
