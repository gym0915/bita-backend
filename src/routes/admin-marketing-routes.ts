/**
 * [INPUT]: 使用管理员鉴权中间件、营销管理 Zod 校验契约与营销管理服务。
 * [OUTPUT]: 注册营销活动 CRUD、活动持券明细、权益使用明细分页与月度重置规则查询/排期/撤销、收件人核对及手动发券共 10 个运营后台接口。
 * [POS]: 挂载于 /api/admin/v1 入口，全部接口要求有效管理员会话 Cookie。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import type { ZodType } from 'zod'
import { AppError } from '../lib/errors.js'
import { type AdminAuthEnv, createAdminAuthMiddleware } from '../middleware/admin-auth-middleware.js'
import {
  adminCampaignListQuerySchema,
  adminCampaignVouchersQuerySchema,
  adminCreateCampaignSchema,
  adminEntitlementVouchersQuerySchema,
  adminGrantSchema,
  adminMonthlyRulesQuerySchema,
  adminScheduleMonthlyRuleSchema,
  adminUpdateCampaignSchema,
  campaignIdParamSchema,
  monthlyRuleTierParamSchema,
} from '../schemas/admin-marketing.js'
import type { AdminAuthService } from '../services/admin-auth-service.js'
import type { AdminMarketingService } from '../services/admin-marketing-service.js'

function validate<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new AppError('VALIDATION_ERROR', result.error.issues[0]?.message)
  return result.data
}

export function createAdminMarketingRoutes(adminAuth: AdminAuthService, marketing: AdminMarketingService) {
  const routes = new Hono<AdminAuthEnv>()
  const requireAdminAuth = createAdminAuthMiddleware(adminAuth)

  routes.get('/marketing/campaigns', requireAdminAuth, async (c) => {
    const query = validate(adminCampaignListQuerySchema, {
      status: c.req.query('status'),
      q: c.req.query('q'),
    })
    return c.json(await marketing.listCampaigns(query))
  })

  routes.post('/marketing/campaigns', requireAdminAuth, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(adminCreateCampaignSchema, body)
    return c.json(await marketing.createCampaign(c.var.admin.id, input), 201)
  })

  routes.get('/marketing/recipient/:shortId', requireAdminAuth, async (c) => {
    return c.json(await marketing.grantRecipient(validate(adminGrantSchema.shape.shortId, c.req.param('shortId'))))
  })
  routes.post('/marketing/campaigns/:id/grants', requireAdminAuth, async (c) => {
    const id = validate(campaignIdParamSchema, c.req.param('id'))
    const input = validate(adminGrantSchema, await c.req.json().catch(() => undefined))
    return c.json(await marketing.grantCampaign(c.var.admin.id, id, input))
  })

  routes.patch('/marketing/campaigns/:id', requireAdminAuth, async (c) => {
    const id = validate(campaignIdParamSchema, c.req.param('id'))
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(adminUpdateCampaignSchema, body)
    return c.json(await marketing.updateCampaign(id, input))
  })

  routes.get('/marketing/campaigns/:id/vouchers', requireAdminAuth, async (c) => {
    const id = validate(campaignIdParamSchema, c.req.param('id'))
    const query = validate(adminCampaignVouchersQuerySchema, {
      page: c.req.query('page'),
      pageSize: c.req.query('pageSize'),
      status: c.req.query('status'),
      q: c.req.query('q'),
    })
    return c.json(await marketing.getCampaignVouchers(id, query))
  })

  routes.get('/marketing/entitlements/vouchers', requireAdminAuth, async (c) => {
    const query = validate(adminEntitlementVouchersQuerySchema, {
      sourceKind: c.req.query('sourceKind'),
      periodKey: c.req.query('periodKey'),
      page: c.req.query('page'),
      pageSize: c.req.query('pageSize'),
      status: c.req.query('status'),
      q: c.req.query('q'),
    })
    return c.json(await marketing.getEntitlementVouchers(query))
  })

  routes.get('/marketing/monthly-rules', requireAdminAuth, async (c) => {
    const query = validate(adminMonthlyRulesQuerySchema, {
      periodKey: c.req.query('periodKey'),
    })
    return c.json(await marketing.getMonthlyRules(query))
  })

  routes.put('/marketing/monthly-rules/:tier/schedule', requireAdminAuth, async (c) => {
    const tier = validate(monthlyRuleTierParamSchema, c.req.param('tier'))
    const body: unknown = await c.req.json().catch(() => undefined)
    const input = validate(adminScheduleMonthlyRuleSchema, body)
    return c.json(await marketing.scheduleMonthlyRule(c.var.admin.id, tier, input))
  })

  routes.delete('/marketing/monthly-rules/:tier/schedule', requireAdminAuth, async (c) => {
    const tier = validate(monthlyRuleTierParamSchema, c.req.param('tier'))
    return c.json(await marketing.cancelScheduledMonthlyRule(tier))
  })

  return routes
}
