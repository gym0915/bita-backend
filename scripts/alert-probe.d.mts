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

export function evaluateSloAlerts(input: {
  readyOk: boolean
  readyConsecutiveFailures: number
  metrics: Map<string, ParsedPrometheusSample[]> | null
}): {
  firing: Map<string, Omit<AlertNotification, 'status'>>
  evaluableKeys: Set<string>
}

export function reconcileAlertState(input: {
  previousState: AlertProbeState
  readyOk: boolean
  metrics: Map<string, ParsedPrometheusSample[]> | null
  nowMs?: number
  cooldownMs?: number
}): {
  nextState: AlertProbeState
  notifications: AlertNotification[]
}

export function runProbe(options?: {
  baseUrl?: string
  metricsToken?: string
  webhookUrl?: string
  stateFile?: string
  envName?: string
  cooldownMs?: number
  nowMs?: number
}): Promise<{
  readyOk: boolean
  notifications: AlertNotification[]
  nextState: AlertProbeState
}>
