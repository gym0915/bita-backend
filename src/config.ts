/**
 * [INPUT]: 使用 dotenv 加载本地环境变量，使用 Zod 校验进程配置。
 * [OUTPUT]: 提供 Apple 与开发认证、任务分桶与超时阈值、Worker 模型和对象存储配置。
 * [POS]: API 加载认证、任务限额、超时扫盘和存储配置。视觉 Worker 按生成模式加载对象存储。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import fs from 'node:fs'
import { config as loadEnv } from 'dotenv'
import { z } from 'zod'

const localEnv: Record<string, string> = {}
loadEnv({ path: ['.env.local', '.env'], processEnv: localEnv, quiet: true })
const env = () => ({ ...localEnv, ...process.env })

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

const authConfig = z.object({
  NODE_ENV: nodeEnvironment,
  DEV_AUTH_ENABLED: z.enum(['true', 'false']).default('false'),
  APPLE_AUTH_MODE: z.enum(['disabled', 'mock', 'apple']).default('disabled'),
  APPLE_ALLOWED_AUDIENCES: z.string().default(defaultBundleId).transform(splitBundleIds),
  APPLE_JWKS_URL: z.url({ protocol: /^https?$/ }).default(APPLE_JWKS_URL_DEFAULT),
  JWT_SECRET: z.string().min(32),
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

export function getDevUserConfig(settings = env()) {
  const databaseUrl = getDatabaseUrl(settings)
  const auth = authConfig.safeParse(settings)
  if (!auth.success) {
    const fields = auth.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`认证配置无效：${fields.join(', ')}`)
  }
  const appleAllowedAudiences = auth.data.APPLE_ALLOWED_AUDIENCES
  if (auth.data.APPLE_AUTH_MODE === 'apple' && !appleAllowedAudiences.length)
    throw new Error('认证配置无效：APPLE_ALLOWED_AUDIENCES')
  return {
    appleAuthMode: auth.data.APPLE_AUTH_MODE,
    appleAllowedAudiences,
    appleJwksUrl: auth.data.APPLE_JWKS_URL,
    databaseUrl,
    devAuthEnabled: auth.data.NODE_ENV === 'development' && auth.data.DEV_AUTH_ENABLED === 'true',
    jwtSecret: auth.data.JWT_SECRET,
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
  if (base.PUSH_MODE === 'mock') return { mode: 'mock', pollIntervalMs: base.PUSH_POLL_INTERVAL_MS }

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

export function getConfig(settings = env()) {
  const host = settings.HOST ?? '127.0.0.1'
  const rawPort = settings.PORT ?? '8000'
  if (!host.trim() || /\s/.test(host)) throw new Error('HOST 格式无效')
  if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) throw new Error('PORT 格式无效')
  const devUser = getDevUserConfig(settings)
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
  return {
    ...devUser,
    host,
    port: Number(rawPort),
    appVersion: observability.data.APP_VERSION ?? observability.data.GIT_SHA ?? 'dev',
    metricsAuthToken: observability.data.METRICS_AUTH_TOKEN,
    userMaxActiveJobs: jobs.data.USER_MAX_ACTIVE_RECIPE_JOBS ?? jobs.data.USER_MAX_ACTIVE_JOBS,
    userMaxActiveMealJobs: jobs.data.USER_MAX_ACTIVE_MEAL_JOBS,
    mealJobMaxAttempts: jobs.data.MEAL_JOB_MAX_ATTEMPTS,
    recipeJobMaxAttempts: jobs.data.RECIPE_JOB_MAX_ATTEMPTS,
    jobQueueTimeoutMs: jobs.data.JOB_QUEUE_TIMEOUT_MS,
    jobTimeoutSweepIntervalMs: jobs.data.JOB_TIMEOUT_SWEEP_INTERVAL_MS,
    jobProcessingStaleMs:
      jobs.data.JOB_PROCESSING_STALE_MS ?? jobs.data.AI_TOTAL_TIMEOUT_MS + JOB_TIMEOUT_DEFAULTS.processingStaleBufferMs,
    apnsAllowedBundleIds: parseAllowedBundleIds(devices.data.APNS_ALLOWED_BUNDLE_IDS),
    storage: getStorageConfig(settings),
  }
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

const llmConfig = z
  .object({
    DEEPSEEK_API_KEY: z.string().trim().min(1),
    DEEPSEEK_BASE_URL: z.url({ protocol: /^https?$/, hostname: /.+/ }).default('https://api.deepseek.com'),
    DEEPSEEK_MODEL: z.string().trim().min(1).default('deepseek-flash'),
    DEEPSEEK_TRIAGE_MODEL: z.string().trim().min(1).optional(),
    DEEPSEEK_TRIAGE_REASONING_EFFORT: z.enum(['none', 'low', 'high', 'max']).default('none'),
    DEEPSEEK_TRIAGE_MAX_OUTPUT_TOKENS: integer(1024, 65536).prefault('8192'),
    AI_TRIAGE_TOTAL_TIMEOUT_MS: integer(10_000, 480_000).prefault('60000'),
    DEEPSEEK_REASONING_EFFORT: z.enum(['none', 'low', 'high', 'max']).default('low'),
    DEEPSEEK_TEMPERATURE: envNumber(z.number().min(0).max(2)).prefault('0.2'),
    DEEPSEEK_TOP_P: envNumber(z.number().gt(0).max(1)).prefault('1'),
    DEEPSEEK_MAX_OUTPUT_TOKENS: integer(1024, 65536).prefault('32768'),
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
  const databaseUrl = getDatabaseUrl(settings)
  const worker = parseWorkerEnv(
    workerConfig,
    settings.AI_GENERATOR_MODE === undefined ? settings : { ...settings, RECIPE_GENERATOR_MODE: undefined },
  )
  const common = { databaseUrl, workerConcurrency: worker.WORKER_CONCURRENCY }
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

  const llm = parseWorkerEnv(llmConfig, settings)
  return {
    ...common,
    mode,
    ...(enableMealJobs ? { storage: getStorageConfig(settings), mealRoutes: getMealModelOverrides(settings) } : {}),
    route: {
      provider: 'deepseek',
      baseUrl: llm.DEEPSEEK_BASE_URL,
      apiKey: llm.DEEPSEEK_API_KEY,
      model: llm.DEEPSEEK_MODEL,
      reasoningEffort: llm.DEEPSEEK_REASONING_EFFORT,
      temperature: llm.DEEPSEEK_TEMPERATURE,
      topP: llm.DEEPSEEK_TOP_P,
      maxOutputTokens: llm.DEEPSEEK_MAX_OUTPUT_TOKENS,
    },
    idleTimeoutMs: llm.AI_STREAM_IDLE_TIMEOUT_MS,
    totalTimeoutMs: llm.AI_TOTAL_TIMEOUT_MS,
    triage: {
      model: llm.DEEPSEEK_TRIAGE_MODEL ?? llm.DEEPSEEK_MODEL,
      reasoningEffort: llm.DEEPSEEK_TRIAGE_REASONING_EFFORT,
      maxOutputTokens: llm.DEEPSEEK_TRIAGE_MAX_OUTPUT_TOKENS,
      totalTimeoutMs: llm.AI_TRIAGE_TOTAL_TIMEOUT_MS,
    },
  }
}

const mealModelSettings = z.object({
  DEEPSEEK_MEAL_IMAGE_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_MEAL_IMAGE_REASONING_EFFORT: llmConfig.shape.DEEPSEEK_REASONING_EFFORT.unwrap().optional(),
  DEEPSEEK_PLATING_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_PLATING_REASONING_EFFORT: llmConfig.shape.DEEPSEEK_REASONING_EFFORT.unwrap().optional(),
  DEEPSEEK_RECIPE_NUTRITION_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_RECIPE_NUTRITION_REASONING_EFFORT: llmConfig.shape.DEEPSEEK_REASONING_EFFORT.unwrap().optional(),
  DEEPSEEK_MEAL_EDIT_MODEL: z.string().trim().min(1).optional(),
  DEEPSEEK_MEAL_EDIT_REASONING_EFFORT: llmConfig.shape.DEEPSEEK_REASONING_EFFORT.unwrap().optional(),
})

function getMealModelOverrides(settings: ReturnType<typeof env>) {
  const data = parseWorkerEnv(mealModelSettings, settings)
  return {
    meal_image_analysis: {
      model: data.DEEPSEEK_MEAL_IMAGE_MODEL,
      reasoningEffort: data.DEEPSEEK_MEAL_IMAGE_REASONING_EFFORT,
    },
    plating_recognition: {
      model: data.DEEPSEEK_PLATING_MODEL,
      reasoningEffort: data.DEEPSEEK_PLATING_REASONING_EFFORT,
    },
    recipe_nutrition: {
      model: data.DEEPSEEK_RECIPE_NUTRITION_MODEL,
      reasoningEffort: data.DEEPSEEK_RECIPE_NUTRITION_REASONING_EFFORT,
    },
    meal_edit: { model: data.DEEPSEEK_MEAL_EDIT_MODEL, reasoningEffort: data.DEEPSEEK_MEAL_EDIT_REASONING_EFFORT },
  }
}
