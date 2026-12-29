/**
 * [INPUT]: 使用 node:async_hooks 维护请求上下文，按字段黑名单与正则模式执行强制脱敏。
 * [OUTPUT]: 提供 createLogger、apiLogger、workerLogger、脱敏辅助函数与上下文透传工具。
 * [POS]: 全服务统一单行 JSON 日志入口。阻止交易、通知、Apple 凭证与注销查询凭证、密码、令牌、模型密钥、私钥、连接串与签名链接写入日志。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export type LogLevel = 'info' | 'warn' | 'error'

export type LogContext = {
  requestId?: string
}

export type LogEntry = {
  event: string
  requestId?: string
  [key: string]: unknown
}

const REDACTED_VALUE = '[REDACTED]'
const REDACTED_SECRET = '[REDACTED_SECRET]'

const EXACT_SENSITIVE_KEYS = new Set([
  'signedpayload',
  'signedtransactioninfo',
  'signedrenewalinfo',
  'appaccounttoken',
  'password',
  'passwordhash',
  'passwd',
  'authorization',
  'cookie',
  'setcookie',
  'token',
  'accesstoken',
  'refreshtoken',
  'statustoken',
  'statustokenhash',
  'xdeletionstatustoken',
  'appleprivatekeybase64',
  'appleprivatekeypem',
  'takeovertoken',
  'pushtoken',
  'devicetoken',
  'idtoken',
  'identitytoken',
  'rawnonce',
  'authorizationcode',
  'applerefreshtoken',
  'authtoken',
  'bearertoken',
  'secret',
  'jwtsecret',
  'secretkey',
  'clientsecret',
  's3secretkey',
  'apikey',
  'deepseekapikey',
  'accesskey',
  's3accesskey',
  'privatekey',
  'privatekeypem',
  'apnsprivatekeybase64',
  'signedurl',
  'uploadurl',
  'downloadurl',
  'presignedurl',
  'sourcetext',
  'instructiontext',
  'imagebase64',
  'base64',
  'databaseurl',
  'connectionstring',
])

const SENSITIVE_KEY_SUFFIXES = [
  'password',
  'secret',
  'apikey',
  'privatekey',
  'signedurl',
  'uploadurl',
  'downloadurl',
  'presignedurl',
]

const SENSITIVE_VALUE_PATTERNS: RegExp[] = [
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
  /Bearer\s+[^\s"']+/gi,
  /https?:\/\/[^\s"'`]*[?&](?:X-Amz-Signature|Signature|OSSAccessKeyId|X-Amz-Credential|X-Amz-Security-Token)=[^\s"'`]+/gi,
  /(?:X-Amz-Signature|OSSAccessKeyId)=[^\s&"']+/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bsk-[a-zA-Z0-9_-]{12,}\b/g,
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s"']+/gi,
  /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi,
]

const logContextStorage = new AsyncLocalStorage<LogContext>()

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  const parent = logContextStorage.getStore()
  const merged: LogContext = { ...parent, ...context }
  return logContextStorage.run(merged, fn)
}

export function getLogContext(): LogContext | undefined {
  return logContextStorage.getStore()
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, '')
  if (EXACT_SENSITIVE_KEYS.has(normalized)) return true
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

export function redactLogString(value: string): string {
  let result = value
  for (const pattern of SENSITIVE_VALUE_PATTERNS) {
    pattern.lastIndex = 0
    result = result.replace(pattern, REDACTED_SECRET)
  }
  return result
}

export function redactLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactLogString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()

  if (value instanceof Error) {
    const code = 'code' in value && typeof value.code === 'string' ? value.code : undefined
    return {
      name: value.name,
      message: redactLogString(value.message),
      ...(code ? { code } : {}),
    }
  }

  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) return '[Circular]'
  if (depth >= 8) return '[MaxDepth]'

  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, depth + 1, seen))
  }

  const output: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue
    output[key] = isSensitiveKey(key) ? REDACTED_VALUE : redactLogValue(raw, depth + 1, seen)
  }
  return output
}

function writeLog(level: LogLevel, service: string, entry: LogEntry) {
  const { event, requestId, ...rest } = entry
  const resolvedRequestId = requestId ?? logContextStorage.getStore()?.requestId
  const sanitizedRest = redactLogValue(rest)
  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    service,
    event,
    ...(resolvedRequestId ? { requestId: redactLogString(resolvedRequestId) } : {}),
    ...(typeof sanitizedRest === 'object' && sanitizedRest !== null && !Array.isArray(sanitizedRest)
      ? sanitizedRest
      : {}),
  }
  const line = JSON.stringify(record)
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

export type Logger = {
  info(entry: LogEntry): void
  warn(entry: LogEntry): void
  error(entry: LogEntry): void
}

export function createLogger(service: string): Logger {
  return {
    info(entry) {
      writeLog('info', service, entry)
    },
    warn(entry) {
      writeLog('warn', service, entry)
    },
    error(entry) {
      writeLog('error', service, entry)
    },
  }
}

export const apiLogger = createLogger('api')
export const workerLogger = createLogger('worker')
