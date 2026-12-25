/**
 * [INPUT]: 使用 Zod、食谱 v1、食记冻结输入、摆盘和对话编辑契约。
 * [OUTPUT]: 提供 AI 任务类型、整理进度、分诊确认、提交载荷与响应契约。入谱重试允许省略原文。
 * [POS]: 数据库和 API 共用任务枚举。Worker 复用提交载荷契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'
import { mealInitialInputSchema, mealPlatingStateSchema } from './meal.js'
import { mealEditFollowUpContextSchema, mealEditResponsePayloadSchema } from './meal-nutrition.js'
import { RECIPE_SCHEMA_VERSION, recipeContentSchema } from './recipe.js'

export const AI_JOB_TYPES = [
  'recipe_generate',
  'recipe_triage',
  'meal_image_analysis',
  'plating_recognition',
  'recipe_nutrition',
  'meal_edit',
] as const
export const JOB_TYPES = AI_JOB_TYPES
export const RECIPE_PROGRESS_STAGES = [
  'queued',
  'thinking',
  'awaiting_output',
  'generating',
  'extracting_ingredients',
  'structuring_prep',
  'structuring_steps',
  'polishing',
  'saving',
] as const
export type RecipeProgressStage = (typeof RECIPE_PROGRESS_STAGES)[number]

export const JOB_STATUSES = ['queued', 'processing', 'succeeded', 'failed'] as const
export const MAX_RECIPE_SOURCE_TEXT_LENGTH = 20_000

export type AiJobType = (typeof AI_JOB_TYPES)[number]
export type MealAiJobType = Exclude<AiJobType, 'recipe_generate' | 'recipe_triage'>

export type JobStatus = (typeof JOB_STATUSES)[number]

const jobStatusSchema = z.enum(JOB_STATUSES)
const dateTime = z.iso.datetime({ offset: true })
const emptySourceText = '食谱原文不能为空'
const invalidStatus = 'status 仅支持 queued、processing、succeeded、failed'
const invalidLimit = 'limit 必须是 1 到 50 之间的整数'

const jobUuid = z.uuid().transform((value) => value.toLowerCase())

export const createRecipeTriageJobSchema = z.object(
  {
    sourceText: z
      .string(emptySourceText)
      .trim()
      .min(1, emptySourceText)
      .max(MAX_RECIPE_SOURCE_TEXT_LENGTH, `食谱原文不能超过 ${MAX_RECIPE_SOURCE_TEXT_LENGTH} 字符`),
    plateSeedId: jobUuid.nullable().optional(),
    clientRequestId: z.uuid('clientRequestId 必须是有效的 UUID'),
    retryOfJobId: z.uuid('retryOfJobId 必须是有效的 UUID').optional(),
  },
  '请求体必须是 JSON 对象',
)

export const createRecipeGenerateJobSchema = createRecipeTriageJobSchema
  .extend({ sourceText: createRecipeTriageJobSchema.shape.sourceText.optional() })
  .refine((input) => input.sourceText !== undefined || input.retryOfJobId !== undefined, {
    message: emptySourceText,
    path: ['sourceText'],
  })

export const triageCandidateSchema = z.object({
  candidateId: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  relationType: z.enum(['single', 'variant', 'side_dish', 'collection_item']),
  complexity: z.enum(['simple', 'complex']).optional(),
  cleanedText: z.string().min(1),
})
export const triageResultSchema = z.object({
  isRecipe: z.boolean(),
  outcome: z.enum(['rejected', 'auto_dispatched', 'needs_selection']),
  rejectReason: z.string().nullable(),
  truncated: z.boolean(),
  autoDispatchedJobId: z.uuid().nullable(),
  confirmedAt: z.string().nullable(),
  confirmedClientRequestId: z.uuid().nullable(),
  candidates: z.array(triageCandidateSchema),
})
export const confirmTriageSchema = z.object({
  clientRequestId: jobUuid,
  selections: z
    .array(z.object({ candidateId: z.string().min(1), plateSeedId: jobUuid.optional() }))
    .min(1)
    .refine((items) => new Set(items.map((item) => item.candidateId)).size === items.length, '候选不能重复'),
})

const submissionIds = { clientRequestId: jobUuid, retryOfJobId: jobUuid.optional() }
const targetEntityType = z.enum(['meal', 'recipe'])
const languageTag = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .refine((value) => {
    try {
      return Intl.getCanonicalLocales(value).length === 1
    } catch {
      return false
    }
  }, 'language 必须是有效的语言标签')

export const mealImageAnalysisInputSchema = z.object({
  mealId: jobUuid,
  imageAssetId: jobUuid,
  replaceSnapshotId: jobUuid.optional(),
})
export const platingRecognitionInputSchema = z.object({
  targetType: targetEntityType,
  targetId: jobUuid,
  imageAssetId: jobUuid,
  foregroundRole: z.enum(['foreground', 'plating_foreground']).nullable().default(null),
  language: languageTag.default('zh-CN'),
})
export const recipeNutritionInputSchema = z.object({ mealId: jobUuid, mealSnapshot: mealInitialInputSchema })

export const mealEditInputSchema = z.object({
  mealId: jobUuid,
  baseSnapshotId: jobUuid,
  message: z.string().trim().min(1).max(1000),
  followUp: mealEditFollowUpContextSchema.nullable().default(null),
})

export const createMealEditJobSchema = mealEditInputSchema.extend(submissionIds)
export const createMealImageAnalysisJobSchema = mealImageAnalysisInputSchema.extend(submissionIds)
export const createPlatingRecognitionJobSchema = platingRecognitionInputSchema.extend(submissionIds)
export const createRecipeNutritionJobSchema = recipeNutritionInputSchema.extend(submissionIds)

export type MealJobInput =
  | { jobType: 'meal_image_analysis'; payload: z.infer<typeof mealImageAnalysisInputSchema> }
  | { jobType: 'plating_recognition'; payload: z.infer<typeof platingRecognitionInputSchema> }
  | { jobType: 'recipe_nutrition'; payload: z.infer<typeof recipeNutritionInputSchema> }
  | { jobType: 'meal_edit'; payload: z.infer<typeof mealEditInputSchema> }

export const mealImageAnalysisResultSchema = z.object({
  mealId: z.uuid(),
  snapshotId: z.uuid().nullable(),
  edible: z.boolean(),
  title: z.string().nullable(),
})
export const recipeNutritionResultSchema = z.object({
  mealId: z.uuid(),
  snapshotId: z.uuid(),
  title: z.string(),
})
export const platingRecognitionResultSchema = z.object({
  targetType: targetEntityType,
  targetId: z.uuid(),
  imageAssetId: z.uuid(),
  recognition: mealPlatingStateSchema.shape.recognition.unwrap(),
})
export const mealEditResultSchema = z.object({
  mealId: z.uuid(),
  editId: z.uuid(),
  editStatus: z.enum(['succeeded', 'unchanged']),
  instructionText: z.string().trim().min(1),
  baseSnapshotId: z.uuid(),
  resultSnapshotId: z.uuid().nullable(),
  response: mealEditResponsePayloadSchema,
})
const jobResult = z.union([
  triageResultSchema.extend({
    candidates: z.array(triageCandidateSchema.omit({ cleanedText: true, complexity: true })),
    remainingSlots: z.number().int().nonnegative(),
  }),
  mealImageAnalysisResultSchema,
  recipeNutritionResultSchema,
  platingRecognitionResultSchema,
  mealEditResultSchema,
])

export const jobIdParamSchema = z.object({ id: z.uuid('任务 ID 必须是有效的 UUID') })

export const listJobsQuerySchema = z.object({
  status: z
    .string(invalidStatus)
    .transform((value) => [...new Set(value.split(',').map((status) => status.trim()))])
    .pipe(z.array(z.enum(JOB_STATUSES, invalidStatus)))
    .optional(),
  type: z
    .string()
    .transform((value) => [...new Set(value.split(',').map((type) => type.trim()))])
    .pipe(z.array(z.enum(AI_JOB_TYPES)))
    .optional(),
  targetEntityType: targetEntityType.optional(),
  targetEntityId: jobUuid.optional(),
  limit: z
    .union([z.string().regex(/^\d+$/).transform(Number), z.number()], invalidLimit)
    .pipe(z.number(invalidLimit).int(invalidLimit).min(1, invalidLimit).max(50, invalidLimit))
    .default(20),
})

export const recipeRecordSchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1),
  plateSeedId: jobUuid.nullable().optional(),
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
  displayTitle: z.string().nullable(),
  progressStage: z.enum(RECIPE_PROGRESS_STAGES).nullable(),
  targetEntityType: targetEntityType.nullable().optional(),
  targetEntityId: z.uuid().nullable().optional(),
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
  result: jobResult.optional(),
})

export const listJobsResponseSchema = z.object({
  jobs: z.array(jobSummarySchema.extend({ result: jobResult.optional() })),
})
