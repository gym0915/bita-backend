/**
 * [INPUT]: 使用 Zod 和任务类型定义。
 * [OUTPUT]: 提供模型统计类型顺序、查询校验与 Token 明细和人民币金额契约。
 * [POS]: 运营统计路由、服务和仓储共享的统计契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import type { AI_JOB_TYPES } from './jobs.js'

export const modelTypes = [
  'recipe_generate',
  'recipe_nutrition',
  'meal_image_analysis',
  'meal_edit',
  'recipe_triage',
  'plating_recognition',
] as const satisfies readonly (typeof AI_JOB_TYPES)[number][]
export type ModelType = (typeof modelTypes)[number]
export const modelQuery = z.object({
  range: z.enum(['today', 'yesterday', '7d', '30d']).default('7d'),
  status: z.enum(['all', 'succeeded', 'failed']).default('all'),
  jobTypes: z
    .string()
    .trim()
    .default('')
    .transform((value) => (value ? value.split(',').map((item) => item.trim()) : [...modelTypes]))
    .pipe(z.array(z.enum(modelTypes))),
})
export type ModelQuery = z.infer<typeof modelQuery>

export type ModelTokenDetails = {
  estimatedCostCny: number | null
  cacheSavedCny: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
  cacheHitRate: number | null
}
