/**
 * [INPUT]: 使用会话鉴权、任务请求契约和任务服务。
 * [OUTPUT]: 注册分诊确认、入谱、识图、摆盘、营养和对话修改接口。
 * [POS]: 解析 HTTP 参数和状态码。对话修改响应附带编辑 ID。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { getLogContext } from '../lib/logger.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import {
  confirmTriageSchema,
  createMealEditJobSchema,
  createMealImageAnalysisJobSchema,
  createPlatingRecognitionJobSchema,
  createRecipeGenerateJobSchema,
  createRecipeNutritionJobSchema,
  createRecipeTriageJobSchema,
  jobIdParamSchema,
  listJobsQuerySchema,
} from '../schemas/jobs.js'
import type { AuthService } from '../services/auth-service.js'
import type { createJobService } from '../services/job-service.js'

function validate<T>(schema: ZodType<T>, input: unknown) {
  const result = schema.safeParse(input)
  if (!result.success) throw new AppError('VALIDATION_ERROR', result.error.issues[0]?.message)
  return result.data
}

function getRequestId(c: { get(key: string): unknown }) {
  const value = c.get('requestId')
  return typeof value === 'string' ? value : (getLogContext()?.requestId ?? null)
}

export function createJobRoutes(auth: AuthService, jobs: ReturnType<typeof createJobService>) {
  const routes = new Hono<AuthEnv>()
  const requireAuth = createAuthMiddleware(auth)

  routes.post('/jobs/recipe-generate', requireAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(createRecipeGenerateJobSchema, body)
    const { job, created } = await jobs.submit(c.var.auth.userId, input, getRequestId(c))
    return c.json({ job }, created ? 202 : 200)
  })
  routes.post('/jobs/recipe-triage', requireAuth, async (c) => {
    const input = validate(createRecipeTriageJobSchema, await c.req.json().catch(() => undefined))
    const { job, created } = await jobs.submitTriage(c.var.auth.userId, input, getRequestId(c))
    return c.json({ job }, created ? 202 : 200)
  })
  routes.post('/jobs/recipe-triage/:id/confirm', requireAuth, async (c) => {
    const { id } = validate(jobIdParamSchema, c.req.param())
    const input = validate(confirmTriageSchema, await c.req.json().catch(() => undefined))
    const { created, ...result } = await jobs.confirmTriage(c.var.auth.userId, id, input, getRequestId(c))
    return c.json(result, created ? 202 : 200)
  })
  routes.post('/jobs/meal-image-analysis', requireAuth, async (c) => {
    const { clientRequestId, retryOfJobId, ...payload } = validate(
      createMealImageAnalysisJobSchema,
      await c.req.json().catch(() => undefined),
    )
    const { job, created } = await jobs.submitMealJob(c.var.auth.userId, {
      jobType: 'meal_image_analysis',
      clientRequestId,
      retryOfJobId,
      traceId: getRequestId(c),
      payload,
    })
    return c.json({ job }, created ? 202 : 200)
  })
  routes.post('/jobs/plating-recognition', requireAuth, async (c) => {
    const { clientRequestId, retryOfJobId, ...payload } = validate(
      createPlatingRecognitionJobSchema,
      await c.req.json().catch(() => undefined),
    )
    const { job, created } = await jobs.submitMealJob(c.var.auth.userId, {
      jobType: 'plating_recognition',
      clientRequestId,
      retryOfJobId,
      traceId: getRequestId(c),
      payload,
    })
    return c.json({ job }, created ? 202 : 200)
  })
  routes.post('/jobs/recipe-nutrition', requireAuth, async (c) => {
    const { clientRequestId, retryOfJobId, ...payload } = validate(
      createRecipeNutritionJobSchema,
      await c.req.json().catch(() => undefined),
    )
    const { job, created } = await jobs.submitMealJob(c.var.auth.userId, {
      jobType: 'recipe_nutrition',
      clientRequestId,
      retryOfJobId,
      traceId: getRequestId(c),
      payload,
    })
    return c.json({ job }, created ? 202 : 200)
  })
  routes.post('/jobs/meal-edit', requireAuth, async (c) => {
    const { clientRequestId, retryOfJobId, ...payload } = validate(
      createMealEditJobSchema,
      await c.req.json().catch(() => undefined),
    )
    const { job, created, editId } = await jobs.submitMealJob(c.var.auth.userId, {
      jobType: 'meal_edit',
      clientRequestId,
      retryOfJobId,
      traceId: getRequestId(c),
      payload,
    })
    return c.json({ job, editId }, created ? 202 : 200)
  })
  routes.get('/jobs/:id', requireAuth, async (c) => {
    const { id } = validate(jobIdParamSchema, c.req.param())
    return c.json(await jobs.detail(c.var.auth.userId, id))
  })
  routes.get('/jobs', requireAuth, async (c) => {
    const options = validate(listJobsQuerySchema, c.req.query())
    return c.json(await jobs.list(c.var.auth.userId, options))
  })
  return routes
}
