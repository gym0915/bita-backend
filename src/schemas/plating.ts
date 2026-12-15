/**
 * [INPUT]: 使用 Zod 验证坐标、摆盘状态和图片绑定。
 * [OUTPUT]: 提供共享摆盘契约、归一化矩形和前景绑定校验。
 * [POS]: 食谱与食记共用摆盘结构。仅绑定 edible 时允许前景 ID 和角色均为空。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { z } from 'zod'

export const point2DSchema = z.object({ x: z.number(), y: z.number() })
const normalizedCoordinate = z.number().min(0).max(1)
export const normalizedPointSchema = z.object({ x: normalizedCoordinate, y: normalizedCoordinate })
export const platePlacementSchema = z.object({
  foodScale: z.number().min(0.5).max(2),
  offsetX: z.number(),
  offsetY: z.number(),
  plateAngle: z.number(),
})
export const foregroundCoordinatesSchema = z.object({
  imageWidth: z.number().int().positive(),
  imageHeight: z.number().int().positive(),
  subjectPoints: z.array(point2DSchema),
})
export const platingRecognitionSchema = z.object({
  name: z.string().nullable(),
  edible: z.boolean(),
  language: z.string().nullable(),
  isPlatable: z.boolean(),
  subjectPoints: z.array(normalizedPointSchema),
  negativePoints: z.array(normalizedPointSchema),
  foregroundCoordinates: foregroundCoordinatesSchema.nullable(),
})

export const platingStateSchema = z.object({
  disabled: z.boolean(),
  vesselId: z.string().nullable(),
  placement: platePlacementSchema.nullable(),
  foregroundRole: z.enum(['foreground', 'plating_foreground']).nullable(),
  foregroundAssetId: z.uuid().nullable(),
  recognition: platingRecognitionSchema.nullable(),
})

export const normalizedRectSchema = z.object({
  x: normalizedCoordinate,
  y: normalizedCoordinate,
  width: normalizedCoordinate,
  height: normalizedCoordinate,
})

export type Point2D = z.infer<typeof point2DSchema>
export type PlatePlacement = z.infer<typeof platePlacementSchema>
export type ForegroundCoordinates = z.infer<typeof foregroundCoordinatesSchema>
export type PlatingRecognition = z.infer<typeof platingRecognitionSchema>
export type PlatingState = z.infer<typeof platingStateSchema>
export type NormalizedRect = z.infer<typeof normalizedRectSchema>

export function validatePlatingImageBindings(
  images: readonly { role: string; assetId: string }[],
  plating: PlatingState | null | undefined,
  ctx: z.RefinementCtx,
  imageLabel = '图片',
) {
  const byRole = new Map(images.map(({ role, assetId }) => [role, assetId.toLowerCase()]))
  if (byRole.size !== images.length) {
    ctx.addIssue({ code: 'custom', path: ['images'], message: '图片角色重复' })
  }
  if (!plating) return
  const id = plating.foregroundAssetId?.toLowerCase()
  const role = plating.foregroundRole
  if (id && ![...byRole.values()].includes(id)) {
    ctx.addIssue({ code: 'custom', path: ['plating', 'foregroundAssetId'], message: `前景资产必须绑定到${imageLabel}` })
  }
  if (role && (!byRole.has(role) || (id && byRole.get(role) !== id))) {
    ctx.addIssue({ code: 'custom', path: ['plating', 'foregroundRole'], message: '前景角色与图片绑定不一致' })
  }
}
