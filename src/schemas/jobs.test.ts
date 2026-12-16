/**
 * [INPUT]: 使用 node:test 和任务请求与响应契约。
 * [OUTPUT]: 验证原文、占位盘图 UUID、状态筛选与菜名和进度响应。
 * [POS]: 覆盖任务 API 共用的数据契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createRecipeGenerateJobSchema,
  createRecipeTriageJobSchema,
  jobDetailResponseSchema,
  jobIdParamSchema,
  listJobsQuerySchema,
  listJobsResponseSchema,
  MAX_RECIPE_SOURCE_TEXT_LENGTH,
} from './jobs.js'

const id = '6de95bd2-5877-4d97-973e-21c9a96072a2'
const clientRequestId = 'd1615c73-e659-47a6-87a1-77a64f59b66e'
const createdAt = '2026-12-07T08:00:00.000Z'

test('提交任务时清理原文两端的空白并接受重试 UUID', () => {
  const input = { sourceText: ' 清蒸鲈鱼 ', clientRequestId, retryOfJobId: id }
  assert.deepEqual(createRecipeGenerateJobSchema.parse(input), { ...input, sourceText: '清蒸鲈鱼' })
  const maxLength = '鱼'.repeat(MAX_RECIPE_SOURCE_TEXT_LENGTH)
  assert.equal(createRecipeGenerateJobSchema.parse({ sourceText: maxLength, clientRequestId }).sourceText, maxLength)
})

test('只有入谱重试可以省略原文', () => {
  assert.equal(createRecipeGenerateJobSchema.safeParse({ clientRequestId, retryOfJobId: id }).success, true)
  assert.equal(createRecipeGenerateJobSchema.safeParse({ clientRequestId }).success, false)
  assert.equal(createRecipeTriageJobSchema.safeParse({ clientRequestId, retryOfJobId: id }).success, false)
})

test('入谱任务接受空值或 UUID 占位盘图 ID，并统一小写', () => {
  const input = { sourceText: '清蒸鲈鱼', clientRequestId }
  assert.equal(createRecipeGenerateJobSchema.parse(input).plateSeedId, undefined)
  assert.equal(createRecipeGenerateJobSchema.parse({ ...input, plateSeedId: null }).plateSeedId, null)
  assert.equal(createRecipeGenerateJobSchema.parse({ ...input, plateSeedId: id.toUpperCase() }).plateSeedId, id)
  assert.equal(createRecipeGenerateJobSchema.safeParse({ ...input, plateSeedId: 'invalid' }).success, false)
})

test('拒绝空白或超长原文和非法 UUID', () => {
  const valid = { sourceText: '清蒸鲈鱼', clientRequestId }
  for (const input of [
    { ...valid, sourceText: ' ' },
    { ...valid, sourceText: '鱼'.repeat(MAX_RECIPE_SOURCE_TEXT_LENGTH + 1) },
    { ...valid, clientRequestId: 'invalid' },
    { ...valid, retryOfJobId: 'invalid' },
  ]) {
    assert.equal(createRecipeGenerateJobSchema.safeParse(input).success, false)
  }
})

test('任务详情路径要求 UUID', () => {
  assert.deepEqual(jobIdParamSchema.parse({ id }), { id })
  assert.equal(jobIdParamSchema.safeParse({ id: 'invalid' }).success, false)
})

test('任务列表解析单状态、多状态、去重与分页边界', () => {
  assert.deepEqual(listJobsQuerySchema.parse({}), { limit: 20 })
  assert.deepEqual(listJobsQuerySchema.parse({ status: 'queued' }), { status: ['queued'], limit: 20 })
  assert.deepEqual(listJobsQuerySchema.parse({ status: 'queued, processing,queued', limit: '50' }), {
    status: ['queued', 'processing'],
    limit: 50,
  })
  assert.deepEqual(listJobsQuerySchema.parse({ limit: '1' }), { limit: 1 })
})

test('拒绝非法状态与分页值', () => {
  for (const status of ['', 'unknown', 'queued,unknown', 'queued,']) {
    assert.equal(listJobsQuerySchema.safeParse({ status }).success, false)
  }
  for (const limit of ['0', '51', '1.5', '1e1', '', true, null]) {
    assert.equal(listJobsQuerySchema.safeParse({ limit }).success, false)
  }
})

const job = {
  id,
  type: 'recipe_generate',
  status: 'queued',
  clientRequestId,
  retryOfJobId: null,
  resultRecipeId: null,
  displayTitle: null,
  progressStage: null,
  errorCode: null,
  errorMessage: null,
  attemptCount: 0,
  maxAttempts: 3,
  startedAt: null,
  completedAt: null,
  createdAt,
  updatedAt: createdAt,
}

test('接受排队任务详情和任务列表响应', () => {
  assert.deepEqual(jobDetailResponseSchema.parse({ job }), { job })
  assert.deepEqual(listJobsResponseSchema.parse({ jobs: [job] }), { jobs: [job] })
})

test('拒绝错误的任务响应状态、计数、时间和空值字段', () => {
  for (const fields of [
    { status: 'done' },
    { attemptCount: -1 },
    { maxAttempts: 0 },
    { createdAt: 'invalid' },
    { resultRecipeId: undefined },
  ]) {
    assert.equal(jobDetailResponseSchema.safeParse({ job: { ...job, ...fields } }).success, false)
  }
  assert.equal(jobDetailResponseSchema.safeParse({ job, recipe: null }).success, false)
})
