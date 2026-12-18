/**
 * [INPUT]: 使用会话鉴权中间件、设备 Zod 契约与设备业务服务。
 * [OUTPUT]: 注册 POST /devices 与 DELETE /devices/:id 路由。
 * [POS]: API v1 推送设备 HTTP 边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Hono } from 'hono'
import { AppError } from '../lib/errors.js'
import { type AuthEnv, createAuthMiddleware } from '../middleware/auth-middleware.js'
import { deviceIdParamSchema, registerDeviceSchema } from '../schemas/devices.js'
import type { AuthService } from '../services/auth-service.js'
import type { DeviceService } from '../services/device-service.js'

export function createDeviceRoutes(auth: AuthService, devices: DeviceService) {
  const routes = new Hono<AuthEnv>()

  routes.post('/devices', createAuthMiddleware(auth), async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = registerDeviceSchema.safeParse(body)
    if (!parsed.success) throw new AppError('VALIDATION_ERROR', parsed.error.issues[0]?.message)
    return c.json(await devices.registerDevice(c.var.auth, parsed.data))
  })

  routes.delete('/devices/:id', createAuthMiddleware(auth), async (c) => {
    const parsed = deviceIdParamSchema.safeParse({ id: c.req.param('id') })
    if (!parsed.success) throw new AppError('VALIDATION_ERROR', parsed.error.issues[0]?.message)
    await devices.unbindDevice(c.var.auth.userId, parsed.data.id)
    return c.body(null, 204)
  })

  return routes
}
