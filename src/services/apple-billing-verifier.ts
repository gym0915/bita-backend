/**
 * [INPUT]: 使用 @apple/app-store-server-library、Apple 官方根证书与订阅配置。
 * [OUTPUT]: 导出 verifyTransaction、verifyRenewal、verifyNotification 与环境归一化工具。
 * [POS]: 计费域 Apple JWS 信任边界，支持 apple 证书链验签、mock 契约解析与 disabled 熔断。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  Environment,
  type JWSRenewalInfoDecodedPayload,
  type JWSTransactionDecodedPayload,
  OfferType,
  type ResponseBodyV2DecodedPayload,
  SignedDataVerifier,
  VerificationException,
  VerificationStatus,
} from '@apple/app-store-server-library'
import { getBillingConfig } from '../config.js'
import { AppError } from '../lib/errors.js'
import { APPLE_ROOT_CERTIFICATES } from './apple-root-certs.js'

export type NormalizedBillingEnvironment = 'sandbox' | 'production'

const verifierCache = new Map<string, SignedDataVerifier>()

function toAppleEnvironment(env: NormalizedBillingEnvironment): Environment {
  return env === 'production' ? Environment.PRODUCTION : Environment.SANDBOX
}

export function normalizeAppleEnvironment(value: string | undefined): NormalizedBillingEnvironment | null {
  if (!value) return null
  const lower = value.toLowerCase()
  if (lower === 'sandbox') return 'sandbox'
  if (lower === 'production') return 'production'
  return null
}

function getSignedDataVerifier(
  environment: NormalizedBillingEnvironment,
  bundleId: string,
  appAppleId?: number,
): SignedDataVerifier {
  const key = `${environment}:${bundleId}:${appAppleId ?? ''}`
  const existing = verifierCache.get(key)
  if (existing) return existing
  const appleEnv = toAppleEnvironment(environment)
  const verifier = new SignedDataVerifier(
    APPLE_ROOT_CERTIFICATES,
    false,
    appleEnv,
    bundleId,
    appleEnv === Environment.PRODUCTION ? appAppleId : undefined,
  )
  verifierCache.set(key, verifier)
  return verifier
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseMockJson(
  jws: string,
  prefix: string,
  errorCode: 'INVALID_TRANSACTION_PAYLOAD' | 'INVALID_NOTIFICATION_PAYLOAD',
): Record<string, unknown> {
  if (!jws.startsWith(prefix)) throw new AppError(errorCode)
  const rawJson = jws.slice(prefix.length)
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!isPlainRecord(parsed)) throw new AppError(errorCode)
    return parsed
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError(errorCode)
  }
}

function parseMockTransaction(jws: string, config: ReturnType<typeof getBillingConfig>): JWSTransactionDecodedPayload {
  const now = Date.now()
  if (jws.startsWith('mock-tx:{')) {
    const raw = parseMockJson(jws, 'mock-tx:', 'INVALID_TRANSACTION_PAYLOAD')
    return {
      bundleId: config.APPLE_ALLOWED_AUDIENCES[0],
      environment: toAppleEnvironment(config.APPLE_BILLING_ENVIRONMENT),
      purchaseDate: now,
      signedDate: now,
      ...(raw as JWSTransactionDecodedPayload),
    }
  }

  if (!jws.startsWith('mock-tx:')) throw new AppError('INVALID_TRANSACTION_PAYLOAD')
  const parts = jws.split(':')
  // 格式: mock-tx:<originalTransactionId>:<transactionId>:<productId>:<expiresAtMs>[:<appAccountToken>][:<trial|paid>][:<signedAtMs>]
  if (parts.length < 5 || parts.length > 8) throw new AppError('INVALID_TRANSACTION_PAYLOAD')

  const [, originalTransactionId, transactionId, productId, expiresAtRaw] = parts
  if (!originalTransactionId || !transactionId || !productId || !/^\d+$/.test(expiresAtRaw)) {
    throw new AppError('INVALID_TRANSACTION_PAYLOAD')
  }
  const expiresDate = Number(expiresAtRaw)
  if (!Number.isSafeInteger(expiresDate) || expiresDate <= 0) {
    throw new AppError('INVALID_TRANSACTION_PAYLOAD')
  }

  let appAccountToken: string | undefined
  let trialFlag: string | undefined
  let signedDate = now

  if (parts.length === 6) {
    if (parts[5] === 'trial' || parts[5] === 'paid') {
      trialFlag = parts[5]
    } else if (parts[5]) {
      appAccountToken = parts[5]
    }
  } else if (parts.length >= 7) {
    appAccountToken = parts[5] || undefined
    trialFlag = parts[6] || undefined
    if (parts.length === 8) {
      if (!/^\d+$/.test(parts[7])) throw new AppError('INVALID_TRANSACTION_PAYLOAD')
      const parsedSigned = Number(parts[7])
      if (!Number.isSafeInteger(parsedSigned) || parsedSigned <= 0) {
        throw new AppError('INVALID_TRANSACTION_PAYLOAD')
      }
      signedDate = parsedSigned
    }
  }

  if (trialFlag !== undefined && trialFlag !== 'trial' && trialFlag !== 'paid') {
    throw new AppError('INVALID_TRANSACTION_PAYLOAD')
  }

  return {
    bundleId: config.APPLE_ALLOWED_AUDIENCES[0],
    environment: toAppleEnvironment(config.APPLE_BILLING_ENVIRONMENT),
    originalTransactionId,
    transactionId,
    productId,
    purchaseDate: signedDate,
    expiresDate,
    signedDate,
    ...(appAccountToken ? { appAccountToken } : {}),
    ...(trialFlag === 'trial' ? { offerType: OfferType.INTRODUCTORY_OFFER, offerDiscountType: 'FREE_TRIAL' } : {}),
  }
}

function validateTransactionClaims(
  payload: JWSTransactionDecodedPayload,
  config: ReturnType<typeof getBillingConfig>,
): JWSTransactionDecodedPayload {
  if (
    typeof payload.originalTransactionId !== 'string' ||
    !payload.originalTransactionId.trim() ||
    typeof payload.transactionId !== 'string' ||
    !payload.transactionId.trim() ||
    typeof payload.productId !== 'string' ||
    !payload.productId.trim() ||
    typeof payload.bundleId !== 'string' ||
    !config.APPLE_ALLOWED_AUDIENCES.includes(payload.bundleId) ||
    !config.APPLE_SUBSCRIPTION_PRODUCT_IDS.includes(payload.productId) ||
    typeof payload.purchaseDate !== 'number' ||
    !Number.isFinite(payload.purchaseDate) ||
    typeof payload.signedDate !== 'number' ||
    !Number.isFinite(payload.signedDate)
  ) {
    throw new AppError('INVALID_TRANSACTION_PAYLOAD')
  }

  const normalizedEnv = normalizeAppleEnvironment(payload.environment)
  if (normalizedEnv !== config.APPLE_BILLING_ENVIRONMENT) {
    throw new AppError('INVALID_TRANSACTION_PAYLOAD')
  }

  return payload
}

function validateRenewalClaims(
  payload: JWSRenewalInfoDecodedPayload,
  config: ReturnType<typeof getBillingConfig>,
): JWSRenewalInfoDecodedPayload {
  if (payload.environment !== undefined) {
    const normalizedEnv = normalizeAppleEnvironment(payload.environment)
    if (normalizedEnv !== config.APPLE_BILLING_ENVIRONMENT) {
      throw new AppError('INVALID_TRANSACTION_PAYLOAD')
    }
  }
  return payload
}

function validateNotificationClaims(
  payload: ResponseBodyV2DecodedPayload,
  config: ReturnType<typeof getBillingConfig>,
): ResponseBodyV2DecodedPayload {
  if (
    typeof payload.notificationType !== 'string' ||
    !payload.notificationType.trim() ||
    typeof payload.notificationUUID !== 'string' ||
    !payload.notificationUUID.trim() ||
    typeof payload.signedDate !== 'number' ||
    !Number.isFinite(payload.signedDate)
  ) {
    throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
  }

  if (payload.data) {
    if (payload.data.bundleId !== undefined && !config.APPLE_ALLOWED_AUDIENCES.includes(payload.data.bundleId)) {
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }
    if (payload.data.environment !== undefined) {
      const normalizedEnv = normalizeAppleEnvironment(payload.data.environment)
      if (normalizedEnv !== config.APPLE_BILLING_ENVIRONMENT) {
        throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
      }
    }
    if (
      config.APPLE_BILLING_ENVIRONMENT === 'production' &&
      config.APPLE_APP_ID !== undefined &&
      payload.data.appAppleId !== undefined &&
      payload.data.appAppleId !== config.APPLE_APP_ID
    ) {
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }
  }

  return payload
}

export async function verifyTransaction(jws: string): Promise<JWSTransactionDecodedPayload> {
  const config = getBillingConfig()
  if (config.APPLE_BILLING_MODE === 'disabled') throw new AppError('BILLING_UNAVAILABLE')
  if (typeof jws !== 'string' || !jws.trim()) throw new AppError('INVALID_TRANSACTION_PAYLOAD')

  if (config.APPLE_BILLING_MODE === 'mock') {
    return validateTransactionClaims(parseMockTransaction(jws, config), config)
  }

  for (const bundleId of config.APPLE_ALLOWED_AUDIENCES) {
    const verifier = getSignedDataVerifier(config.APPLE_BILLING_ENVIRONMENT, bundleId, config.APPLE_APP_ID)
    try {
      const decoded = await verifier.verifyAndDecodeTransaction(jws)
      return validateTransactionClaims(decoded, config)
    } catch (error) {
      if (error instanceof AppError) throw error
      if (error instanceof VerificationException && error.status === VerificationStatus.INVALID_APP_IDENTIFIER) {
        continue
      }
      throw new AppError('INVALID_TRANSACTION_PAYLOAD')
    }
  }

  throw new AppError('INVALID_TRANSACTION_PAYLOAD')
}

export async function verifyRenewal(jws: string): Promise<JWSRenewalInfoDecodedPayload> {
  const config = getBillingConfig()
  if (config.APPLE_BILLING_MODE === 'disabled') throw new AppError('BILLING_UNAVAILABLE')
  if (typeof jws !== 'string' || !jws.trim()) throw new AppError('INVALID_TRANSACTION_PAYLOAD')

  if (config.APPLE_BILLING_MODE === 'mock') {
    const raw = parseMockJson(jws, 'mock-renewal:', 'INVALID_TRANSACTION_PAYLOAD')
    const decoded: JWSRenewalInfoDecodedPayload = {
      environment: toAppleEnvironment(config.APPLE_BILLING_ENVIRONMENT),
      signedDate: Date.now(),
      ...(raw as JWSRenewalInfoDecodedPayload),
    }
    return validateRenewalClaims(decoded, config)
  }

  const verifier = getSignedDataVerifier(
    config.APPLE_BILLING_ENVIRONMENT,
    config.APPLE_ALLOWED_AUDIENCES[0],
    config.APPLE_APP_ID,
  )
  try {
    const decoded = await verifier.verifyAndDecodeRenewalInfo(jws)
    return validateRenewalClaims(decoded, config)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('INVALID_TRANSACTION_PAYLOAD')
  }
}

export async function verifyNotification(jws: string): Promise<ResponseBodyV2DecodedPayload> {
  const config = getBillingConfig()
  if (config.APPLE_BILLING_MODE === 'disabled') throw new AppError('BILLING_UNAVAILABLE')
  if (typeof jws !== 'string' || !jws.trim()) throw new AppError('INVALID_NOTIFICATION_PAYLOAD')

  if (config.APPLE_BILLING_MODE === 'mock') {
    const raw = parseMockJson(jws, 'mock-notification:', 'INVALID_NOTIFICATION_PAYLOAD')
    const decoded = raw as ResponseBodyV2DecodedPayload
    const withDefaults: ResponseBodyV2DecodedPayload = {
      signedDate: Date.now(),
      ...decoded,
      ...(decoded.data
        ? {
            data: {
              bundleId: config.APPLE_ALLOWED_AUDIENCES[0],
              environment: toAppleEnvironment(config.APPLE_BILLING_ENVIRONMENT),
              ...decoded.data,
            },
          }
        : {}),
    }
    return validateNotificationClaims(withDefaults, config)
  }

  for (const bundleId of config.APPLE_ALLOWED_AUDIENCES) {
    const verifier = getSignedDataVerifier(config.APPLE_BILLING_ENVIRONMENT, bundleId, config.APPLE_APP_ID)
    try {
      const decoded = await verifier.verifyAndDecodeNotification(jws)
      return validateNotificationClaims(decoded, config)
    } catch (error) {
      if (error instanceof AppError) throw error
      if (error instanceof VerificationException && error.status === VerificationStatus.INVALID_APP_IDENTIFIER) {
        continue
      }
      throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
    }
  }

  throw new AppError('INVALID_NOTIFICATION_PAYLOAD')
}
