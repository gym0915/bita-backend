/**
 * [INPUT]: 依赖 config.ts 导出的 env() 与 Zod 校验器。
 * [OUTPUT]: 提供全局每日 AI 安全预算上限、按任务类型计费权重与 Asia/Shanghai 自然月/日周期计算工具。
 * [POS]: 额度服务与任务预占链路共用的配置与时间窗口模块，不修改主配置文件即可扩展额度护栏参数。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { env } from '../config.js'

// =============================================================================
// 额度护栏与任务权重配置
// =============================================================================

const optionalNonNegativeInt = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(2147483647)).optional(),
)

const weightInt = (fallback: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(100)).default(fallback),
  )

const usageEnvSchema = z.object({
  GLOBAL_DAILY_AI_JOB_LIMIT: optionalNonNegativeInt,
  AI_QUOTA_WEIGHT_RECIPE_GENERATE: weightInt(1),
  AI_QUOTA_WEIGHT_MEAL_IMAGE_ANALYSIS: weightInt(1),
  AI_QUOTA_WEIGHT_RECIPE_NUTRITION: weightInt(1),
  AI_QUOTA_WEIGHT_MEAL_EDIT: weightInt(1),
})

export type UsageConfig = ReturnType<typeof getUsageConfig>

export function getUsageConfig(settings = env()) {
  const parsed = usageEnvSchema.safeParse(settings)
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.'))
    throw new Error(`额度配置无效：${fields.join(', ')}`)
  }
  const data = parsed.data
  return {
    globalDailyAiJobLimit: data.GLOBAL_DAILY_AI_JOB_LIMIT ?? null,
    weights: {
      recipe_generate: data.AI_QUOTA_WEIGHT_RECIPE_GENERATE,
      meal_image_analysis: data.AI_QUOTA_WEIGHT_MEAL_IMAGE_ANALYSIS,
      recipe_nutrition: data.AI_QUOTA_WEIGHT_RECIPE_NUTRITION,
      meal_edit: data.AI_QUOTA_WEIGHT_MEAL_EDIT,
      plating_recognition: 0,
      recipe_triage: 0,
    },
  } as const
}

// =============================================================================
// Asia/Shanghai 自然月与自然日时间窗口（无夏令时，固定 UTC+8）
// =============================================================================

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export function formatShanghaiPeriodKey(date: Date): string {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

export function formatShanghaiDateKey(date: Date): string {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function shiftShanghaiDateKey(dateKey: string, deltaDays: number): string {
  const base = new Date(`${dateKey}T00:00:00Z`)
  const shifted = new Date(base.getTime() + deltaDays * DAY_MS)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function getShanghaiWindow(now = new Date()) {
  const shifted = new Date(now.getTime() + SHANGHAI_OFFSET_MS)
  const year = shifted.getUTCFullYear()
  const monthIndex = shifted.getUTCMonth()
  const month = String(monthIndex + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')

  const periodKey = `${year}-${month}`
  const dayKey = `${year}-${month}-${day}`

  const nextYear = monthIndex === 11 ? year + 1 : year
  const nextMonth = String(monthIndex === 11 ? 1 : monthIndex + 2).padStart(2, '0')
  const resetsAt = `${nextYear}-${nextMonth}-01T00:00:00+08:00`

  const dayStart = new Date(`${dayKey}T00:00:00+08:00`)
  const dayEnd = new Date(dayStart.getTime() + DAY_MS)

  return { periodKey, dayKey, resetsAt, dayStart, dayEnd }
}
