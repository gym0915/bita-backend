/**
 * [INPUT]: 使用 bita_test、真实队列、Hono API、超时扫盘服务和 Worker。
 * [OUTPUT]: 验证排队超时、僵尸处理超时、并发防撕裂、实体联动、槽位释放与定时扫盘。
 * [POS]: 覆盖 Story 7.1 全链路集成行为，确保超时任务体面失败且不破坏业务数据。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueAiJob, enqueueRecipeGenerateJob, startQueue } from '../db/queue.js'
import {
  aiJobs,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  promptInvocations,
  recipes,
  refreshSessions,
  users,
} from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { createJobRepository } from '../repositories/job-repository.js'
import { createMealRepository } from '../repositories/meal-repository.js'
import { lockUserForSync } from '../repositories/sync-account-lock.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import type { MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import { createJobTimeoutSweeper } from './job-timeout-sweeper.js'
import { createMockRecipeGenerator } from './mock-recipe-generator.js'
import { createRecipeJobWorker } from './recipe-job-worker.js'

type Account = { id: string; token: string }

const queueTimeoutMs = 15_000
const processingStaleMs = 60_000
const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 3600,
  userMaxActiveJobs: 2,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 3,
  mealJobMaxAttempts: 2,
  jobQueueTimeoutMs: queueTimeoutMs,
  jobProcessingStaleMs: processingStaleMs,
}

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let boss: ReturnType<typeof createQueue> | undefined
let app: ReturnType<typeof createApp>
const accountIds: string[] = []

before(async () => {
  process.env.FREE_MAX_ACTIVE_RECIPE_JOBS = String(settings.userMaxActiveJobs)
  process.env.FREE_MAX_RECIPE_SELECTION = String(settings.userMaxActiveJobs)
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

  const queue = createQueue(url.href)
  boss = queue
  await startQueue(queue)
  app = createApp({
    db,
    settings,
    enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload),
    enqueueAiJob: (tx, payload) => enqueueAiJob(queue, tx, payload),
  })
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
    await tx.delete(recipes).where(inArray(recipes.userId, accountIds))
    await tx.delete(mediaAssets).where(inArray(mediaAssets.userId, accountIds))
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

async function makeAccount(): Promise<Account> {
  const [{ id }] = await db.insert(users).values({ displayName: '超时兜底测试账号' }).returning({ id: users.id })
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
    token: await createAccessTokens(settings.jwtSecret, settings.accessTokenTtl).sign(id, sessionId),
  }
}

function api(account: Account, path: string, body?: unknown) {
  const headers = { Authorization: `Bearer ${account.token}` }
  return body === undefined
    ? app.request(path, { headers })
    : app.request(path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
}

function makeSnapshot(): MealNutritionSnapshot {
  return {
    name: '午餐',
    foods: [
      {
        id: randomUUID(),
        name: '米饭',
        emoji: null,
        quantityText: '一碗',
        estimatedGrams: 150,
        estimatedEatenGrams: 150,
        eaten: true,
        isDeleted: false,
        assumption: null,
        ingredients: [],
        residualNutrition: { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 },
        nutritionPer100g: { proteinG: 4, fatG: 1, carbsG: 39, fiberG: 1 },
        nutrition: { energyKcal: 180, proteinG: 4, fatG: 1, carbsG: 39, fiberG: 1 },
      },
    ],
  }
}

async function createAnalyzedMeal(user: Account) {
  return db.transaction(async (tx) => {
    await lockUserForSync(tx, user.id)
    const mealRepo = createMealRepository(db)
    const meal = await mealRepo.upsertMealInTransaction(tx, {
      id: randomUUID(),
      userId: user.id,
      mealDate: new Date(),
      sourceKind: 'image',
      title: null,
      recognitionInputRole: null,
      platingJson: null,
      pendingStickerBoundsJson: null,
    })
    return mealRepo.saveInitialNutritionSnapshotInTransaction(tx, {
      userId: user.id,
      mealId: meal.id,
      snapshot: makeSnapshot(),
    })
  })
}

async function createUnanalyzedMeal(user: Account, sourceKind: 'image' | 'recipe') {
  return db.transaction(async (tx) => {
    await lockUserForSync(tx, user.id)
    const mealRepo = createMealRepository(db)
    return mealRepo.upsertMealInTransaction(tx, {
      id: randomUUID(),
      userId: user.id,
      mealDate: new Date(),
      sourceKind,
      title: null,
      recognitionInputRole: null,
      platingJson: null,
      pendingStickerBoundsJson: null,
    })
  })
}

async function createReadyImageAsset(user: Account) {
  const [asset] = await db
    .insert(mediaAssets)
    .values({
      userId: user.id,
      objectKey: `users/${user.id}/${randomUUID()}.jpg`,
      sha256: randomUUID().replaceAll('-', '').padEnd(64, '0'),
      mimeType: 'image/jpeg',
      byteSize: 2048,
      width: 640,
      height: 480,
      purpose: 'original',
      status: 'ready',
      verifiedAt: new Date(),
    })
    .returning()
  return asset
}

test('排队超过阈值后读取任务触发懒判定，返回 JOB_QUEUE_TIMEOUT，且后续 Worker 认领跳过', async () => {
  const user = await makeAccount()
  const submitRes = await api(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '宫保鸡丁：鸡胸肉切丁，花生米炸脆翻炒',
    clientRequestId: randomUUID(),
  })
  assert.equal(submitRes.status, 202)
  const { job: created } = (await submitRes.json()) as { job: { id: string; status: string } }
  assert.equal(created.status, 'queued')

  // 模拟排队超过 JOB_QUEUE_TIMEOUT_MS
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(eq(aiJobs.id, created.id))

  const detailRes = await api(user, `/api/v1/jobs/${created.id}`)
  assert.equal(detailRes.status, 200)
  const { job } = (await detailRes.json()) as {
    job: { status: string; errorCode: string | null; errorMessage: string | null; completedAt: string | null }
  }
  assert.equal(job.status, 'failed')
  assert.equal(job.errorCode, 'JOB_QUEUE_TIMEOUT')
  assert.equal(job.errorMessage, '服务繁忙，请稍后重试')
  assert.ok(job.completedAt)

  // 并发竞态：随后启动 Worker 消费该消息，必须跳过且不调用模型、不写食谱
  let generatorCalls = 0
  const worker = createRecipeJobWorker(createWorkerJobRepository(db), async (request) => {
    generatorCalls += 1
    return createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })(request)
  })
  await worker.processJob(created.id)
  assert.equal(generatorCalls, 0)
  const createdRecipes = await db.select().from(recipes).where(eq(recipes.sourceJobId, created.id))
  assert.equal(createdRecipes.length, 0)
})

test('processing 僵尸超时按 started_at 判定，不误杀刚启动任务，并拦截慢 Worker 反手覆盖', async () => {
  const user = await makeAccount()
  const submitRes = await api(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '清蒸鲈鱼',
    clientRequestId: randomUUID(),
  })
  const { job: created } = (await submitRes.json()) as { job: { id: string } }
  const workerRepo = createWorkerJobRepository(db)

  let releaseModel!: () => void
  let modelStarted!: () => void
  const startedPromise = new Promise<void>((resolve) => {
    modelStarted = resolve
  })
  const blockModel = new Promise<void>((resolve) => {
    releaseModel = resolve
  })
  const mockGenerator = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  const worker = createRecipeJobWorker(workerRepo, async (request) => {
    modelStarted()
    await blockModel
    return mockGenerator(request)
  })

  const workerPromise = worker.processJob(created.id)
  await startedPromise

  // 1) created_at 很早，但 started_at 刚刚开始：不应被误杀
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - processingStaleMs - 60_000), startedAt: new Date() })
    .where(eq(aiJobs.id, created.id))
  const stillRunningRes = await api(user, `/api/v1/jobs/${created.id}`)
  assert.equal(((await stillRunningRes.json()) as { job: { status: string } }).job.status, 'processing')

  // 2) started_at 超过 processingStaleMs：懒判定置为 JOB_PROCESSING_TIMEOUT
  await db
    .update(aiJobs)
    .set({ startedAt: new Date(Date.now() - processingStaleMs - 5000) })
    .where(eq(aiJobs.id, created.id))
  const staleRes = await api(user, `/api/v1/jobs/${created.id}`)
  const { job: staleJob } = (await staleRes.json()) as {
    job: { status: string; errorCode: string | null; errorMessage: string | null }
  }
  assert.equal(staleJob.status, 'failed')
  assert.equal(staleJob.errorCode, 'JOB_PROCESSING_TIMEOUT')
  assert.equal(staleJob.errorMessage, '处理超时，请稍后重试')

  // 3) 旧 Worker 慢返回：completeJob 必须被栅栏拦截，既不写食谱也不改回 succeeded
  releaseModel()
  await workerPromise

  const [stored] = await db.select().from(aiJobs).where(eq(aiJobs.id, created.id))
  assert.equal(stored.status, 'failed')
  assert.equal(stored.errorCode, 'JOB_PROCESSING_TIMEOUT')
  assert.equal(stored.resultRecipeId, null)
  const storedRecipes = await db.select().from(recipes).where(eq(recipes.sourceJobId, created.id))
  assert.equal(storedRecipes.length, 0)

  // 4) 旧 attempt 调用 markJobFailed 也不会覆写错误码
  await workerRepo.markJobFailed({
    jobId: created.id,
    attemptCount: 1,
    errorCode: 'AI_UPSTREAM_ERROR',
    errorMessage: '不应覆盖',
  })
  const [afterMark] = await db.select().from(aiJobs).where(eq(aiJobs.id, created.id))
  assert.equal(afterMark.errorCode, 'JOB_PROCESSING_TIMEOUT')
})

test('meal_edit 超时同步终止 meal_edits，并解除重置营养与重新编辑阻塞', async () => {
  const user = await makeAccount()
  const { meal, snapshot } = await createAnalyzedMeal(user)

  const editRes = await api(user, '/api/v1/jobs/meal-edit', {
    mealId: meal.id,
    baseSnapshotId: snapshot.id,
    message: '少放了一勺油',
    clientRequestId: randomUUID(),
  })
  assert.equal(editRes.status, 202)
  const { job, editId } = (await editRes.json()) as { job: { id: string }; editId: string }

  // 仍在排队未超时时，重置营养应被 MEAL_EDIT_IN_PROGRESS 拦截
  const blockedReset = await api(user, `/api/v1/meals/${meal.id}/reset`, {})
  assert.equal(blockedReset.status, 409)
  assert.equal(((await blockedReset.json()) as { code: string }).code, 'MEAL_EDIT_IN_PROGRESS')

  // 超时后直接调用重置营养，触发懒判定解除阻塞
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(eq(aiJobs.id, job.id))

  const resetRes = await api(user, `/api/v1/meals/${meal.id}/reset`, {})
  assert.equal(resetRes.status, 200)

  const [storedEdit] = await db.select().from(mealEdits).where(eq(mealEdits.id, editId))
  assert.equal(storedEdit.status, 'failed')
  assert.equal(storedEdit.errorCode, 'JOB_QUEUE_TIMEOUT')

  // 同时可携带 retryOfJobId 重新发起对话修改
  const retryEditRes = await api(user, '/api/v1/jobs/meal-edit', {
    mealId: meal.id,
    baseSnapshotId: snapshot.id,
    message: '少放了一勺油',
    clientRequestId: randomUUID(),
    retryOfJobId: job.id,
  })
  assert.equal(retryEditRes.status, 202)
})

test('meal_image_analysis 与 recipe_nutrition 超时按是否仍有活跃分析任务联动 meals 状态与 syncSeq', async () => {
  const user = await makeAccount()
  const imageMeal = await createUnanalyzedMeal(user, 'image')
  const asset = await createReadyImageAsset(user)

  const firstRes = await api(user, '/api/v1/jobs/meal-image-analysis', {
    mealId: imageMeal.id,
    imageAssetId: asset.id,
    clientRequestId: randomUUID(),
  })
  assert.equal(firstRes.status, 202)
  const firstJobId = ((await firstRes.json()) as { job: { id: string } }).job.id

  // 同一食记再提交一条活跃分析任务
  const secondRes = await api(user, '/api/v1/jobs/meal-image-analysis', {
    mealId: imageMeal.id,
    imageAssetId: asset.id,
    clientRequestId: randomUUID(),
  })
  assert.equal(secondRes.status, 202)
  const secondJobId = ((await secondRes.json()) as { job: { id: string } }).job.id

  const [beforeMeal] = await db.select().from(meals).where(eq(meals.id, imageMeal.id))
  assert.equal(beforeMeal.imageRecognitionStatus, 'analyzing')

  // 仅第一条超时，第二条仍活跃：meals 必须保持 analyzing 且不推进 syncSeq
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(eq(aiJobs.id, firstJobId))
  await api(user, `/api/v1/jobs/${firstJobId}`)

  const [midMeal] = await db.select().from(meals).where(eq(meals.id, imageMeal.id))
  assert.equal(midMeal.imageRecognitionStatus, 'analyzing')
  assert.equal(midMeal.syncSeq, beforeMeal.syncSeq)

  // 第二条也超时：无剩余活跃分析任务，meals 转为 failed 且 syncSeq/revision 递增
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(eq(aiJobs.id, secondJobId))
  await api(user, `/api/v1/jobs/${secondJobId}`)

  const [afterMeal] = await db.select().from(meals).where(eq(meals.id, imageMeal.id))
  assert.equal(afterMeal.imageRecognitionStatus, 'failed')
  assert.equal(afterMeal.revision, beforeMeal.revision + 1)
  assert.ok(afterMeal.syncSeq > beforeMeal.syncSeq)

  // 验证 recipe_nutrition 超时同样联动 meals.imageRecognitionStatus = failed
  const recipeMeal = await createUnanalyzedMeal(user, 'recipe')
  const nutritionRes = await api(user, '/api/v1/jobs/recipe-nutrition', {
    mealId: recipeMeal.id,
    mealSnapshot: {
      foods: [
        {
          name: '番茄炒蛋',
          sourceKind: 'recipe',
          ingredients: [
            {
              id: randomUUID(),
              name: '番茄',
              amounts: [{ id: randomUUID(), value: 2, unit: '个' }],
            },
          ],
          steps: [
            {
              id: randomUUID(),
              phase: 'cook',
              sortOrder: 1,
              details: '热锅倒油翻炒番茄与鸡蛋',
            },
          ],
        },
      ],
    },
    clientRequestId: randomUUID(),
  })
  assert.equal(nutritionRes.status, 202)
  const nutritionJobId = ((await nutritionRes.json()) as { job: { id: string } }).job.id
  const [beforeRecipeMeal] = await db.select().from(meals).where(eq(meals.id, recipeMeal.id))
  assert.equal(beforeRecipeMeal.imageRecognitionStatus, 'analyzing')

  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(eq(aiJobs.id, nutritionJobId))
  await api(user, '/api/v1/jobs?limit=10')

  const [afterRecipeMeal] = await db.select().from(meals).where(eq(meals.id, recipeMeal.id))
  assert.equal(afterRecipeMeal.imageRecognitionStatus, 'failed')
  assert.ok(afterRecipeMeal.syncSeq > beforeRecipeMeal.syncSeq)
})

test('并发上限全为超时任务时，重试（含省略原文）与 confirmTriage 均自动释放槽位', async () => {
  const user = await makeAccount()
  // userMaxActiveJobs = 2，占满两个并发槽位
  const job1Res = await api(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '麻婆豆腐原文',
    clientRequestId: randomUUID(),
  })
  const job2Res = await api(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '酸辣土豆丝原文',
    clientRequestId: randomUUID(),
  })
  assert.equal(job1Res.status, 202)
  assert.equal(job2Res.status, 202)
  const job1Id = ((await job1Res.json()) as { job: { id: string } }).job.id
  const job2Id = ((await job2Res.json()) as { job: { id: string } }).job.id

  // 未超时前提交第 3 个应被 429 拦截
  const blocked = await api(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '水煮鱼',
    clientRequestId: randomUUID(),
  })
  assert.equal(blocked.status, 429)

  // 两条旧任务超时后，直接提交 retryOfJobId（且省略 sourceText 继承原文）应成功
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(inArray(aiJobs.id, [job1Id, job2Id]))

  const retryRes = await api(user, '/api/v1/jobs/recipe-generate', {
    retryOfJobId: job1Id,
    clientRequestId: randomUUID(),
  })
  assert.equal(retryRes.status, 202)
  const { job: retried } = (await retryRes.json()) as { job: { id: string; retryOfJobId: string; status: string } }
  assert.equal(retried.retryOfJobId, job1Id)
  assert.equal(retried.status, 'queued')

  // 再占满第 2 个槽位，并构造一条 needs_selection 分诊任务
  const extraRes = await api(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '鱼香肉丝',
    clientRequestId: randomUUID(),
  })
  assert.equal(extraRes.status, 202)
  const extraId = ((await extraRes.json()) as { job: { id: string } }).job.id

  const [triage] = await db
    .insert(aiJobs)
    .values({
      userId: user.id,
      jobType: 'recipe_triage',
      status: 'succeeded',
      clientRequestId: randomUUID(),
      inputPayload: { sourceText: '两道菜' },
      resultPayload: {
        isRecipe: true,
        rejectReason: null,
        truncated: false,
        outcome: 'needs_selection',
        autoDispatchedJobId: null,
        confirmedAt: null,
        confirmedClientRequestId: null,
        candidates: [
          {
            candidateId: 'cand_1',
            title: '可乐鸡翅',
            summary: '鸡翅加可乐焖煮',
            relationType: 'collection_item',
            cleanedText: '可乐鸡翅做法',
          },
        ],
      },
    })
    .returning({ id: aiJobs.id })

  // 两条活跃任务超时后，confirmTriage 直接通过懒判定释放槽位并派发子任务
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(inArray(aiJobs.id, [retried.id, extraId]))

  const confirmRes = await api(user, `/api/v1/jobs/recipe-triage/${triage.id}/confirm`, {
    clientRequestId: randomUUID(),
    selections: [{ candidateId: 'cand_1' }],
  })
  assert.equal(confirmRes.status, 202)
})

test('定时扫盘在用户无任何 API 请求时跨账号批量收口超时任务并联动实体', async () => {
  const userA = await makeAccount()
  const userB = await makeAccount()
  const { meal, snapshot } = await createAnalyzedMeal(userB)

  const jobARes = await api(userA, '/api/v1/jobs/recipe-generate', {
    sourceText: '红烧肉',
    clientRequestId: randomUUID(),
  })
  const jobBRes = await api(userB, '/api/v1/jobs/meal-edit', {
    mealId: meal.id,
    baseSnapshotId: snapshot.id,
    message: '多加一个鸡蛋',
    clientRequestId: randomUUID(),
  })
  const jobAId = ((await jobARes.json()) as { job: { id: string } }).job.id
  const { job: jobB, editId } = (await jobBRes.json()) as { job: { id: string }; editId: string }

  // A 设为 queued 超时，B 设为 processing 僵尸超时
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - queueTimeoutMs - 2000) })
    .where(eq(aiJobs.id, jobAId))
  await db
    .update(aiJobs)
    .set({ status: 'processing', startedAt: new Date(Date.now() - processingStaleMs - 2000), attemptCount: 1 })
    .where(eq(aiJobs.id, jobB.id))

  const queue = boss
  assert.ok(queue)
  const sweeper = createJobTimeoutSweeper(
    createJobRepository(
      db,
      (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload),
      (tx, payload) => enqueueAiJob(queue, tx, payload),
    ),
    { queueTimeoutMs, processingStaleMs },
    1,
  )

  const expired = await sweeper.sweep(new Date())
  assert.equal(expired.length, 2)

  const [storedA] = await db.select().from(aiJobs).where(eq(aiJobs.id, jobAId))
  assert.equal(storedA.status, 'failed')
  assert.equal(storedA.errorCode, 'JOB_QUEUE_TIMEOUT')

  const [storedB] = await db.select().from(aiJobs).where(eq(aiJobs.id, jobB.id))
  assert.equal(storedB.status, 'failed')
  assert.equal(storedB.errorCode, 'JOB_PROCESSING_TIMEOUT')

  const [storedEdit] = await db.select().from(mealEdits).where(eq(mealEdits.id, editId))
  assert.equal(storedEdit.status, 'failed')
  assert.equal(storedEdit.errorCode, 'JOB_PROCESSING_TIMEOUT')
})
