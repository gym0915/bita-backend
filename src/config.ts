/**
 * [INPUT]: 使用 dotenv 加载本地环境变量，使用 Zod 校验进程配置，使用 node:fs 读取私钥，使用 node:crypto 校验曲线。
 * [OUTPUT]: 提供订阅、额度、Apple 认证与撤销、开发认证、运营后台会话、HTTP 限流与反代开关、任务分桶与超时阈值、账号注销轮询间隔、多供应商（DeepSeek/Qwen）Worker 模型、推送、私有媒体及公共资产对象存储配置。
 * [POS]: API 启动门禁校验认证与生产禁 mock、Apple 撤销私钥、任务限额、超时扫盘和存储配置。Worker 加载摆盘图片长边上限、模型路由、推送、存储和账号注销轮询配置。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createPrivateKey } from 'node:crypto'
import fs from 'node:fs'
import { config as loadEnv } from 'dotenv'
import { z } from 'zod'

const localEnv: Record<string, string> = {}
loadEnv({ path: ['.env.local', '.env'], processEnv: localEnv, quiet: true })
export const env = () => ({ ...localEnv, ...process.env })

export function getDatabaseUrl(settings = env()): string {
  const value = settings.DATABASE_URL
  if (!value) throw new Error('缺少 DATABASE_URL')
  try {
    const url = new URL(value)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname || url.pathname === '/')
      throw new Error()
  } catch {
    throw new Error('DATABASE_URL 格式无效')
  }
  return value
}

const positiveSeconds = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(2147483647))
const nodeEnvironment = z.enum(['development', 'test', 'production']).default('production')
const integer = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max))
const envNumber = (schema: z.ZodNumber) => z.string().trim().min(1).transform(Number).pipe(schema)

export const APPLE_JWKS_URL_DEFAULT = 'https://appleid.apple.com/auth/keys'
const defaultBundleId = 'com.guqinghua.bita'
export const APPLE_CLIENT_ID_DEFAULT = defaultBundleId

export type AppleRevokeConfig =
  | { mode: 'disabled' }
  | { mode: 'mock' }
  | {
      mode: 'apple'
      teamId: string
      clientId: string
      keyId: string
      privateKeyPem: string
    }

const appleRevokeEnvConfig = z
  .object({
    APPLE_TEAM_ID: z.string().trim().min(1),
    APPLE_CLIENT_ID: z.string().trim().min(1).default(APPLE_CLIENT_ID_DEFAULT),
    APPLE_KEY_ID: z.string().trim().min(1),
    APPLE_PRIVATE_KEY_BASE64: z.base64().optional(),
    APPLE_PRIVATE_KEY_PATH: z.string().trim().min(1).optional(),
  })
  .refine((data) => Boolean(data.APPLE_PRIVATE_KEY_BASE64) !== Boolean(data.APPLE_PRIVATE_KEY_PATH), {
    path: ['APPLE_PRIVATE_KEY_BASE64'],
  })

function normalizeOptionalEnvValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function getAppleRevokeConfig(
  settings = env(),
  readFileSyncFn: (path: string, encoding: BufferEncoding) => string = (path, encoding) =>
    fs.readFileSync(path, encoding),
): AppleRevokeConfig {
  const envResult = nodeEnvironment.safeParse(settings.NODE_ENV)
  if (!envResult.success) throw new Error('认证配置无效：NODE_ENV')
  const modeResult = authConfig.shape.APPLE_AUTH_MODE.safeParse(settings.APPLE_AUTH_MODE)
  if (!modeResult.success) throw new Error('认证配置无效：APPLE_AUTH_MODE')
  const mode = modeResult.data
  if (mode === 'disabled') return { mode: 'disabled' }
  if (mode === 'mock') {
    if (envResult.data === 'production') throw new Error('认证配置无效：APPLE_AUTH_MODE')
    return { mode: 'mock' }
  }

  const normalizedSettings = {
    APPLE_TEAM_ID: settings.APPLE_TEAM_ID,
    APPLE_CLIENT_ID: settings.APPLE_CLIENT_ID,
    APPLE_KEY_ID: settings.APPLE_KEY_ID,
    APPLE_PRIVATE_KEY_BASE64: normalizeOptionalEnvValue(settings.APPLE_PRIVATE_KEY_BASE64),
    APPLE_PRIVATE_KEY_PATH: normalizeOptionalEnvValue(settings.APPLE_PRIVATE_KEY_PATH),
  }
  const parsed = appleRevokeEnvConfig.safeParse(normalizedSettings)
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`认证配置无效：${fields.join(', ')}`)
  }

  let privateKeyPem: string
  let keySourceField: 'APPLE_PRIVATE_KEY_BASE64' | 'APPLE_PRIVATE_KEY_PATH'
  if (parsed.data.APPLE_PRIVATE_KEY_BASE64) {
    keySourceField = 'APPLE_PRIVATE_KEY_BASE64'
    privateKeyPem = Buffer.from(parsed.data.APPLE_PRIVATE_KEY_BASE64, 'base64').toString('utf8')
  } else if (parsed.data.APPLE_PRIVATE_KEY_PATH) {
    keySourceField = 'APPLE_PRIVATE_KEY_PATH'
    try {
      privateKeyPem = readFileSyncFn(parsed.data.APPLE_PRIVATE_KEY_PATH, 'utf8')
    } catch {
      throw new Error('认证配置无效：APPLE_PRIVATE_KEY_PATH')
    }
  } else {
    throw new Error('认证配置无效：APPLE_PRIVATE_KEY_BASE64')
  }

  try {
    privateKeyPem = privateKeyPem.trimStart()
    const key = createPrivateKey(privateKeyPem)
    if (
      !privateKeyPem.startsWith('-----BEGIN PRIVATE KEY-----') ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    )
      throw new Error()
  } catch {
    throw new Error(`认证配置无效：${keySourceField}`)
  }

  return {
    mode: 'apple',
    teamId: parsed.data.APPLE_TEAM_ID,
    clientId: parsed.data.APPLE_CLIENT_ID,
    keyId: parsed.data.APPLE_KEY_ID,
    privateKeyPem,
  }
}

const authConfig = z.object({
  NODE_ENV: nodeEnvironment,
  DEV_AUTH_ENABLED: z.enum(['true', 'false']).default('false'),
  APPLE_AUTH_MODE: z.enum(['disabled', 'mock', 'apple']).default('disabled'),
  APPLE_ALLOWED_AUDIENCES: z.string().default(defaultBundleId).transform(splitBundleIds),
  APPLE_JWKS_URL: z.url({ protocol: /^https?$/ }).default(APPLE_JWKS_URL_DEFAULT),
  JWT_SECRET: z.string().min(32),
  QUOTA_FINGERPRINT_SECRET: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    z.string().min(32).optional(),
  ),
  ACCESS_TOKEN_TTL_SECONDS: positiveSeconds.prefault('900'),
  TAKEOVER_TOKEN_TTL_SECONDS: positiveSeconds.prefault('300'),
  REFRESH_TOKEN_TTL_SECONDS: positiveSeconds.prefault('2592000'),
})

export const JOB_TIMEOUT_DEFAULTS = {
  queueTimeoutMs: 120_000,
  sweepIntervalMs: 30_000,
  aiTotalTimeoutMs: 360_000,
  processingStaleBufferMs: 120_000,
  processingStaleMs: 480_000,
} as const

const jobConfig = z.object({
  USER_MAX_ACTIVE_RECIPE_JOBS: integer(1, 20).optional(),
  USER_MAX_ACTIVE_MEAL_JOBS: integer(1, 50).prefault('10'),
  MEAL_JOB_MAX_ATTEMPTS: integer(1, 5).prefault('2'),
  USER_MAX_ACTIVE_JOBS: integer(1, 20).prefault('5'),
  RECIPE_JOB_MAX_ATTEMPTS: integer(1, 5).prefault('2'),
  JOB_QUEUE_TIMEOUT_MS: integer(5000, 600_000).prefault(String(JOB_TIMEOUT_DEFAULTS.queueTimeoutMs)),
  JOB_TIMEOUT_SWEEP_INTERVAL_MS: integer(0, 300_000).prefault(String(JOB_TIMEOUT_DEFAULTS.sweepIntervalMs)),
  AI_TOTAL_TIMEOUT_MS: integer(10_000, 480_000).prefault(String(JOB_TIMEOUT_DEFAULTS.aiTotalTimeoutMs)),
  JOB_PROCESSING_STALE_MS: integer(10_000, 1_800_000).optional(),
})

const storageEndpoint = z.url({ protocol: /^https?$/, hostname: /.+/ }).refine((value) => {
  const url = URL.parse(value)
  return url !== null && !url.username && !url.password && !url.search && !url.hash
})

export const MEDIA_STORAGE_DEFAULTS = {
  uploadUrlTtlSeconds: 600,
  downloadUrlTtlSeconds: 900,
  maxBytes: 10485760,
} as const

const storageConfig = z.object({
  S3_INTERNAL_ENDPOINT: storageEndpoint.default('http://127.0.0.1:8333'),
  S3_PUBLIC_ENDPOINT: storageEndpoint.optional(),
  S3_REGION: z.string().trim().min(1).default('us-east-1'),
  S3_BUCKET: z.string().trim().min(1),
  S3_ACCESS_KEY: z.string().trim().min(1),
  S3_SECRET_KEY: z.string().trim().min(1),
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true'),
  MEDIA_UPLOAD_URL_TTL_SECONDS: integer(60, 3600).prefault(String(MEDIA_STORAGE_DEFAULTS.uploadUrlTtlSeconds)),
  MEDIA_DOWNLOAD_URL_TTL_SECONDS: integer(60, 3600).prefault(String(MEDIA_STORAGE_DEFAULTS.downloadUrlTtlSeconds)),
  MEDIA_MAX_BYTES: integer(1024, 52428800).prefault(String(MEDIA_STORAGE_DEFAULTS.maxBytes)),
})

export function getStorageConfig(settings = env()) {
  const result = storageConfig.safeParse(settings)
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`对象存储配置无效：${fields.join(', ')}`)
  }
  const data = result.data
  return {
    internalEndpoint: data.S3_INTERNAL_ENDPOINT,
    publicEndpoint: data.S3_PUBLIC_ENDPOINT ?? data.S3_INTERNAL_ENDPOINT,
    region: data.S3_REGION,
    bucket: data.S3_BUCKET,
    accessKey: data.S3_ACCESS_KEY,
    secretKey: data.S3_SECRET_KEY,
    forcePathStyle: data.S3_FORCE_PATH_STYLE === 'true',
    uploadUrlTtlSeconds: data.MEDIA_UPLOAD_URL_TTL_SECONDS,
    downloadUrlTtlSeconds: data.MEDIA_DOWNLOAD_URL_TTL_SECONDS,
    maxBytes: data.MEDIA_MAX_BYTES,
  }
}

export const ADMIN_SESSION_DEFAULTS = {
  sessionTtlSeconds: 604800,
} as const

const adminEnvConfig = z.object({
  NODE_ENV: nodeEnvironment,
  ADMIN_SESSION_TTL_SECONDS: positiveSeconds.prefault(String(ADMIN_SESSION_DEFAULTS.sessionTtlSeconds)),
  ADMIN_COOKIE_SECURE: z.enum(['true', 'false']).optional(),
})

export function getAdminConfig(settings = env()) {
  const normalized = {
    NODE_ENV: settings.NODE_ENV,
    ADMIN_SESSION_TTL_SECONDS: normalizeOptionalEnvValue(settings.ADMIN_SESSION_TTL_SECONDS),
    ADMIN_COOKIE_SECURE: normalizeOptionalEnvValue(settings.ADMIN_COOKIE_SECURE),
  }
  const result = adminEnvConfig.safeParse(normalized)
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`运营后台配置无效：${fields.join(', ')}`)
  }
  const data = result.data
  return {
    adminSessionTtlSeconds: data.ADMIN_SESSION_TTL_SECONDS,
    adminCookieSecure:
      data.ADMIN_COOKIE_SECURE !== undefined ? data.ADMIN_COOKIE_SECURE === 'true' : data.NODE_ENV === 'production',
  }
}

const publicAssetsOverrideConfig = z.object({
  PUBLIC_ASSETS_S3_BUCKET: z.string().trim().min(1).optional(),
  PUBLIC_ASSETS_PUBLIC_BASE_URL: storageEndpoint.optional(),
  PUBLIC_ASSETS_S3_INTERNAL_ENDPOINT: storageEndpoint.optional(),
  PUBLIC_ASSETS_S3_PUBLIC_ENDPOINT: storageEndpoint.optional(),
  PUBLIC_ASSETS_S3_REGION: z.string().trim().min(1).optional(),
  PUBLIC_ASSETS_S3_ACCESS_KEY: z.string().trim().min(1).optional(),
  PUBLIC_ASSETS_S3_SECRET_KEY: z.string().trim().min(1).optional(),
  PUBLIC_ASSETS_S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).optional(),
})

export const LOCAL_PUBLIC_ASSETS_BASE_URL = '/api/v1/catalog/assets'

export function derivePublicAssetsBaseUrl({
  publicEndpoint,
  bucket,
  forcePathStyle,
}: {
  publicEndpoint: string
  bucket: string
  forcePathStyle: boolean
}): string {
  const trimmed = publicEndpoint.replace(/\/+$/, '')
  if (forcePathStyle) return `${trimmed}/${bucket}`
  const url = new URL(trimmed)
  return `${url.protocol}//${bucket}.${url.host}`
}

export function getPublicAssetsStorageConfig(settings = env()) {
  const base = getStorageConfig(settings)
  const normalized = {
    PUBLIC_ASSETS_S3_BUCKET: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_S3_BUCKET),
    PUBLIC_ASSETS_PUBLIC_BASE_URL: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_PUBLIC_BASE_URL),
    PUBLIC_ASSETS_S3_INTERNAL_ENDPOINT: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_S3_INTERNAL_ENDPOINT),
    PUBLIC_ASSETS_S3_PUBLIC_ENDPOINT: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_S3_PUBLIC_ENDPOINT),
    PUBLIC_ASSETS_S3_REGION: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_S3_REGION),
    PUBLIC_ASSETS_S3_ACCESS_KEY: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_S3_ACCESS_KEY),
    PUBLIC_ASSETS_S3_SECRET_KEY: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_S3_SECRET_KEY),
    PUBLIC_ASSETS_S3_FORCE_PATH_STYLE: normalizeOptionalEnvValue(settings.PUBLIC_ASSETS_S3_FORCE_PATH_STYLE),
  }
  const result = publicAssetsOverrideConfig.safeParse(normalized)
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`公共资产存储配置无效：${fields.join(', ')}`)
  }
  const override = result.data
  const bucket = override.PUBLIC_ASSETS_S3_BUCKET ?? base.bucket
  const internalEndpoint = override.PUBLIC_ASSETS_S3_INTERNAL_ENDPOINT ?? base.internalEndpoint
  const publicEndpoint =
    override.PUBLIC_ASSETS_S3_PUBLIC_ENDPOINT ?? override.PUBLIC_ASSETS_S3_INTERNAL_ENDPOINT ?? base.publicEndpoint
  const forcePathStyle =
    override.PUBLIC_ASSETS_S3_FORCE_PATH_STYLE !== undefined
      ? override.PUBLIC_ASSETS_S3_FORCE_PATH_STYLE === 'true'
      : base.forcePathStyle
  const publicBaseUrl = override.PUBLIC_ASSETS_PUBLIC_BASE_URL
    ? override.PUBLIC_ASSETS_PUBLIC_BASE_URL.replace(/\/+$/, '')
    : override.PUBLIC_ASSETS_S3_BUCKET
      ? derivePublicAssetsBaseUrl({ publicEndpoint, bucket, forcePathStyle }).replace(/\/+$/, '')
      : LOCAL_PUBLIC_ASSETS_BASE_URL

  return {
    ...base,
    internalEndpoint,
    publicEndpoint,
    region: override.PUBLIC_ASSETS_S3_REGION ?? base.region,
    bucket,
    accessKey: override.PUBLIC_ASSETS_S3_ACCESS_KEY ?? base.accessKey,
    secretKey: override.PUBLIC_ASSETS_S3_SECRET_KEY ?? base.secretKey,
    forcePathStyle,
    publicBaseUrl,
  }
}

export function getDevUserConfig(settings = env()) {
  const databaseUrl = getDatabaseUrl(settings)
  const auth = authConfig.safeParse(settings)
  if (!auth.success) {
    const fields = auth.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`认证配置无效：${fields.join(', ')}`)
  }
  if (auth.data.NODE_ENV === 'production' && auth.data.APPLE_AUTH_MODE === 'mock') {
    throw new Error('认证配置无效：APPLE_AUTH_MODE')
  }
  const appleAllowedAudiences = auth.data.APPLE_ALLOWED_AUDIENCES
  if (auth.data.APPLE_AUTH_MODE === 'apple' && !appleAllowedAudiences.length)
    throw new Error('认证配置无效：APPLE_ALLOWED_AUDIENCES')
  if (
    auth.data.NODE_ENV === 'production' &&
    auth.data.APPLE_AUTH_MODE === 'apple' &&
    new URL(auth.data.APPLE_JWKS_URL).protocol !== 'https:'
  ) {
    throw new Error('认证配置无效：APPLE_JWKS_URL')
  }
  return {
    appleAuthMode: auth.data.APPLE_AUTH_MODE,
    appleAllowedAudiences,
    appleJwksUrl: auth.data.APPLE_JWKS_URL,
    databaseUrl,
    devAuthEnabled: auth.data.NODE_ENV === 'development' && auth.data.DEV_AUTH_ENABLED === 'true',
    jwtSecret: auth.data.JWT_SECRET,
    quotaFingerprintSecret: auth.data.QUOTA_FINGERPRINT_SECRET,
    accessTokenTtl: auth.data.ACCESS_TOKEN_TTL_SECONDS,
    takeoverTokenTtl: auth.data.TAKEOVER_TOKEN_TTL_SECONDS,
    refreshTokenTtl: auth.data.REFRESH_TOKEN_TTL_SECONDS,
  }
}

const deviceConfig = z.object({
  APNS_ALLOWED_BUNDLE_IDS: z.string().trim().optional(),
})

const observabilityConfig = z.object({
  APP_VERSION: z.string().trim().min(1).optional(),
  GIT_SHA: z.string().trim().min(1).optional(),
  METRICS_AUTH_TOKEN: z.string().trim().min(1).optional(),
})

const httpSecurityConfig = z.object({
  RATE_LIMIT_ENABLED: z.enum(['true', 'false']).default('true'),
  TRUST_PROXY: z.enum(['true', 'false']).default('true'),
})

export function parseAllowedBundleIds(raw?: string): string[] {
  return raw ? splitBundleIds(raw) : [defaultBundleId]
}

function splitBundleIds(raw: string) {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export type PushConfig =
  | { mode: 'disabled' }
  | { mode: 'mock'; pollIntervalMs: number }
  | {
      mode: 'apns'
      pollIntervalMs: number
      teamId: string
      keyId: string
      privateKeyPem: string
      defaultTopic: string
    }

const pushBaseConfig = z.object({
  NODE_ENV: nodeEnvironment,
  PUSH_MODE: z.enum(['disabled', 'mock', 'apns']).default('disabled'),
  PUSH_POLL_INTERVAL_MS: integer(200, 60_000).prefault('2000'),
})

const apnsEnvConfig = z
  .object({
    APNS_TEAM_ID: z.string().trim().min(1),
    APNS_KEY_ID: z.string().trim().min(1),
    APNS_PRIVATE_KEY_BASE64: z.string().trim().min(1).optional(),
    APNS_PRIVATE_KEY_PATH: z.string().trim().min(1).optional(),
    APNS_DEFAULT_TOPIC: z.string().trim().min(1).default(defaultBundleId),
  })
  .refine((data) => Boolean(data.APNS_PRIVATE_KEY_BASE64 || data.APNS_PRIVATE_KEY_PATH), {
    path: ['APNS_PRIVATE_KEY_BASE64'],
  })

export function getPushConfig(
  settings = env(),
  readFileSyncFn: (path: string, encoding: BufferEncoding) => string = (path, encoding) =>
    fs.readFileSync(path, encoding),
): PushConfig {
  const base = parseWorkerEnv(pushBaseConfig, settings)
  if (base.PUSH_MODE === 'disabled') return { mode: 'disabled' }
  if (base.PUSH_MODE === 'mock') {
    if (base.NODE_ENV === 'production') throw new Error('Worker 配置无效：PUSH_MODE')
    return { mode: 'mock', pollIntervalMs: base.PUSH_POLL_INTERVAL_MS }
  }

  const apns = parseWorkerEnv(apnsEnvConfig, settings)
  let privateKeyPem: string
  if (apns.APNS_PRIVATE_KEY_BASE64) {
    privateKeyPem = Buffer.from(apns.APNS_PRIVATE_KEY_BASE64, 'base64').toString('utf8')
  } else if (apns.APNS_PRIVATE_KEY_PATH) {
    privateKeyPem = readFileSyncFn(apns.APNS_PRIVATE_KEY_PATH, 'utf8')
  } else {
    throw new Error('Worker 配置无效：APNS_PRIVATE_KEY_BASE64')
  }
  if (!privateKeyPem.includes('BEGIN PRIVATE KEY')) {
    throw new Error('Worker 配置无效：APNS_PRIVATE_KEY_BASE64')
  }
  return {
    mode: 'apns',
    pollIntervalMs: base.PUSH_POLL_INTERVAL_MS,
    teamId: apns.APNS_TEAM_ID,
    keyId: apns.APNS_KEY_ID,
    privateKeyPem,
    defaultTopic: apns.APNS_DEFAULT_TOPIC,
  }
}

export const ACCOUNT_DELETION_DEFAULTS = {
  pollIntervalMs: 5000,
} as const

const accountDeletionConfig = z.object({
  ACCOUNT_DELETION_POLL_INTERVAL_MS: integer(500, 60_000).prefault(String(ACCOUNT_DELETION_DEFAULTS.pollIntervalMs)),
})

export function getAccountDeletionConfig(settings = env()) {
  const data = parseWorkerEnv(accountDeletionConfig, settings)
  return {
    accountDeletionPollIntervalMs: data.ACCOUNT_DELETION_POLL_INTERVAL_MS,
  }
}

export function getConfig(
  settings = env(),
  readFileSyncFn: (path: string, encoding: BufferEncoding) => string = (path, encoding) =>
    fs.readFileSync(path, encoding),
) {
  getBillingConfig(settings)
  const host = settings.HOST ?? '127.0.0.1'
  const rawPort = settings.PORT ?? '8000'
  if (!host.trim() || /\s/.test(host)) throw new Error('HOST 格式无效')
  if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) throw new Error('PORT 格式无效')
  const devUser = getDevUserConfig(settings)
  const appleRevoke = getAppleRevokeConfig(settings, readFileSyncFn)
  const jobs = jobConfig.safeParse(settings)
  if (!jobs.success) {
    const fields = jobs.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`任务配置无效：${fields.join(', ')}`)
  }
  const devices = deviceConfig.safeParse(settings)
  if (!devices.success) {
    const fields = devices.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`设备配置无效：${fields.join(', ')}`)
  }
  const observability = observabilityConfig.safeParse(settings)
  if (!observability.success) {
    const fields = observability.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`可观测性配置无效：${fields.join(', ')}`)
  }
  const httpSecurity = httpSecurityConfig.safeParse(settings)
  if (!httpSecurity.success) {
    const fields = httpSecurity.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`HTTP 安全配置无效：${fields.join(', ')}`)
  }
  const admin = getAdminConfig(settings)
  const storage = getStorageConfig(settings)
  const publicAssetsStorage = getPublicAssetsStorageConfig(settings)
  return {
    ...devUser,
    ...admin,
    appleTeamId: appleRevoke.mode === 'apple' ? appleRevoke.teamId : undefined,
    appleClientId: appleRevoke.mode === 'apple' ? appleRevoke.clientId : APPLE_CLIENT_ID_DEFAULT,
    appleKeyId: appleRevoke.mode === 'apple' ? appleRevoke.keyId : undefined,
    applePrivateKeyPem: appleRevoke.mode === 'apple' ? appleRevoke.privateKeyPem : undefined,
    host,
    port: Number(rawPort),
    appVersion: observability.data.APP_VERSION ?? observability.data.GIT_SHA ?? 'dev',
    metricsAuthToken: observability.data.METRICS_AUTH_TOKEN,
    rateLimitEnabled: httpSecurity.data.RATE_LIMIT_ENABLED === 'true',
    trustProxy: httpSecurity.data.TRUST_PROXY === 'true',
    userMaxActiveJobs: jobs.data.USER_MAX_ACTIVE_RECIPE_JOBS ?? jobs.data.USER_MAX_ACTIVE_JOBS,
    userMaxActiveMealJobs: jobs.data.USER_MAX_ACTIVE_MEAL_JOBS,
    mealJobMaxAttempts: jobs.data.MEAL_JOB_MAX_ATTEMPTS,
    recipeJobMaxAttempts: jobs.data.RECIPE_JOB_MAX_ATTEMPTS,
    jobQueueTimeoutMs: jobs.data.JOB_QUEUE_TIMEOUT_MS,
    jobTimeoutSweepIntervalMs: jobs.data.JOB_TIMEOUT_SWEEP_INTERVAL_MS,
    jobProcessingStaleMs:
      jobs.data.JOB_PROCESSING_STALE_MS ?? jobs.data.AI_TOTAL_TIMEOUT_MS + JOB_TIMEOUT_DEFAULTS.processingStaleBufferMs,
    apnsAllowedBundleIds: parseAllowedBundleIds(devices.data.APNS_ALLOWED_BUNDLE_IDS),
    storage,
    publicAssetsStorage,
  }
}

export function getPlatingImageMaxEdge(settings = env()) {
  return z.object({ PLATING_IMAGE_MAX_EDGE: z.coerce.number().int().min(256).max(2048).default(512) }).parse(settings)
    .PLATING_IMAGE_MAX_EDGE
}

const workerConfig = z.object({
  NODE_ENV: nodeEnvironment,
  WORKER_CONCURRENCY: integer(1, 10).prefault('3'),
  AI_GENERATOR_MODE: z.enum(['llm', 'mock']).optional(),
  RECIPE_GENERATOR_MODE: z.enum(['llm', 'mock']).default('llm'),
})

const mockConfig = z.object({
  MOCK_JOB_DELAY_MS: integer(0, 60_000).prefault('4000'),
  MOCK_FAIL_ENABLED: z.enum(['true', 'false']).default('false'),
})

export const AI_MODEL_DEFAULTS = {
  provider: 'deepseek',
  deepseekBaseUrl: 'https://api.deepseek.com',
  deepseekModel: 'deepseek-flash',
  deepseekMaxOutputTokens: 32_768,
  qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  qwenModel: 'qwen3.7-plus',
  qwenMaxOutputTokens: 131_072,
  maxOutputTokensLimit: 131_072,
  triageMaxOutputTokens: 8_192,
} as const

const aiProviderSchema = z.enum(['deepseek', 'qwen']).default(AI_MODEL_DEFAULTS.provider)
const reasoningEffortSchema = z.enum(['none', 'low', 'high', 'max'])
const maxOutputTokensSchema = integer(1024, AI_MODEL_DEFAULTS.maxOutputTokensLimit)
const temperatureSchema = envNumber(z.number().min(0).max(2))
const topPSchema = envNumber(z.number().gt(0).max(1))
const modelBaseUrlSchema = z.url({ protocol: /^https?$/, hostname: /.+/ })

const providerSelectionConfig = z.object({
  AI_PROVIDER: aiProviderSchema,
})

const deepseekProviderConfig = z.object({
  DEEPSEEK_API_KEY: z.string().trim().min(1),
  DEEPSEEK_BASE_URL: modelBaseUrlSchema.default(AI_MODEL_DEFAULTS.deepseekBaseUrl),
  DEEPSEEK_MODEL: z.string().trim().min(1).default(AI_MODEL_DEFAULTS.deepseekModel),
  DEEPSEEK_TRIAGE_MODEL: z.string().trim().min(1).optional(),
})

const qwenProviderConfig = z.object({
  QWEN_API_KEY: z.string().trim().min(1),
  QWEN_BASE_URL: modelBaseUrlSchema.default(AI_MODEL_DEFAULTS.qwenBaseUrl),
  QWEN_MODEL: z.string().trim().min(1).default(AI_MODEL_DEFAULTS.qwenModel),
  QWEN_TRIAGE_MODEL: z.string().trim().min(1).optional(),
})

const commonLlmConfig = z
  .object({
    AI_TRIAGE_MODEL: z.string().trim().min(1).optional(),
    AI_TRIAGE_REASONING_EFFORT: reasoningEffortSchema.optional(),
    DEEPSEEK_TRIAGE_REASONING_EFFORT: reasoningEffortSchema.optional(),
    AI_TRIAGE_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
    DEEPSEEK_TRIAGE_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
    AI_TRIAGE_TOTAL_TIMEOUT_MS: integer(10_000, 480_000).prefault('60000'),
    AI_REASONING_EFFORT: reasoningEffortSchema.optional(),
    DEEPSEEK_REASONING_EFFORT: reasoningEffortSchema.optional(),
    AI_TEMPERATURE: temperatureSchema.optional(),
    DEEPSEEK_TEMPERATURE: temperatureSchema.optional(),
    AI_TOP_P: topPSchema.optional(),
    DEEPSEEK_TOP_P: topPSchema.optional(),
    AI_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
    DEEPSEEK_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
    AI_STREAM_IDLE_TIMEOUT_MS: integer(5000, 180_000).prefault('60000'),
    AI_TOTAL_TIMEOUT_MS: integer(10_000, 480_000).prefault('360000'),
  })
  .refine((data) => data.AI_TOTAL_TIMEOUT_MS >= data.AI_STREAM_IDLE_TIMEOUT_MS, { path: ['AI_TOTAL_TIMEOUT_MS'] })

function parseWorkerEnv<T>(schema: z.ZodType<T>, settings: ReturnType<typeof env>): T {
  const result = schema.safeParse(settings)
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`Worker 配置无效：${fields.join(', ')}`)
  }
  return result.data
}

export function getWorkerConfig(settings = env(), { enableMealJobs = false } = {}) {
  getBillingConfig(settings)
  const databaseUrl = getDatabaseUrl(settings)
  const worker = parseWorkerEnv(
    workerConfig,
    settings.AI_GENERATOR_MODE === undefined ? settings : { ...settings, RECIPE_GENERATOR_MODE: undefined },
  )
  const common = { databaseUrl, workerConcurrency: worker.WORKER_CONCURRENCY, ...getAccountDeletionConfig(settings) }
  const mode = worker.AI_GENERATOR_MODE ?? worker.RECIPE_GENERATOR_MODE

  if (mode === 'mock') {
    if (worker.NODE_ENV === 'production') throw new Error('Worker 配置无效：AI_GENERATOR_MODE / RECIPE_GENERATOR_MODE')
    const mock = parseWorkerEnv(mockConfig, settings)
    return {
      ...common,
      mode,
      ...(enableMealJobs && settings.S3_BUCKET !== undefined ? { storage: getStorageConfig(settings) } : {}),
      mockDelayMs: mock.MOCK_JOB_DELAY_MS,
      mockFailEnabled: mock.MOCK_FAIL_ENABLED === 'true',
    }
  }

  const { AI_PROVIDER: provider } = parseWorkerEnv(providerSelectionConfig, settings)
  const llm = parseWorkerEnv(commonLlmConfig, settings)
  const providerSettings =
    provider === 'qwen'
      ? (() => {
          const qwenSettings =
            settings.QWEN_API_KEY === undefined && settings.DASHSCOPE_API_KEY !== undefined
              ? { ...settings, QWEN_API_KEY: settings.DASHSCOPE_API_KEY }
              : settings
          const qwen = parseWorkerEnv(qwenProviderConfig, qwenSettings)
          return {
            provider: 'qwen' as const,
            baseUrl: qwen.QWEN_BASE_URL,
            apiKey: qwen.QWEN_API_KEY,
            model: qwen.QWEN_MODEL,
            triageModel: llm.AI_TRIAGE_MODEL ?? qwen.QWEN_TRIAGE_MODEL ?? qwen.QWEN_MODEL,
            defaultMaxOutputTokens: AI_MODEL_DEFAULTS.qwenMaxOutputTokens,
          }
        })()
      : (() => {
          const deepseek = parseWorkerEnv(deepseekProviderConfig, settings)
          return {
            provider: 'deepseek' as const,
            baseUrl: deepseek.DEEPSEEK_BASE_URL,
            apiKey: deepseek.DEEPSEEK_API_KEY,
            model: deepseek.DEEPSEEK_MODEL,
            triageModel: llm.AI_TRIAGE_MODEL ?? deepseek.DEEPSEEK_TRIAGE_MODEL ?? deepseek.DEEPSEEK_MODEL,
            defaultMaxOutputTokens: AI_MODEL_DEFAULTS.deepseekMaxOutputTokens,
          }
        })()

  return {
    ...common,
    mode,
    ...(enableMealJobs
      ? { storage: getStorageConfig(settings), mealRoutes: getMealModelOverrides(settings, provider) }
      : {}),
    route: {
      provider: providerSettings.provider,
      baseUrl: providerSettings.baseUrl,
      apiKey: providerSettings.apiKey,
      model: providerSettings.model,
      reasoningEffort: llm.AI_REASONING_EFFORT ?? llm.DEEPSEEK_REASONING_EFFORT ?? 'low',
      temperature: llm.AI_TEMPERATURE ?? llm.DEEPSEEK_TEMPERATURE ?? 0.2,
      topP: llm.AI_TOP_P ?? llm.DEEPSEEK_TOP_P ?? 1,
      maxOutputTokens:
        llm.AI_MAX_OUTPUT_TOKENS ?? llm.DEEPSEEK_MAX_OUTPUT_TOKENS ?? providerSettings.defaultMaxOutputTokens,
    },
    idleTimeoutMs: llm.AI_STREAM_IDLE_TIMEOUT_MS,
    totalTimeoutMs: llm.AI_TOTAL_TIMEOUT_MS,
    triage: {
      model: providerSettings.triageModel,
      reasoningEffort: llm.AI_TRIAGE_REASONING_EFFORT ?? llm.DEEPSEEK_TRIAGE_REASONING_EFFORT ?? 'none',
      maxOutputTokens:
        llm.AI_TRIAGE_MAX_OUTPUT_TOKENS ??
        llm.DEEPSEEK_TRIAGE_MAX_OUTPUT_TOKENS ??
        AI_MODEL_DEFAULTS.triageMaxOutputTokens,
      totalTimeoutMs: llm.AI_TRIAGE_TOTAL_TIMEOUT_MS,
    },
  }
}

const mealModelSettings = z.object({
  AI_MEAL_IMAGE_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_MEAL_IMAGE_MODEL: z.string().trim().min(1).optional(),
  QWEN_MEAL_IMAGE_MODEL: z.string().trim().min(1).optional(),
  AI_MEAL_IMAGE_REASONING_EFFORT: reasoningEffortSchema.optional(),
  DEEPSEEK_MEAL_IMAGE_REASONING_EFFORT: reasoningEffortSchema.optional(),
  AI_MEAL_IMAGE_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
  AI_PLATING_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_PLATING_MODEL: z.string().trim().min(1).optional(),
  QWEN_PLATING_MODEL: z.string().trim().min(1).optional(),
  AI_PLATING_REASONING_EFFORT: reasoningEffortSchema.optional(),
  DEEPSEEK_PLATING_REASONING_EFFORT: reasoningEffortSchema.optional(),
  AI_PLATING_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
  AI_RECIPE_NUTRITION_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_RECIPE_NUTRITION_MODEL: z.string().trim().min(1).optional(),
  QWEN_RECIPE_NUTRITION_MODEL: z.string().trim().min(1).optional(),
  AI_RECIPE_NUTRITION_REASONING_EFFORT: reasoningEffortSchema.optional(),
  DEEPSEEK_RECIPE_NUTRITION_REASONING_EFFORT: reasoningEffortSchema.optional(),
  AI_RECIPE_NUTRITION_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
  AI_MEAL_EDIT_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_MEAL_EDIT_MODEL: z.string().trim().min(1).optional(),
  QWEN_MEAL_EDIT_MODEL: z.string().trim().min(1).optional(),
  AI_MEAL_EDIT_REASONING_EFFORT: reasoningEffortSchema.optional(),
  DEEPSEEK_MEAL_EDIT_REASONING_EFFORT: reasoningEffortSchema.optional(),
  AI_MEAL_EDIT_MAX_OUTPUT_TOKENS: maxOutputTokensSchema.optional(),
})

function buildMealOverride({
  model,
  reasoningEffort,
  maxOutputTokens,
}: {
  model?: string
  reasoningEffort?: z.infer<typeof reasoningEffortSchema>
  maxOutputTokens?: number
}) {
  return {
    model,
    reasoningEffort,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  }
}

function getMealModelOverrides(settings: ReturnType<typeof env>, provider: 'deepseek' | 'qwen') {
  const data = parseWorkerEnv(mealModelSettings, settings)
  return {
    meal_image_analysis: buildMealOverride({
      model:
        data.AI_MEAL_IMAGE_MODEL ?? (provider === 'qwen' ? data.QWEN_MEAL_IMAGE_MODEL : data.DEEPSEEK_MEAL_IMAGE_MODEL),
      reasoningEffort: data.AI_MEAL_IMAGE_REASONING_EFFORT ?? data.DEEPSEEK_MEAL_IMAGE_REASONING_EFFORT,
      maxOutputTokens: data.AI_MEAL_IMAGE_MAX_OUTPUT_TOKENS,
    }),
    plating_recognition: buildMealOverride({
      model: data.AI_PLATING_MODEL ?? (provider === 'qwen' ? data.QWEN_PLATING_MODEL : data.DEEPSEEK_PLATING_MODEL),
      reasoningEffort: data.AI_PLATING_REASONING_EFFORT ?? data.DEEPSEEK_PLATING_REASONING_EFFORT,
      maxOutputTokens: data.AI_PLATING_MAX_OUTPUT_TOKENS,
    }),
    recipe_nutrition: buildMealOverride({
      model:
        data.AI_RECIPE_NUTRITION_MODEL ??
        (provider === 'qwen' ? data.QWEN_RECIPE_NUTRITION_MODEL : data.DEEPSEEK_RECIPE_NUTRITION_MODEL),
      reasoningEffort: data.AI_RECIPE_NUTRITION_REASONING_EFFORT ?? data.DEEPSEEK_RECIPE_NUTRITION_REASONING_EFFORT,
      maxOutputTokens: data.AI_RECIPE_NUTRITION_MAX_OUTPUT_TOKENS,
    }),
    meal_edit: buildMealOverride({
      model:
        data.AI_MEAL_EDIT_MODEL ?? (provider === 'qwen' ? data.QWEN_MEAL_EDIT_MODEL : data.DEEPSEEK_MEAL_EDIT_MODEL),
      reasoningEffort: data.AI_MEAL_EDIT_REASONING_EFFORT ?? data.DEEPSEEK_MEAL_EDIT_REASONING_EFFORT,
      maxOutputTokens: data.AI_MEAL_EDIT_MAX_OUTPUT_TOKENS,
    }),
  }
}

const billingLimit = (fallback: number) => integer(0, 2147483647).default(fallback)
const billingSchema = z.object({
  NODE_ENV: nodeEnvironment,
  APPLE_BILLING_MODE: z.enum(['disabled', 'apple', 'mock']).default('disabled'),
  APPLE_BILLING_ENVIRONMENT: z.enum(['sandbox', 'production']).optional(),
  APPLE_ALLOWED_AUDIENCES: z
    .string()
    .default(defaultBundleId)
    .transform(splitBundleIds)
    .pipe(z.array(z.string()).nonempty()),
  APPLE_SUBSCRIPTION_PRODUCT_IDS: z
    .string()
    .default(`${defaultBundleId}.pro.monthly,${defaultBundleId}.pro.yearly`)
    .transform(splitBundleIds)
    .pipe(z.array(z.string()).nonempty()),
  APPLE_APP_ID: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive()).optional(),
  ),
  APPLE_APP_STORE_ISSUER_ID: z.string().optional(),
  APPLE_APP_STORE_KEY_ID: z.string().optional(),
  APPLE_APP_STORE_PRIVATE_KEY: z.string().optional(),
  SUBSCRIPTION_RECONCILE_INTERVAL_MS: positiveSeconds.default(21600000),
  FREE_AI_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  FREE_MONTHLY_AI_QUOTA: billingLimit(20),
  FREE_FIRST_MONTH_BONUS_QUOTA: billingLimit(15),
  FREE_MEAL_EDIT_BONUS_PER_MEAL: billingLimit(1),
  PRO_MONTHLY_AI_QUOTA: billingLimit(300),
  PRO_TRIAL_AI_QUOTA: billingLimit(40),
  PRO_DAILY_MEAL_EDIT_SOFT_LIMIT: billingLimit(30),
  FREE_MAX_ACTIVE_RECIPE_JOBS: billingLimit(1),
  PRO_MAX_ACTIVE_RECIPE_JOBS: billingLimit(5),
  FREE_MAX_RECIPE_SELECTION: billingLimit(1),
  PRO_MAX_RECIPE_SELECTION: billingLimit(5),
  FREE_MAX_MEAL_PHOTO_BURST: billingLimit(2),
  PRO_MAX_MEAL_PHOTO_BURST: billingLimit(6),
})

export function getBillingConfig(settings = env()) {
  const result = billingSchema.safeParse(settings)
  if (!result.success) throw new Error(`订阅配置无效：${String(result.error.issues[0]?.path[0])}`)
  const c = result.data
  if (c.NODE_ENV === 'production' && c.APPLE_BILLING_MODE === 'mock') throw new Error('生产环境禁止模拟订阅')
  const environment = c.APPLE_BILLING_ENVIRONMENT ?? (c.NODE_ENV === 'production' ? 'production' : 'sandbox')
  if (c.APPLE_BILLING_MODE === 'apple' && environment === 'production' && !c.APPLE_APP_ID)
    throw new Error('生产验签缺少 APPLE_APP_ID')
  return { ...c, APPLE_BILLING_ENVIRONMENT: environment }
}
