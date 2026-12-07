/**
 * [INPUT]: 使用会话鉴权、任务请求契约和任务业务。
 * [OUTPUT]: 注册任务提交、详情和列表接口。
 * [POS]: 将 HTTP 参数和响应状态码与任务业务隔开。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { createAuthMiddleware, type AuthEnv } from '../middleware/auth-middleware.js'
import { createRecipeGenerateJobSchema, jobIdParamSchema, listJobsQuerySchema } from '../schemas/jobs.js'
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
