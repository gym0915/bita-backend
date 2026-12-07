/**
 * [INPUT]: 使用 dotenv 加载本地环境变量，使用 Zod 校验认证配置。
 * [OUTPUT]: 提供经过验证的服务与数据库配置。
 * [POS]: 服务和迁移工具共用的配置边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { config as loadEnv } from 'dotenv'
import { z } from 'zod'

loadEnv({ path: '.env.local', quiet: true })

export function getDatabaseUrl(): string {
  const value = process.env.DATABASE_URL
  if (!value) throw new Error('缺少 DATABASE_URL')
  try {
    const url = new URL(value)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname || url.pathname === '/') throw new Error()
  } catch {
    throw new Error('DATABASE_URL 格式无效')
  }
  return value
}

const positiveSeconds = z.string().regex(/^\d+$/).transform(Number).pipe(
  z.number().int().min(1).max(2147483647),
)

const authConfig = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  DEV_AUTH_ENABLED: z.enum(['true', 'false']).default('false'),
  JWT_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL_SECONDS: positiveSeconds.prefault('900'),
  TAKEOVER_TOKEN_TTL_SECONDS: positiveSeconds.prefault('300'),
  REFRESH_TOKEN_TTL_SECONDS: positiveSeconds.prefault('2592000'),
})

export function getConfig() {
  const databaseUrl = getDatabaseUrl()
  const host = process.env.HOST ?? '127.0.0.1'
  const rawPort = process.env.PORT ?? '8000'
  if (!host.trim() || /\s/.test(host)) throw new Error('HOST 格式无效')
  if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) throw new Error('PORT 格式无效')
  const auth = authConfig.safeParse(process.env)
  if (!auth.success) {
    const fields = auth.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`认证配置无效：${fields.join(', ')}`)
  }
  return {
    databaseUrl,
    host,
    port: Number(rawPort),
    devAuthEnabled: auth.data.NODE_ENV === 'development' && auth.data.DEV_AUTH_ENABLED === 'true',
    jwtSecret: auth.data.JWT_SECRET,
    accessTokenTtl: auth.data.ACCESS_TOKEN_TTL_SECONDS,
    takeoverTokenTtl: auth.data.TAKEOVER_TOKEN_TTL_SECONDS,
    refreshTokenTtl: auth.data.REFRESH_TOKEN_TTL_SECONDS,
  }
}
