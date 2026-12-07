/**
 * [INPUT]: 使用 Zod 和 recipe.ts 的 V26 内容契约。
 * [OUTPUT]: 提供任务类型、状态、请求校验和响应校验。
 * [POS]: 定义提交、查询和返回任务的共享数据契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { RECIPE_SCHEMA_VERSION, recipeContentSchema } from './recipe.js'

export const JOB_TYPES = ['recipe_generate'] as const
export const JOB_STATUSES = ['queued', 'processing', 'succeeded', 'failed'] as const
export const MAX_RECIPE_SOURCE_TEXT_LENGTH = 20_000

export type JobStatus = typeof JOB_STATUSES[number]

const jobStatusSchema = z.enum(JOB_STATUSES)
const dateTime = z.iso.datetime({ offset: true })

export const createRecipeGenerateJobSchema = z.object({
  sourceText: z.string().trim().min(1).max(MAX_RECIPE_SOURCE_TEXT_LENGTH),
  clientRequestId: z.uuid(),
  retryOfJobId: z.uuid().optional(),
})

export const jobIdParamSchema = z.object({ id: z.uuid() })

export const listJobsQuerySchema = z.object({
  status: z.string()
    .transform((value) => [...new Set(value.split(',').map((status) => status.trim()))])
    .pipe(z.array(jobStatusSchema))
    .optional(),
  limit: z.union([z.string().regex(/^\d+$/).transform(Number), z.number()])
    .pipe(z.number().int().min(1).max(50))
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
