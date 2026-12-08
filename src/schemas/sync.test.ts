/**
 * [INPUT]: 使用同步请求契约和 Mock 食谱 v1 样本。
 * [OUTPUT]: 验证批次边界、变更字段、食谱步骤引用和分页参数。
 * [POS]: 在 HTTP 接入前验证同步输入规则。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
import { syncPullQuerySchema, syncPushRequestSchema } from './sync.js'

const generate = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
const { content: payload } = await generate({ jobId: randomUUID(), userId: randomUUID(), sourceText: '番茄鸡蛋羹' })
const identity = { clientMutationId: randomUUID(), entityType: 'recipe', entityId: randomUUID(), baseRevision: 0 }
const upsert = { ...identity, operation: 'upsert', payload }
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
  for (const mutation of [remove, { ...remove, payload: null }, upsert,
    { ...upsert, plateSeedId: randomUUID() }, { ...upsert, plateSeedId: null }]) {
    assert.deepEqual(syncPushRequestSchema.parse({ mutations: [mutation] }), { mutations: [mutation] })
  }
  assert.equal(syncPushRequestSchema.safeParse({ mutations: [{ ...remove, payload }] }).success, false)
})

test('拉取为游标和分页提供默认值，并接受安全整数边界', () => {
  assert.deepEqual(syncPullQuerySchema.parse({}), { cursor: 0, limit: 100 })
  assert.deepEqual(syncPullQuerySchema.parse({ cursor: 0, limit: '1' }), { cursor: 0, limit: 1 })
  assert.deepEqual(syncPullQuerySchema.parse({ cursor: String(Number.MAX_SAFE_INTEGER), limit: 200 }), {
    cursor: Number.MAX_SAFE_INTEGER, limit: 200,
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
