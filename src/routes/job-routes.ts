/**
 * [INPUT]: 使用会话鉴权、任务请求契约和任务服务。
 * [OUTPUT]: 注册入谱、识图、摆盘、营养和对话修改的提交与查询接口。
 * [POS]: 解析 HTTP 参数和状态码。对话修改响应附带编辑 ID。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import {
  createMealEditJobSchema,
  createMealImageAnalysisJobSchema,
  createPlatingRecognitionJobSchema,
  createRecipeGenerateJobSchema,
  createRecipeNutritionJobSchema,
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

export function createJobRoutes(auth: AuthService, jobs: ReturnType<typeof createJobService>) {
  const routes = new Hono<AuthEnv>()
  const requireAuth = createAuthMiddleware(auth)

  routes.post('/jobs/recipe-generate', requireAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(createRecipeGenerateJobSchema, body)
    const { job, created } = await jobs.submit(c.var.auth.userId, input)
    return c.json({ job }, created ? 202 : 200)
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
