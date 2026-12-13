/**
 * [INPUT]: 使用 bita_test、pg-boss、API、Worker 和模型替身。
 * [OUTPUT]: 验证食记编辑、追问、重置、失败保护及同步响应。
 * [POS]: 覆盖从会话鉴权和任务提交到模型消费及多端拉取的链路。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueAiJob, enqueueRecipeGenerateJob, QUEUE_NAMES, startQueue } from '../db/queue.js'
import {
  aiJobs,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  promptInvocations,
  refreshSessions,
  users,
} from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { loadAiPrompts, MEAL_EDIT_PROMPT_VERSION, toMealEditPromptSnapshot } from '../prompts/ai-prompts.js'
import { createMealRepository } from '../repositories/meal-repository.js'
import { lockUserForSync } from '../repositories/sync-account-lock.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import { jobDetailResponseSchema, listJobsResponseSchema, mealEditResultSchema } from '../schemas/jobs.js'
import type { MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import { syncPullResponseSchema } from '../schemas/sync.js'
import { createAiJobWorker, createResponsesAiGenerator } from '../services/ai-job-worker.js'
import { createAiModelRouter } from '../services/ai-model-router.js'
import { createMockAiGenerator } from '../services/mock-ai-generators.js'

type Account = { id: string; token: string; sessionId: string }
type App = ReturnType<typeof createApp>

const jobsPath = '/api/v1/jobs'
const queueName = QUEUE_NAMES.MEAL_EDIT
const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 3600,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 2,
  mealJobMaxAttempts: 2,
}

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let boss: ReturnType<typeof createQueue>
let app: App
let prompts: Awaited<ReturnType<typeof loadAiPrompts>>
const accountIds: string[] = []

before(async () => {
  const url = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  database = createDatabase(url.href)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name').catch(() => {
    throw new Error('无法连接 bita_test，请检查测试数据库配置')
  })
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
  boss = createQueue(url.href)
  await startQueue(boss)
  prompts = await loadAiPrompts()
  app = buildApp()
})

afterEach(async () => {
  if (!accountIds.length) return
  await db.transaction(async (tx) => {
    const jobs = await tx.select({ id: aiJobs.id }).from(aiJobs).where(inArray(aiJobs.userId, accountIds))
    if (jobs.length) {
      const jobIds = sql.join(
        jobs.map(({ id }) => sql`${id}`),
        sql`, `,
      )
      await tx.execute(sql`DELETE FROM pgboss.job WHERE data->>'jobId' IN (${jobIds})`)
    }
    await tx.delete(promptInvocations).where(inArray(promptInvocations.userId, accountIds))
    await tx.delete(mealEdits).where(inArray(mealEdits.userId, accountIds))
    await tx.delete(mealNutritionAnalyses).where(inArray(mealNutritionAnalyses.userId, accountIds))
    await tx.delete(meals).where(inArray(meals.userId, accountIds))
    await tx.delete(aiJobs).where(inArray(aiJobs.userId, accountIds))
    await tx.delete(refreshSessions).where(inArray(refreshSessions.userId, accountIds))
    await tx.delete(users).where(inArray(users.id, accountIds))
  })
  accountIds.length = 0
})

after(async () => {
  try {
    await boss?.stop()
  } finally {
    await database?.pool.end()
  }
})

function buildApp(overrides: Partial<Parameters<typeof createApp>[0]> = {}) {
  return createApp({
    db,
    settings,
    enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(boss, tx, payload),
    enqueueAiJob: (tx, payload) => enqueueAiJob(boss, tx, payload),
    ...overrides,
  })
}

async function makeAccount(): Promise<Account> {
  const [{ id }] = await db.insert(users).values({ displayName: '食记编辑测试账号' }).returning({ id: users.id })
  accountIds.push(id)
  const [{ sessionId }] = await db
    .insert(refreshSessions)
    .values({
      userId: id,
      installationId: randomUUID(),
      refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + settings.refreshTokenTtl * 1000),
    })
    .returning({ sessionId: refreshSessions.id })
  return {
    id,
    sessionId,
    token: await createAccessTokens(settings.jwtSecret, settings.accessTokenTtl).sign(id, sessionId),
  }
}

function makeSnapshot(): MealNutritionSnapshot {
  const food = {
    category: null,
    emoji: null,
    quantityText: '一碗',
    estimatedGrams: 100,
    estimatedEatenGrams: 100,
    eaten: true,
    isDeleted: false,
    assumption: null,
    ingredients: [],
    nutrition: { energyKcal: 120, proteinG: 4, fatG: 2, carbsG: 24, fiberG: 2 },
  }
  return {
    name: '午餐',
    summary: '米饭和青菜。',
    foods: [
      { ...food, id: randomUUID(), name: '米饭' },
      { ...food, id: randomUUID(), name: '青菜' },
    ],
  }
}

async function makeMeal(user: Account, snapshot = makeSnapshot()) {
  return db.transaction(async (tx) => {
    await lockUserForSync(tx, user.id)
    const repository = createMealRepository(db)
    const meal = await repository.upsertMealInTransaction(tx, {
      id: randomUUID(),
      userId: user.id,
      mealDate: new Date(),
      sourceKind: 'image',
      title: null,
      recognitionInputRole: null,
      platingJson: null,
      pendingStickerBoundsJson: null,
    })
    return repository.saveInitialNutritionSnapshotInTransaction(tx, { userId: user.id, mealId: meal.id, snapshot })
  })
}

function inputFor({ meal, snapshot }: Awaited<ReturnType<typeof makeMeal>>, message = '米饭只吃了一半') {
  return { mealId: meal.id, baseSnapshotId: snapshot.id, message, clientRequestId: randomUUID() }
}

function request(account: Account, path: string, body?: unknown, target = app) {
  const headers = { Authorization: 'Bearer ' + account.token }
  return body === undefined
    ? target.request(path, { headers })
    : target.request(path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
}

function submit(account: Account, body: unknown, target = app) {
  return request(account, jobsPath + '/meal-edit', body, target)
}

function reset(account: Account, mealId: string) {
  return request(account, '/api/v1/meals/' + mealId + '/reset', {})
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status)
  assert.equal(((await response.json()) as { code: string }).code, code)
}

async function readSubmission(response: Response, status = 202) {
  assert.equal(response.status, status)
  const body = (await response.json()) as { job: unknown; editId: string }
  assert.deepEqual(Object.keys(body).sort(), ['editId', 'job'])
  assert.match(body.editId, /^[0-9a-f-]{36}$/)
  return { ...jobDetailResponseSchema.parse(body), editId: body.editId }
}

async function detail(account: Account, jobId: string) {
  const response = await request(account, jobsPath + '/' + jobId)
  assert.equal(response.status, 200)
  return jobDetailResponseSchema.parse(await response.json())
}

async function waitForResult(account: Account, jobId: string) {
  for (let i = 0; i < 100; i += 1) {
    const state = await detail(account, jobId)
    if (state.job.status === 'succeeded') return mealEditResultSchema.parse(state.result)
    assert.notEqual(state.job.status, 'failed', state.job.errorCode ?? undefined)
    await delay(25)
  }
  assert.fail('等待食记编辑完成超时')
}

async function getMeal(id: string) {
  const [meal] = await db.select().from(meals).where(eq(meals.id, id))
  return meal
}

function getSnapshots(mealId: string) {
  return db
    .select()
    .from(mealNutritionAnalyses)
    .where(eq(mealNutritionAnalyses.mealId, mealId))
    .orderBy(asc(mealNutritionAnalyses.version), asc(mealNutritionAnalyses.createdAt))
}

async function getEdit(id: string) {
  const [edit] = await db.select().from(mealEdits).where(eq(mealEdits.id, id))
  return edit
}

function getInvocations(jobId: string) {
  return db
    .select()
    .from(promptInvocations)
    .where(eq(promptInvocations.jobId, jobId))
    .orderBy(asc(promptInvocations.attemptNumber))
}

async function pull(account: Account, cursor: number) {
  const response = await request(account, '/api/v1/sync/pull?cursor=' + cursor)
  assert.equal(response.status, 200)
  return syncPullResponseSchema.parse(await response.json())
}

async function readSyncedMeal(account: Account, cursor: number, id: string) {
  const { changes } = await pull(account, cursor)
  const change = changes.find(({ entityId }) => entityId === id)
  assert.ok(change?.entityType === 'meal' && change.data)
  return { data: change.data, revision: change.revision, syncSeq: change.syncSeq }
}

function modelStream(content: unknown) {
  const usage = {
    input_tokens: 31,
    output_tokens: 21,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 52,
  }
  const events = [
    { type: 'response.output_text.delta', delta: JSON.stringify(content) },
    { type: 'response.completed', response: { usage } },
  ]
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'x-request-id': 'meal-edit-provider-request' },
  })
}

function responsesGenerator(fetchImpl: typeof fetch) {
  return createResponsesAiGenerator(
    createAiModelRouter({
      model: 'fixture',
      provider: 'deepseek',
      baseUrl: 'https://provider.example/v1',
      apiKey: 'test-only-key',
      reasoningEffort: 'high',
      temperature: 0.7,
      topP: 1,
      maxOutputTokens: 32768,
      idleTimeoutMs: 1000,
      totalTimeoutMs: 2000,
    }),
    fetchImpl,
  )
}

test('食记编辑的重试与终态日志分别保留解析和审计拒绝原因', async (t) => {
  const user = await makeAccount()
  const snapshot = makeSnapshot()
  snapshot.foods[0].ingredients = [
    {
      id: randomUUID(),
      name: '鸡蛋',
      role: 'main',
      category: 'eggs',
      emoji: '🥚',
      eaten: true,
      isDeleted: false,
      nutrition: snapshot.foods[0].nutrition,
      assumption: null,
      estimatedEatenGrams: 100,
      estimatedRetainedGrams: 100,
    },
  ]
  const fixture = await makeMeal(user, snapshot)
  const text = '用户原话只用于请求'
  const submission = await readSubmission(await submit(user, inputFor(fixture, text)))
  const edited = toMealEditPromptSnapshot(fixture.snapshot.snapshotJson)
  const [food] = edited.foods
  food.eaten = false
  const [ingredient] = food.ingredients
  ingredient.assumption = '只出现在模型食材里的值'
  ingredient.estimated_retained_grams = 80
  const change = {
    food_id: food.id,
    ingredient_id: null,
    before: '一碗',
    after: '未食用',
    display_text: '该道食物未食用',
    status: 'modify',
  }
  let calls = 0
  const generate = responsesGenerator(async () => {
    calls += 1
    const events = [{ type: 'response.output_text.delta', delta: '{流中原文' }, { type: 'response.completed' }]
    return calls === 1
      ? new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
      : modelStream({ snapshot: edited, changes: [change], unresolved: [], summary: '模型私有原文' })
  })
  const worker = createAiJobWorker(createWorkerJobRepository(db), generate, prompts)
  const log = t.mock.method(console, 'log', () => {})
  await assert.rejects(worker.processJob(submission.job.id, queueName, 1), /AI_OUTPUT_INVALID/)
  await worker.processJob(submission.job.id, queueName, 2)

  const logs = log.mock.calls.map((call) => String(call.arguments[0]))
  const failures = logs.map((line) => JSON.parse(line)).filter((entry) => entry.errorCode === 'AI_OUTPUT_INVALID')
  assert.deepEqual(
    failures.map((entry) => [
      entry.jobId,
      entry.attemptCount,
      entry.event,
      entry.validationStage,
      entry.validationRule,
      entry.fieldPath,
      entry.changedFields,
    ]),
    [
      [submission.job.id, 1, 'job_retry', 'response_decode', 'OUTPUT_JSON_OBJECT_INVALID', undefined, undefined],
      [
        submission.job.id,
        2,
        'job_failed',
        'meal_edit_validation',
        'UNEATEN_INGREDIENT_FIELDS_CHANGED',
        'snapshot.foods.0.ingredients.0',
        ['estimatedRetainedGrams'],
      ],
    ],
  )
  for (const value of [text, '流中原文', '模型私有原文', '只出现在模型食材里的值']) {
    assert.ok(logs.every((line) => !line.includes(value)))
  }
  assert.equal((await getEdit(submission.editId)).status, 'failed')
  assert.equal((await getMeal(fixture.meal.id)).currentSnapshotId, fixture.snapshot.id)

  ingredient.estimated_retained_grams = 100
  const retry = await readSubmission(
    await submit(user, {
      ...inputFor(fixture, text),
      retryOfJobId: submission.job.id,
    }),
  )
  await worker.processJob(retry.job.id, queueName, 1)
  const saved = mealEditResultSchema.parse((await detail(user, retry.job.id)).result)
  assert.equal(saved.editStatus, 'succeeded')
  const [, updated] = await getSnapshots(fixture.meal.id)
  assert.equal(updated.snapshotJson.foods[0].ingredients[0].assumption, null)
  assert.equal(updated.snapshotJson.foods[0].ingredients[0].estimatedRetainedGrams, 100)
  assert.equal(updated.snapshotJson.foods[0].ingredients[0].estimatedEatenGrams, 0)
})

test('多项食物未指明没吃哪项时直接追问，回答后只更新指定食物', async () => {
  const user = await makeAccount()
  const fixture = await makeMeal(user)
  const { meal, snapshot } = fixture
  const original = await getMeal(meal.id)
  const edited = toMealEditPromptSnapshot(snapshot.snapshotJson)
  const [rice] = edited.foods
  rice.eaten = false
  rice.estimated_eaten_grams = 0
  rice.nutrition = { energy_kcal: 0, protein_g: 0, fat_g: 0, carbs_g: 0, fiber_g: 0 }
  let calls = 0
  let instructions = ''
  const worker = createAiJobWorker(
    createWorkerJobRepository(db),
    async (input) => {
      calls += 1
      instructions = input.instructions
      return responsesGenerator(async () =>
        modelStream({
          snapshot: edited,
          changes: [
            {
              food_id: rice.id,
              ingredient_id: null,
              before: '一碗',
              after: '未食用',
              display_text: '米饭未食用',
              status: 'modify',
            },
          ],
          unresolved: [],
          summary: '已记下米饭没吃。',
        }),
      )(input)
    },
    prompts,
  )
  const message = '我没吃。'
  const first = await readSubmission(await submit(user, inputFor(fixture, message)))
  await worker.processJob(first.job.id, queueName, 1)
  const firstResult = await detail(user, first.job.id)
  const result = mealEditResultSchema.parse(firstResult.result)
  const question = '你是这餐都没吃，还是只没吃米饭或青菜？'
  assert.equal(firstResult.job.status, 'succeeded')
  assert.deepEqual(
    [result.editStatus, result.resultSnapshotId, result.response.changes, result.response.unresolved],
    ['unchanged', null, [], [question]],
  )
  assert.equal(calls, 0)
  assert.deepEqual(await getInvocations(first.job.id), [])
  assert.deepEqual(
    (await getSnapshots(meal.id)).map(({ id }) => id),
    [snapshot.id],
  )
  const synced = await readSyncedMeal(user, original.syncSeq, meal.id)
  assert.equal(synced.data.currentSnapshotId, snapshot.id)
  assert.deepEqual(synced.data.edits[0]?.response?.unresolved, [question])

  const followUp = { previousMessage: message, question }
  const next = await readSubmission(
    await submit(user, {
      ...inputFor(fixture, '只没吃米饭'),
      followUp,
    }),
  )
  await worker.processJob(next.job.id, queueName, 1)
  assert.equal((await detail(user, next.job.id)).job.status, 'succeeded')
  assert.equal(calls, 1)
  assert.ok(instructions.includes(JSON.stringify(followUp)))
  const [, v2] = await getSnapshots(meal.id)
  assert.equal(v2.snapshotJson.foods[0].eaten, false)
  assert.deepEqual(v2.snapshotJson.foods[1], snapshot.snapshotJson.foods[1])
})

test('明确范围、已有追问或只有一项食物时交给模型', async () => {
  const user = await makeAccount()
  const cases = [
    { message: '这餐都没吃', followUp: null, singleFood: false },
    { message: '米饭我没吃', followUp: null, singleFood: false },
    { message: '我没吃', followUp: { previousMessage: '米饭', question: '米饭吃了吗？' }, singleFood: false },
    { message: '我没有吃！', followUp: null, singleFood: true },
  ]
  const calls: string[] = []
  const worker = createAiJobWorker(
    createWorkerJobRepository(db),
    async (input) => {
      assert.equal(input.jobType, 'meal_edit')
      calls.push(input.payload.message)
      return responsesGenerator(async () =>
        modelStream({
          snapshot: null,
          changes: [],
          unresolved: [],
          summary: '收到。',
        }),
      )(input)
    },
    prompts,
  )
  for (const { message, followUp, singleFood } of cases) {
    const snapshot = makeSnapshot()
    if (singleFood) snapshot.foods[1].isDeleted = true
    const fixture = await makeMeal(user, snapshot)
    const submission = await readSubmission(await submit(user, { ...inputFor(fixture, message), followUp }))
    await worker.processJob(submission.job.id, queueName, 1)
    assert.equal((await detail(user, submission.job.id)).job.status, 'succeeded')
    assert.equal((await getInvocations(submission.job.id)).length, 1)
  }
  assert.deepEqual(
    calls,
    cases.map(({ message }) => message),
  )
})

test('实际队列消费写入 v2，追问只推进同步，重复重置只发号一次', async (t) => {
  const user = await makeAccount()
  const fixture = await makeMeal(user)
  const { meal, snapshot } = fixture
  const message = '米饭只吃了一半，标题改为 "$& 午餐"'
  const followUp = { previousMessage: message, question: '青菜吃了吗？' }
  const editedSnapshot = toMealEditPromptSnapshot(snapshot.snapshotJson)
  const [rice] = editedSnapshot.foods
  rice.estimated_eaten_grams = 50
  rice.nutrition = { energy_kcal: 60, protein_g: 2, fat_g: 1, carbs_g: 12, fiber_g: 1 }
  editedSnapshot.name = '$& 午餐'
  const modelOutput = {
    snapshot: editedSnapshot,
    changes: [
      {
        food_id: rice.id,
        ingredient_id: null,
        before: '100 克',
        after: '50 克',
        display_text: '米饭减半',
        status: 'modify',
      },
    ],
    unresolved: [],
    summary: '已记录米饭只吃了一半。',
  }
  const first = await readSubmission(await submit(user, inputFor(fixture, ' ' + message + ' ')))
  const calls: Record<string, unknown>[] = []
  const generate = responsesGenerator(async (_url, options) => {
    const body = JSON.parse(String(options?.body)) as Record<string, unknown>
    calls.push(body)
    return modelStream(
      calls.length === 1
        ? modelOutput
        : {
            snapshot: null,
            changes: [],
            unresolved: [followUp.question],
            summary: '请确认青菜的食用情况。',
          },
    )
  })
  const worker = createAiJobWorker(createWorkerJobRepository(db), generate, prompts)
  const handlerId = await boss.work<{ jobId: string }>(
    queueName,
    { includeMetadata: true, pollingIntervalSeconds: 0.5 },
    async (items) => {
      for (const item of items) await worker.processJob(item.data.jobId, queueName, item.retryCount + 1)
    },
  )
  let stopped = false
  const stopWorker = async () => {
    if (stopped) return
    await boss.offWork(queueName, { id: handlerId, wait: true })
    stopped = true
  }
  t.after(stopWorker)
  const firstResult = await waitForResult(user, first.job.id)
  const updated = await getMeal(meal.id)
  const [v1, v2] = await getSnapshots(meal.id)
  assert.deepEqual(
    [v1.id, v2.version, v2.previousSnapshotId, v2.sourceJobId],
    [snapshot.id, 2, snapshot.id, first.job.id],
  )
  assert.deepEqual([v2.energyKcal, v2.proteinG, v2.fatG, v2.carbsG, v2.fiberG], [180, 6, 3, 36, 3])
  assert.deepEqual([v2.provider, v2.modelName, v2.promptVersion], ['deepseek', 'fixture', MEAL_EDIT_PROMPT_VERSION])
  assert.deepEqual(
    [updated.currentSnapshotId, updated.title, updated.revision, updated.syncSeq],
    [v2.id, editedSnapshot.name, meal.revision + 1, meal.syncSeq + 1],
  )
  assert.deepEqual(firstResult, {
    mealId: meal.id,
    editId: first.editId,
    editStatus: 'succeeded',
    baseSnapshotId: v1.id,
    resultSnapshotId: v2.id,
    response: {
      changes: [
        {
          foodId: rice.id,
          ingredientId: null,
          before: '100 克',
          after: '50 克',
          displayText: '米饭减半',
          status: 'modify',
        },
      ],
      unresolved: [],
      summary: modelOutput.summary,
    },
  })
  const synced = await readSyncedMeal(user, meal.syncSeq, meal.id)
  assert.equal(synced.data.currentSnapshotId, v2.id)
  assert.deepEqual(
    synced.data.nutritionAnalyses.map(({ id, version }) => [id, version]),
    [
      [v1.id, 1],
      [v2.id, 2],
    ],
  )
  assert.deepEqual(
    synced.data.edits.map(({ id, instructionText, status, response }) => [id, instructionText, status, response]),
    [[first.editId, message, 'succeeded', firstResult.response]],
  )

  await expectError(await submit(user, inputFor(fixture)), 409, 'MEAL_SNAPSHOT_CONFLICT')
  const secondInput = { ...inputFor(fixture, '还有其他食物吗？'), baseSnapshotId: v2.id, followUp }
  const second = await readSubmission(await submit(user, secondInput))
  const secondResult = await waitForResult(user, second.job.id)
  assert.deepEqual(
    [secondResult.editId, secondResult.editStatus, secondResult.resultSnapshotId, secondResult.response.unresolved],
    [second.editId, 'unchanged', null, [followUp.question]],
  )
  assert.deepEqual((await getEdit(second.editId)).followUpContextJson, followUp)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].text, { format: { type: 'json_object' } })
  assert.deepEqual(calls[0].reasoning, { effort: 'none' })
  assert.equal(calls[0].temperature, 0.2)
  assert.ok(String(calls[0].instructions).includes(JSON.stringify(message)))
  assert.ok(String(calls[1].instructions).includes(JSON.stringify(followUp)))
  assert.deepEqual(
    (await getInvocations(first.job.id)).map((row) => [
      row.jobType,
      row.status,
      row.providerRequestId,
      row.inputTokens,
      row.outputTokens,
      row.reasoningTokens,
      row.totalTokens,
    ]),
    [[queueName, 'succeeded', 'meal-edit-provider-request', 31, 21, 0, 52]],
  )

  const afterQuestion = await readSyncedMeal(user, updated.syncSeq, meal.id)
  assert.deepEqual(
    [afterQuestion.data.currentSnapshotId, afterQuestion.revision, afterQuestion.syncSeq],
    [v2.id, updated.revision, updated.syncSeq + 1],
  )
  assert.deepEqual(
    afterQuestion.data.edits.map(({ id, status }) => [id, status]),
    [
      [first.editId, 'succeeded'],
      [second.editId, 'unchanged'],
    ],
  )
  assert.equal(afterQuestion.data.nutritionAnalyses.length, 2)

  const list = await request(user, jobsPath + '?type=meal_edit&targetEntityType=meal&targetEntityId=' + meal.id)
  assert.equal(list.status, 200)
  assert.deepEqual(
    listJobsResponseSchema.parse(await list.json()).jobs.map(({ result }) => result),
    [secondResult, firstResult],
  )
  await stopWorker()

  const resets = await Promise.all([reset(user, meal.id), reset(user, meal.id)])
  const expected = {
    mealId: meal.id,
    currentSnapshotId: v1.id,
    title: v1.snapshotJson.name,
    revision: updated.revision + 1,
    syncSeq: afterQuestion.syncSeq + 1,
    reset: true,
  }
  for (const response of resets) {
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), expected)
  }
  assert.ok((await getEdit(first.editId)).deletedAt)
  assert.ok((await getEdit(second.editId)).deletedAt)
  assert.ok((await getSnapshots(meal.id))[1].deletedAt)
  const afterReset = await readSyncedMeal(user, afterQuestion.syncSeq, meal.id)
  assert.deepEqual(
    [
      afterReset.data.currentSnapshotId,
      afterReset.data.title,
      afterReset.data.edits,
      afterReset.data.nutritionAnalyses.map(({ id }) => id),
    ],
    [v1.id, v1.snapshotJson.name, [], [v1.id]],
  )
  assert.deepEqual((await pull(user, expected.syncSeq)).changes, [])
  assert.equal((await readSubmission(await submit(user, secondInput), 200)).editId, second.editId)

  const next = await readSubmission(await submit(user, inputFor(fixture)))
  await createAiJobWorker(createWorkerJobRepository(db), createMockAiGenerator(), prompts).processJob(
    next.job.id,
    queueName,
    1,
  )
  const [original, archived, replacement] = await getSnapshots(meal.id)
  assert.deepEqual(
    [
      original.id,
      archived.id,
      replacement.version,
      replacement.previousSnapshotId,
      replacement.deletedAt,
      replacement.sourceJobId,
    ],
    [v1.id, v2.id, 2, v1.id, null, next.job.id],
  )
  assert.equal((await getMeal(meal.id)).currentSnapshotId, replacement.id)
})

test('提交事务保障幂等、入队原子性、同食记互斥与食记并发槽位', async () => {
  const user = await makeAccount()
  const fixture = await makeMeal(user)
  const input = inputFor(fixture)
  let rolledBackJobId: string | undefined
  const failingApp = buildApp({
    async enqueueAiJob(tx, payload) {
      await enqueueAiJob(boss, tx, payload)
      rolledBackJobId = payload.jobId
      throw new Error('模拟入队事务失败')
    },
  })
  await expectError(await submit(user, input, failingApp), 500, 'INTERNAL_ERROR')
  assert.deepEqual(await db.select().from(aiJobs).where(eq(aiJobs.userId, user.id)), [])
  assert.deepEqual(await db.select().from(mealEdits).where(eq(mealEdits.mealId, input.mealId)), [])
  assert.ok(rolledBackJobId)
  const rolledBackQueue = await db.execute(sql`
    SELECT id FROM pgboss.job WHERE name = ${queueName} AND data->>'jobId' = ${rolledBackJobId}
  `)
  assert.deepEqual(rolledBackQueue.rows, [])
  assert.deepEqual(await getMeal(input.mealId), fixture.meal)

  const quotas: [string, string][] = []
  const quotaApp = buildApp({
    settings: {
      ...settings,
      checkQuota: async (userId, type) => {
        quotas.push([userId, type])
      },
    },
  })
  const identical = await Promise.all([
    submit(user, input, quotaApp),
    submit(user, { ...input, message: ' ' + input.message, followUp: null }, quotaApp),
  ])
  identical.sort((left, right) => right.status - left.status)
  const first = await readSubmission(identical[0])
  assert.deepEqual(await readSubmission(identical[1], 200), first)
  const pending = await getEdit(first.editId)
  assert.deepEqual(
    [pending.status, pending.sourceJobId, pending.baseSnapshotId, pending.instructionText, pending.followUpContextJson],
    ['running', first.job.id, fixture.snapshot.id, input.message, null],
  )
  const queued = await db.execute(sql`
    SELECT retry_limit AS "retryLimit", data FROM pgboss.job
    WHERE name = ${queueName} AND data->>'jobId' = ${first.job.id}
  `)
  assert.deepEqual(queued.rows, [{ retryLimit: 1, data: { jobId: first.job.id } }])
  await expectError(await submit(user, { ...input, message: '吃完了' }, quotaApp), 409, 'IDEMPOTENCY_CONFLICT')
  await expectError(
    await submit(user, { ...input, followUp: { previousMessage: '原指令', question: '追问？' } }, quotaApp),
    409,
    'IDEMPOTENCY_CONFLICT',
  )
  await expectError(await submit(user, inputFor(fixture), quotaApp), 409, 'MEAL_EDIT_IN_PROGRESS')
  await expectError(await reset(user, fixture.meal.id), 409, 'MEAL_EDIT_IN_PROGRESS')

  const otherMeal = await makeMeal(user)
  const competing = await Promise.all([
    submit(user, inputFor(otherMeal), quotaApp),
    submit(user, inputFor(otherMeal), quotaApp),
  ])
  competing.sort((left, right) => left.status - right.status)
  await readSubmission(competing[0])
  await expectError(competing[1], 409, 'MEAL_EDIT_IN_PROGRESS')
  const thirdMeal = await makeMeal(user)
  await expectError(await submit(user, inputFor(thirdMeal), quotaApp), 429, 'TOO_MANY_ACTIVE_JOBS')
  assert.deepEqual(quotas, [
    [user.id, queueName],
    [user.id, queueName],
  ])
})

test('拒绝无快照、已删除、跨账号、参数无效和已失效会话', async () => {
  const user = await makeAccount()
  const stranger = await makeAccount()
  const fixture = await makeMeal(user)
  const input = inputFor(fixture)
  await expectError(await submit(stranger, input), 404, 'MEAL_NOT_FOUND')
  await expectError(await reset(stranger, input.mealId), 404, 'MEAL_NOT_FOUND')
  for (const body of [
    { ...input, message: ' ' },
    { ...input, message: '饭'.repeat(1001) },
    { ...input, followUp: { previousMessage: '缺少问题' } },
  ]) {
    await expectError(await submit(user, body), 400, 'VALIDATION_ERROR')
  }
  await db.update(meals).set({ currentSnapshotId: null }).where(eq(meals.id, input.mealId))
  await expectError(await submit(user, input), 409, 'MEAL_NO_NUTRITION_SNAPSHOT')
  await db
    .update(mealNutritionAnalyses)
    .set({ deletedAt: new Date() })
    .where(eq(mealNutritionAnalyses.id, fixture.snapshot.id))
  await expectError(await reset(user, input.mealId), 409, 'MEAL_INITIAL_SNAPSHOT_MISSING')
  await db.update(meals).set({ deletedAt: new Date() }).where(eq(meals.id, input.mealId))
  await expectError(await submit(user, input), 404, 'MEAL_NOT_FOUND')
  await expectError(await reset(user, input.mealId), 404, 'MEAL_NOT_FOUND')

  const active = await makeMeal(user)
  const job = await readSubmission(await submit(user, inputFor(active, '饭'.repeat(1000))))
  await expectError(await request(stranger, jobsPath + '/' + job.job.id), 404, 'JOB_NOT_FOUND')
  await db
    .update(refreshSessions)
    .set({ revokedAt: new Date(), revokedReason: 'takeover' })
    .where(eq(refreshSessions.id, user.sessionId))
  await expectError(await submit(user, inputFor(active)), 401, 'SESSION_REVOKED')
  await expectError(await reset(user, active.meal.id), 401, 'SESSION_REVOKED')
})

test('模型失败有限重试并保留原始数据，记账故障后仍提交结果', async (t) => {
  const user = await makeAccount()
  const fixture = await makeMeal(user)
  const { meal, snapshot } = fixture
  const failedJobIds: string[] = []
  for (const [fault, code] of [
    ['timeout', 'AI_TIMEOUT'],
    ['invalid_json', 'AI_OUTPUT_INVALID'],
    ['silent_tampering', 'AI_OUTPUT_INVALID'],
    ['auth', 'AI_AUTH_FAILED'],
  ] as const) {
    const { job, editId } = await readSubmission(await submit(user, inputFor(fixture)))
    await expectError(await submit(user, { ...inputFor(fixture), retryOfJobId: job.id }), 409, 'JOB_RETRY_NOT_ALLOWED')
    const worker = createAiJobWorker(
      createWorkerJobRepository(db),
      createMockAiGenerator({ faultFor: () => fault }),
      prompts,
    )
    const terminalAttempt = fault === 'auth' ? 1 : 2
    if (terminalAttempt === 2) {
      await assert.rejects(worker.processJob(job.id, queueName, 1), new RegExp(code))
      assert.equal((await getEdit(editId)).status, 'running')
      await expectError(await reset(user, meal.id), 409, 'MEAL_EDIT_IN_PROGRESS')
    }
    await worker.processJob(job.id, queueName, terminalAttempt)
    const failed = await detail(user, job.id)
    assert.deepEqual([failed.job.status, failed.job.errorCode, failed.result], ['failed', code, undefined])
    const edit = await getEdit(editId)
    assert.deepEqual(
      [edit.status, edit.errorCode, edit.resultSnapshotId, edit.responseJson],
      ['failed', code, null, null],
    )
    assert.deepEqual(
      (await getInvocations(job.id)).map(({ attemptNumber, jobType, errorCode, status }) => [
        attemptNumber,
        jobType,
        errorCode,
        status,
      ]),
      Array.from({ length: terminalAttempt }, (_, index) => [index + 1, queueName, code, 'failed']),
    )
    failedJobIds.push(job.id)
  }
  assert.deepEqual(await getMeal(meal.id), meal)
  assert.deepEqual(await getSnapshots(meal.id), [snapshot])
  assert.deepEqual((await pull(user, meal.syncSeq)).changes, [])
  assert.deepEqual((await readSyncedMeal(user, 0, meal.id)).data.edits, [])

  const retry = await readSubmission(await submit(user, { ...inputFor(fixture), retryOfJobId: failedJobIds[0] }))
  const warn = t.mock.method(console, 'warn', () => {})
  const repository = createWorkerJobRepository(db)
  const invocation = t.mock.method(repository, 'recordInvocation', async () => {
    throw new Error('仅用于测试的私密内容')
  })
  const generator = { generate: createMockAiGenerator() }
  const generate = t.mock.method(generator, 'generate')
  const worker = createAiJobWorker(repository, generator.generate, prompts)
  await worker.processJob(retry.job.id, queueName, 1)
  await worker.processJob(retry.job.id, queueName, 1)
  const result = mealEditResultSchema.parse((await detail(user, retry.job.id)).result)
  assert.equal(result.editStatus, 'succeeded')
  assert.equal(generate.mock.callCount(), 1)
  assert.equal(invocation.mock.callCount(), 1)
  assert.equal(warn.mock.callCount(), 1)
  assert.match(String(warn.mock.calls[0].arguments[0]), /WORKER_INVOCATION_WRITE_FAILED/)
  assert.ok(!String(warn.mock.calls[0].arguments[0]).includes('仅用于测试的私密内容'))
  assert.equal((await readSyncedMeal(user, meal.syncSeq, meal.id)).data.edits.length, 1)
  assert.equal((await reset(user, meal.id)).status, 200)
  const edits = await db.select().from(mealEdits).where(eq(mealEdits.mealId, meal.id))
  assert.equal(edits.length, failedJobIds.length + 1)
  assert.ok(edits.every(({ deletedAt }) => deletedAt !== null))
})

test('消费前删除食记立即失败，模型返回前快照漂移不覆盖最新指针', async () => {
  const user = await makeAccount()
  const deleted = await makeMeal(user)
  const queued = await readSubmission(await submit(user, inputFor(deleted)))
  await db.update(meals).set({ deletedAt: new Date() }).where(eq(meals.id, deleted.meal.id))
  const model = createMockAiGenerator()
  let calls = 0
  let racedMeal: typeof meals.$inferSelect | undefined
  const fixture = await makeMeal(user)
  const worker = createAiJobWorker(
    createWorkerJobRepository(db),
    async (request) => {
      calls += 1
      const { meal, snapshot } = fixture
      racedMeal = await db.transaction(async (tx) => {
        await lockUserForSync(tx, user.id)
        const [newer] = await tx
          .insert(mealNutritionAnalyses)
          .values({
            userId: user.id,
            mealId: meal.id,
            version: 2,
            previousSnapshotId: snapshot.id,
            snapshotJson: snapshot.snapshotJson,
          })
          .returning()
        const [updated] = await tx
          .update(meals)
          .set({ currentSnapshotId: newer.id, title: '并发更新' })
          .where(eq(meals.id, meal.id))
          .returning()
        return updated
      })
      return model(request)
    },
    prompts,
  )
  await worker.processJob(queued.job.id, queueName, 1)
  assert.equal(calls, 0)
  assert.equal((await detail(user, queued.job.id)).job.errorCode, 'JOB_INPUT_INVALID')
  assert.equal((await getEdit(queued.editId)).status, 'failed')
  assert.deepEqual(await getInvocations(queued.job.id), [])

  const editing = await readSubmission(await submit(user, inputFor(fixture)))
  await worker.processJob(editing.job.id, queueName, 1)
  assert.equal(calls, 1)
  const drifted = await detail(user, editing.job.id)
  const edit = await getEdit(editing.editId)
  assert.deepEqual(
    [drifted.job.status, drifted.job.errorCode, edit.status, edit.errorCode],
    ['failed', 'MEAL_SNAPSHOT_CONFLICT', 'failed', 'MEAL_SNAPSHOT_CONFLICT'],
  )
  assert.deepEqual(await getMeal(fixture.meal.id), racedMeal)
  assert.deepEqual(
    (await getSnapshots(fixture.meal.id)).map(({ version }) => version),
    [1, 2],
  )
  assert.equal((await getInvocations(editing.job.id)).length, 1)
})
