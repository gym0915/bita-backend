/**
 * [INPUT]: 使用同步请求契约和 Mock 食谱 v1 样本。
 * [OUTPUT]: 验证食谱媒体、墓碑脱敏、食记时区、贴纸层级和只读营养边界。
 * [POS]: 在 HTTP 接入前验证同步输入规则。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
import { DEFAULT_MEAL_TIMEZONE, formatLocalDateInTimezone, MEAL_IMAGE_ROLES } from './meal.js'
import {
  RECIPE_IMAGE_ROLES,
  syncMutationSchema,
  syncPullQuerySchema,
  syncPullResponseSchema,
  syncPushRequestSchema,
  syncPushResponseSchema,
  syncRecipeServerRecordSchema,
} from './sync.js'

const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
const { content: payload } = await generate({ jobId: randomUUID(), userId: randomUUID(), sourceText: '番茄鸡蛋羹' })
const identity = { clientMutationId: randomUUID(), entityType: 'recipe', entityId: randomUUID(), baseRevision: 0 }
const upsertBase = { ...identity, operation: 'upsert', payload }
const emptyRecipeMedia = { images: [], plating: null, pendingStickerBounds: null }
const upsert = { ...upsertBase, ...emptyRecipeMedia }
const remove = { ...identity, operation: 'delete' }

test('推送接受 1 到 50 条变更，拒绝空批次和超限批次', () => {
  const batch = (length: number) => ({ mutations: Array.from({ length }, () => remove) })
  for (const length of [1, 50]) assert.equal(syncPushRequestSchema.parse(batch(length)).mutations.length, length)
  for (const length of [0, 51]) assert.equal(syncPushRequestSchema.safeParse(batch(length)).success, false)
})

test('推送校验目标、操作、版本和食谱步骤引用', () => {
  const [ingredient, ...otherIngredients] = payload.ingredients
  const [use, ...otherUses] = ingredient.uses
  const invalidRecipe = {
    ...payload,
    ingredients: [{ ...ingredient, uses: [{ ...use, at: '不存在的步骤' }, ...otherUses] }, ...otherIngredients],
  }
  for (const [overrides, path] of [
    [{ clientMutationId: 'invalid' }, ['clientMutationId']],
    [{ entityType: 'note' }, ['entityType']],
    [{ entityId: 'invalid' }, ['entityId']],
    [{ baseRevision: -1 }, ['baseRevision']],
    [{ baseRevision: 1.5 }, ['baseRevision']],
    [{ baseRevision: Number.MAX_SAFE_INTEGER + 1 }, ['baseRevision']],
    [{ operation: 'insert' }, ['operation']],
    [{ payload: undefined }, ['payload']],
    [{ payload: invalidRecipe }, ['payload', 'ingredients', 0, 'uses', 0, 'at']],
    [{ plateSeedId: 'invalid' }, ['plateSeedId']],
  ] as const) {
    const parsed = syncPushRequestSchema.safeParse({ mutations: [{ ...upsert, ...overrides }] })
    assert.equal(parsed.success, false)
    assert.deepEqual(parsed.error.issues[0].path, ['mutations', 0, ...path])
  }
})

test('删除支持省略或传入空载荷，更新支持省略、设置或清空空盘样式', () => {
  for (const mutation of [
    remove,
    { ...remove, payload: null },
    upsert,
    { ...upsert, plateSeedId: randomUUID() },
    { ...upsert, plateSeedId: null },
  ]) {
    assert.deepEqual(syncPushRequestSchema.parse({ mutations: [mutation] }), { mutations: [mutation] })
  }
  assert.equal(syncPushRequestSchema.safeParse({ mutations: [{ ...remove, payload }] }).success, false)
})

test('拉取为游标和分页提供默认值，并接受安全整数边界', () => {
  assert.deepEqual(syncPullQuerySchema.parse({}), { cursor: 0, limit: 100 })
  assert.deepEqual(syncPullQuerySchema.parse({ cursor: 0, limit: '1' }), { cursor: 0, limit: 1 })
  assert.deepEqual(syncPullQuerySchema.parse({ cursor: String(Number.MAX_SAFE_INTEGER), limit: 200 }), {
    cursor: Number.MAX_SAFE_INTEGER,
    limit: 200,
  })
})

test('拉取拒绝负数、小数、非数字和越界参数', () => {
  for (const cursor of ['-1', -1, '1.5', 1.5, 'invalid', '', '1e2', String(Number.MAX_SAFE_INTEGER + 1)]) {
    assert.equal(syncPullQuerySchema.safeParse({ cursor }).success, false)
  }
  for (const limit of ['0', '201', '-1', '1.5', 'invalid', '']) {
    assert.equal(syncPullQuerySchema.safeParse({ limit }).success, false)
  }
})

test('食记校验完整摆盘、图片角色、前景资产和空图删除', () => {
  const images = MEAL_IMAGE_ROLES.map((role) => ({ role, assetId: randomUUID() }))
  const foreground = images.find((image) => image.role === 'plating_foreground')!
  const plating = {
    disabled: false,
    vesselId: 'ceramic',
    placement: { foodScale: 1, offsetX: 0, offsetY: 0, plateAngle: 12 },
    foregroundRole: foreground.role,
    foregroundAssetId: foreground.assetId.toUpperCase(),
    recognition: {
      name: '番茄鸡蛋羹',
      edible: true,
      language: 'zh',
      isPlatable: true,
      subjectPoints: [{ x: 0.5, y: 0.5 }],
      negativePoints: [],
      foregroundCoordinates: { imageWidth: 100, imageHeight: 60, subjectPoints: [{ x: 50, y: 30 }] },
    },
  }
  const data = {
    sourceKind: 'image',
    mealDate: new Date().toISOString(),
    images,
    plating,
    pendingStickerBounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
  }
  const meal = { ...upsertBase, entityType: 'meal', payload: data }
  function valid(value: unknown) {
    return syncPushRequestSchema.safeParse({ mutations: [value] }).success
  }
  for (const payload of [
    data,
    { ...data, images: [], plating: null },
    { ...data, plating: { ...plating, foregroundAssetId: null } },
    { ...data, plating: { ...plating, foregroundRole: null } },
  ])
    assert.ok(valid({ ...meal, payload }))
  assert.ok(valid({ ...remove, entityType: 'meal', payload: null }))
  for (const payload of [
    { ...data, images: undefined },
    { ...data, images: [foreground, foreground] },
    { ...data, images: [...images, foreground] },
    { ...data, images: [], plating },
    { ...data, plating: { ...plating, foregroundAssetId: images[0].assetId } },
    { ...data, images: [], plating: { ...plating, foregroundAssetId: null } },
    { ...data, images: [{ role: 'platingForeground', assetId: foreground.assetId }] },
  ])
    assert.equal(valid({ ...meal, payload }), false)
  assert.equal(valid({ ...meal, plateSeedId: null }), false)
})

test('混合拉取与冲突按实体校验正文和空盘样式', () => {
  const version = { revision: 1, syncSeq: 1, updatedAt: new Date().toISOString(), deletedAt: null }
  const recipe = { ...version, ...emptyRecipeMedia, plateSeedId: null, data: payload }
  const meal = {
    ...version,
    data: {
      mealDate: version.updatedAt,
      mealLocalDate: '2026-12-11',
      mealTimezone: DEFAULT_MEAL_TIMEZONE,
      photoTakenAt: null,
      sourceKind: 'recipe',
      title: null,
      recognitionInputRole: null,
      images: [],
      plating: null,
      pendingStickerBounds: null,
      wallPlacement: null,
      edible: null,
      imageRecognitionStatus: null,
      currentSnapshotId: null,
      nutritionAnalyses: [],
      edits: [],
    },
  }
  const changes = [
    { entityType: 'recipe', entityId: randomUUID(), ...recipe },
    { entityType: 'meal', entityId: randomUUID(), ...meal },
  ]
  assert.ok(syncPullResponseSchema.safeParse({ changes, hasMore: false, nextCursor: 1 }).success)
  const results = changes.map(({ entityType, entityId, ...serverRecord }) => ({
    entityType,
    entityId,
    clientMutationId: randomUUID(),
    status: 'conflict',
    serverRecord,
  }))
  assert.ok(syncPushResponseSchema.safeParse({ results }).success)
  assert.equal(syncPushResponseSchema.safeParse({ results: [{ ...results[1], serverRecord: recipe }] }).success, false)
  const tombstone = { ...changes[1], deletedAt: version.updatedAt }
  assert.equal(syncPullResponseSchema.safeParse({ changes: [tombstone], hasMore: false, nextCursor: 1 }).success, false)
  assert.ok(
    syncPullResponseSchema.safeParse({ changes: [{ ...tombstone, data: null }], hasMore: false, nextCursor: 1 })
      .success,
  )
})

test('食记推送支持跨时区日期与旧客户端，拒绝无效日期、时区和拍摄时间', () => {
  const data = { sourceKind: 'image', mealDate: '2026-02-28T16:30:00Z', images: [] }
  const mutation = { ...upsertBase, entityType: 'meal', payload: data }
  const valid = (fields: object) =>
    syncPushRequestSchema.safeParse({ mutations: [{ ...mutation, payload: { ...data, ...fields } }] }).success

  assert.ok(valid({}))
  assert.ok(valid({ mealLocalDate: '2024-02-29', mealTimezone: 'America/Los_Angeles', photoTakenAt: null }))
  assert.ok(valid({ mealLocalDate: '0004-02-29' }))
  assert.ok(
    valid({ mealLocalDate: '0099-02-28', mealTimezone: 'Asia/Shanghai', photoTakenAt: '2024-02-29T00:15:00+08:00' }),
  )
  for (const fields of [
    { mealLocalDate: '2026-02-30' },
    { mealLocalDate: '2026-13-01' },
    { mealLocalDate: '1900-02-29' },
    { mealLocalDate: '0001-02-29' },
    { mealLocalDate: '0000-01-01' },
    { mealTimezone: 'Mars/Olympus' },
    { mealTimezone: '' },
    { mealTimezone: '+08:00' },
    { photoTakenAt: '2026-02-28T16:30:00' },
  ])
    assert.equal(valid(fields), false)

  assert.equal(formatLocalDateInTimezone(new Date(data.mealDate), DEFAULT_MEAL_TIMEZONE), '2026-03-01')
  assert.equal(formatLocalDateInTimezone(new Date(data.mealDate), 'America/Los_Angeles'), '2026-02-28')
  const yearEnd = new Date('0099-12-31T20:00:00Z')
  assert.equal(formatLocalDateInTimezone(yearEnd, 'UTC'), '0099-12-31')
  assert.equal(formatLocalDateInTimezone(yearEnd, DEFAULT_MEAL_TIMEZONE), '0100-01-01')
})

test('食记推送拒绝服务端营养字段，包括空值', () => {
  for (const field of [
    'nutritionAnalyses',
    'currentSnapshotId',
    'edits',
    'edible',
    'initialSummary',
    'imageRecognitionStatus',
    'energyKcal',
    'proteinG',
    'fatG',
    'carbsG',
    'fiberG',
  ]) {
    const payload = { sourceKind: 'image', mealDate: '2026-02-28T16:30:00Z', images: [], [field]: null }
    const parsed = syncPushRequestSchema.safeParse({ mutations: [{ ...upsertBase, entityType: 'meal', payload }] })
    assert.equal(parsed.success, false)
    assert.ok(parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys' && issue.keys.includes(field)))
  }
})

test('食谱冻结输入校验来源、单项食物、唯一食材和用量标识及字节上限', () => {
  const amount = { id: randomUUID(), value: 100, unit: 'g' }
  const ingredient = { id: randomUUID(), name: '番茄', amounts: [amount] }
  const food = { name: '番茄蛋羹', sourceKind: 'recipe', ingredients: [ingredient], steps: [] }
  const data = { sourceKind: 'recipe', mealDate: '2026-02-28T16:30:00Z', images: [] }
  const valid = (fields: object) =>
    syncPushRequestSchema.safeParse({
      mutations: [{ ...upsertBase, entityType: 'meal', payload: { ...data, ...fields } }],
    }).success

  assert.ok(valid({ initialInput: { foods: [food] } }))
  assert.ok(valid({ initialInput: null }))
  assert.equal(valid({ sourceKind: 'image', initialInput: { foods: [food] } }), false)
  for (const foods of [
    [],
    [food, food],
    [{ ...food, sourceKind: 'image' }],
    [{ ...food, ingredients: [ingredient, { ...ingredient, amounts: [] }] }],
    [{ ...food, ingredients: [{ ...ingredient, amounts: [amount, amount] }] }],
    [{ ...food, name: '番'.repeat(23_000) }],
  ])
    assert.equal(valid({ initialInput: { foods } }), false)
})

test('食谱要求顶层图片、摆盘和贴纸框，并校验前景绑定', () => {
  const images = RECIPE_IMAGE_ROLES.map((role) => ({ role, assetId: randomUUID() }))
  const foreground = images.find(({ role }) => role === 'foreground')
  assert.ok(foreground)
  const plating = {
    disabled: false,
    vesselId: 'ceramic',
    placement: { foodScale: 1.2, offsetX: 0.1, offsetY: 0, plateAngle: 12 },
    foregroundRole: foreground.role,
    foregroundAssetId: foreground.assetId.toUpperCase(),
    recognition: null,
  }
  const pendingStickerBounds = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 }
  const recipe = { ...upsertBase, images, plating, pendingStickerBounds }
  const parse = (mutation: unknown) => syncPushRequestSchema.safeParse({ mutations: [mutation] })
  assert.ok(parse(recipe).success)
  assert.ok(parse(upsert).success)
  assert.equal(parse({ ...recipe, userId: randomUUID() }).success, false)
  assert.equal(parse({ ...upsertBase, payload: { ...payload, images, plating, pendingStickerBounds } }).success, false)
  for (const field of ['images', 'plating', 'pendingStickerBounds'] as const) {
    assert.equal(parse({ ...recipe, [field]: undefined }).success, false)
  }
  for (const [fields, path] of [
    [{ images: [foreground, foreground] }, ['images']],
    [{ images: [...images, foreground] }, ['images']],
    [{ plating: { ...plating, foregroundAssetId: randomUUID() } }, ['plating', 'foregroundAssetId']],
    [{ plating: { ...plating, foregroundRole: 'plating_foreground' } }, ['plating', 'foregroundRole']],
    [{ pendingStickerBounds: { ...pendingStickerBounds, x: 1.01 } }, ['pendingStickerBounds', 'x']],
  ] as const) {
    const result = parse({ ...recipe, ...fields })
    assert.equal(result.success, false)
    assert.ok(result.error.issues.some((issue) => issue.path.join('.') === ['mutations', 0, ...path].join('.')))
  }
})

test('食谱墓碑拒绝保留任一活跃字段', () => {
  const timestamp = '2026-12-13T00:00:00Z'
  const tombstone = {
    revision: 2,
    syncSeq: 3,
    updatedAt: timestamp,
    deletedAt: timestamp,
    plateSeedId: null,
    ...emptyRecipeMedia,
    data: null,
  }
  assert.ok(syncRecipeServerRecordSchema.safeParse(tombstone).success)
  for (const visible of [
    { plateSeedId: randomUUID() },
    { data: payload },
    {
      images: [
        {
          role: 'vision_sticker',
          assetId: randomUUID(),
          sha256: 'a'.repeat(64),
          mimeType: 'image/png',
          byteSize: 20,
          width: 10,
          height: 10,
        },
      ],
    },
    {
      plating: {
        disabled: false,
        vesselId: 'ceramic',
        placement: null,
        foregroundRole: null,
        foregroundAssetId: null,
        recognition: null,
      },
    },
    { pendingStickerBounds: { x: 0, y: 0, width: 1, height: 1 } },
  ]) {
    assert.equal(syncRecipeServerRecordSchema.safeParse({ ...tombstone, ...visible }).success, false)
  }
})

test('食记洞洞墙摆放参数校验合法范围并拒绝越界值', () => {
  const baseMeal = {
    clientMutationId: randomUUID(),
    entityType: 'meal' as const,
    entityId: randomUUID(),
    baseRevision: 0,
    operation: 'upsert' as const,
    payload: {
      mealDate: new Date().toISOString(),
      sourceKind: 'image' as const,
      images: [],
    },
  }
  assert.ok(
    syncMutationSchema.safeParse({
      ...baseMeal,
      payload: { ...baseMeal.payload, wallPlacement: { x: 0.5, y: 1.25, angle: -12.5 } },
    }).success,
  )
  assert.ok(
    syncMutationSchema.safeParse({
      ...baseMeal,
      payload: { ...baseMeal.payload, wallPlacement: null },
    }).success,
  )
  for (const invalid of [
    { x: 0.5, y: 0.5, angle: 0, zIndex: -1 },
    { x: 0.5, y: 0.5, angle: 0, zIndex: 1.5 },
    { x: -0.01, y: 0.5, angle: 0 },
    { x: 1.01, y: 0.5, angle: 0 },
    { x: 0.5, y: 20.1, angle: 0 },
    { x: 0.5, y: 0.5, angle: 181 },
    { x: 0.5, y: 0.5, angle: -181 },
  ]) {
    assert.equal(
      syncMutationSchema.safeParse({
        ...baseMeal,
        payload: { ...baseMeal.payload, wallPlacement: invalid },
      }).success,
      false,
    )
  }
})
