export type ParsedPrometheusSample = {
  labels: Record<string, string>
  value: number
}

export type AlertNotification = {
  status: 'firing' | 'resolved'
  key: string
  severity: 'P1' | 'P2'
  title: string
  summary: string
}

export type AlertProbeState = {
  readyConsecutiveFailures: number
  activeAlerts: Record<
    string,
    {
      lastNotifiedAt: number
      severity: 'P1' | 'P2'
      title: string
    }
  >
}

export function parsePrometheusMetrics(text: string): Map<string, ParsedPrometheusSample[]>

export type ProviderBalanceSnapshot = {
  provider: string
  currency: string
  balance: number
  isAvailable: boolean
}

export type AlertThresholds = {
  balanceWarnCny?: number
  balanceCriticalCny?: number
  dailyTokenWarn?: number
  monthlyTokenWarn?: number
}

export function evaluateSloAlerts(input: {
  readyOk: boolean
  readyConsecutiveFailures: number
  metrics: Map<string, ParsedPrometheusSample[]> | null
  providerBalance?: ProviderBalanceSnapshot | null
  thresholds?: AlertThresholds
}): {
  firing: Map<string, Omit<AlertNotification, 'status'>>
  evaluableKeys: Set<string>
}

export function reconcileAlertState(input: {
  previousState: AlertProbeState
  readyOk: boolean
  metrics: Map<string, ParsedPrometheusSample[]> | null
  providerBalance?: ProviderBalanceSnapshot | null
  thresholds?: AlertThresholds
  nowMs?: number
  cooldownMs?: number
}): {
  nextState: AlertProbeState
  notifications: AlertNotification[]
}

export function queryProviderBalance(input: {
  provider: string
  baseUrl: string
  apiKey?: string
}): Promise<ProviderBalanceSnapshot | null>

export function runProbe(options?: {
  baseUrl?: string
  metricsToken?: string
  webhookUrl?: string
  stateFile?: string
  envName?: string
  cooldownMs?: number
  balanceProvider?: string
  deepseekApiKey?: string
  deepseekBaseUrl?: string
  balanceWarnCny?: number
  balanceCriticalCny?: number
  dailyTokenWarn?: number
  monthlyTokenWarn?: number
  nowMs?: number
}): Promise<{
  readyOk: boolean
  notifications: AlertNotification[]
  nextState: AlertProbeState
  providerBalance: ProviderBalanceSnapshot | null
}>
