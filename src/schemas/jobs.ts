/**
 * [INPUT]: 使用 Zod 和 recipe.ts 的食谱 v1 内容契约。
 * [OUTPUT]: 提供 AI 任务类型、状态、食谱生成请求及任务响应契约。
 * [POS]: 数据库与任务响应共用类型枚举。食谱生成入口复用任务请求契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { RECIPE_SCHEMA_VERSION, recipeContentSchema } from './recipe.js'

export const AI_JOB_TYPES = ['recipe_generate', 'meal_image_analysis', 'plating_recognition', 'recipe_nutrition', 'meal_edit'] as const
export const JOB_TYPES = AI_JOB_TYPES
export const JOB_STATUSES = ['queued', 'processing', 'succeeded', 'failed'] as const
export const MAX_RECIPE_SOURCE_TEXT_LENGTH = 20_000

export type JobStatus = typeof JOB_STATUSES[number]

const jobStatusSchema = z.enum(JOB_STATUSES)
const dateTime = z.iso.datetime({ offset: true })
const emptySourceText = '食谱原文不能为空'
const invalidStatus = 'status 仅支持 queued、processing、succeeded、failed'
const invalidLimit = 'limit 必须是 1 到 50 之间的整数'

export const createRecipeGenerateJobSchema = z.object({
  sourceText: z.string(emptySourceText).trim().min(1, emptySourceText)
    .max(MAX_RECIPE_SOURCE_TEXT_LENGTH, `食谱原文不能超过 ${MAX_RECIPE_SOURCE_TEXT_LENGTH} 字符`),
  clientRequestId: z.uuid('clientRequestId 必须是有效的 UUID'),
  retryOfJobId: z.uuid('retryOfJobId 必须是有效的 UUID').optional(),
}, '请求体必须是 JSON 对象')

export const jobIdParamSchema = z.object({ id: z.uuid('任务 ID 必须是有效的 UUID') })

export const listJobsQuerySchema = z.object({
  status: z.string(invalidStatus)
    .transform((value) => [...new Set(value.split(',').map((status) => status.trim()))])
    .pipe(z.array(z.enum(JOB_STATUSES, invalidStatus)))
    .optional(),
  limit: z.union([z.string().regex(/^\d+$/).transform(Number), z.number()], invalidLimit)
    .pipe(z.number(invalidLimit).int(invalidLimit).min(1, invalidLimit).max(50, invalidLimit))
    .default(20),
})

export const recipeRecordSchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1),
  schemaVersion: z.literal(RECIPE_SCHEMA_VERSION),
  content: recipeContentSchema,
  revision: z.number().int().positive(),
  createdAt: dateTime,
  updatedAt: dateTime,
})

export const jobSummarySchema = z.object({
  id: z.uuid(),
  type: z.enum(JOB_TYPES),
  status: jobStatusSchema,
  clientRequestId: z.uuid(),
  retryOfJobId: z.uuid().nullable(),
  resultRecipeId: z.uuid().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  startedAt: dateTime.nullable(),
  completedAt: dateTime.nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
})

export const jobDetailResponseSchema = z.object({
  job: jobSummarySchema,
  recipe: recipeRecordSchema.optional(),
})

export const listJobsResponseSchema = z.object({ jobs: z.array(jobSummarySchema) })
