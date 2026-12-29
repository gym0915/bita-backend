/**
 * [INPUT]: 使用 Hono 应用、bita_test、pg-boss 队列、额度配置与 Worker 仓储。
 * [OUTPUT]: 验证 GET /api/v1/usage、额度预占/结算/超时释放、免费版新手包与单餐微调及一键关闭、Pro 试用转正与语音软上限、差异化并发及竞态防超扣。
 * [POS]: Story 9.3 全链路单元与集成验收测试套件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { eq, inArray, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createApp } from '../app.js'
import { createDatabase } from '../db/client.js'
import { createQueue, enqueueAiJob, enqueueRecipeGenerateJob, startQueue } from '../db/queue.js'
import {
  aiJobs,
  aiUsageLedger,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  promptInvocations,
  recipes,
  refreshSessions,
  subscriptions,
  users,
} from '../db/schema.js'
import { createAccessTokens } from '../lib/jwt.js'
import { formatShanghaiPeriodKey, getShanghaiWindow, getUsageConfig } from '../lib/usage-config.js'
import { loadAiPrompts } from '../prompts/ai-prompts.js'
import { createJobRepository } from '../repositories/job-repository.js'
import { allocateNextSyncSeq } from '../repositories/sync-repository.js'
import { createWorkerJobRepository } from '../repositories/worker-job-repository.js'
import type { MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import { usageResponseSchema } from '../schemas/usage.js'
import { createAiJobWorker } from '../services/ai-job-worker.js'
import { createJobTimeoutSweeper } from '../services/job-timeout-sweeper.js'
import { createMockAiGenerator } from '../services/mock-ai-generators.js'
import { createMockRecipeGenerator } from '../services/mock-recipe-generator.js'
import { createRecipeJobWorker } from '../services/recipe-job-worker.js'
import { createMockTriageGenerator, createRecipeTriageWorker } from '../services/recipe-triage-worker.js'

process.env.NODE_ENV = 'test'

const settings = {
  devAuthEnabled: false,
  jwtSecret: randomUUID(),
  accessTokenTtl: 900,
  takeoverTokenTtl: 300,
  refreshTokenTtl: 2592000,
  userMaxActiveJobs: 5,
  recipeJobMaxAttempts: 2,
  userMaxActiveMealJobs: 10,
  mealJobMaxAttempts: 2,
  rateLimitEnabled: false,
}

type Account = { id: string; token: string }

let database: ReturnType<typeof createDatabase> | undefined
let db: ReturnType<typeof createDatabase>['db']
let boss: ReturnType<typeof createQueue> | undefined
let app: ReturnType<typeof createApp>
let accountIds: string[] = []

function getTestDatabaseUrl() {
  const url = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  return url.href
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>) {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await fn()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

before(async () => {
  const url = getTestDatabaseUrl()
  database = createDatabase(url)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })

  const queue = createQueue(url)
  boss = queue
  await startQueue(queue)
  app = createApp({
    db,
    settings,
    enqueueRecipeJob: (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload),
    enqueueAiJob: (tx, payload) => enqueueAiJob(queue, tx, payload),
  })
})

beforeEach(() => {
  accountIds = []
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
    await tx.delete(aiUsageLedger).where(inArray(aiUsageLedger.userId, accountIds))
    await tx.delete(mealEdits).where(inArray(mealEdits.userId, accountIds))
    await tx.delete(mealNutritionAnalyses).where(inArray(mealNutritionAnalyses.userId, accountIds))
    await tx.delete(meals).where(inArray(meals.userId, accountIds))
    await tx.delete(recipes).where(inArray(recipes.userId, accountIds))
    await tx.delete(mediaAssets).where(inArray(mediaAssets.userId, accountIds))
    await tx.delete(aiJobs).where(inArray(aiJobs.userId, accountIds))
    await tx.delete(subscriptions).where(inArray(subscriptions.userId, accountIds))
    await tx.delete(refreshSessions).where(inArray(refreshSessions.userId, accountIds))
    await tx.delete(users).where(inArray(users.id, accountIds))
  })
})

after(async () => {
  try {
    await boss?.stop()
  } finally {
    await database?.pool.end()
  }
})

async function createAccount(options: { createdAt?: Date } = {}): Promise<Account> {
  const [{ id }] = await db
    .insert(users)
    .values({ displayName: '额度测试账号', ...(options.createdAt ? { createdAt: options.createdAt } : {}) })
    .returning({ id: users.id })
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
  return { id, token: await createAccessTokens(settings.jwtSecret, settings.accessTokenTtl).sign(id, sessionId) }
}

async function grantProSubscription(account: Account, { isTrial = false }: { isTrial?: boolean } = {}) {
  const now = new Date()
  const [sub] = await db
    .insert(subscriptions)
    .values({
      userId: account.id,
      provider: 'apple',
      environment: 'sandbox',
      originalTransactionId: `orig-${randomUUID()}`,
      latestTransactionId: `tx-${randomUUID()}`,
      productId: isTrial ? 'com.guqinghua.bita.pro.yearly' : 'com.guqinghua.bita.pro.monthly',
      status: 'active',
      isTrial,
      autoRenewStatus: true,
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      lastSignedDate: now,
    })
    .returning()
  return sub
}

function getUsage(account: Account) {
  return app.request('/api/v1/usage', {
    headers: { Authorization: `Bearer ${account.token}` },
  })
}

function postJson(account: Account, path: string, body: unknown) {
  return app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function createAnalyzedMeal(account: Account) {
  const mealId = randomUUID()
  const snapshotId = randomUUID()
  const food = {
    emoji: null,
    quantityText: '一碗',
    estimatedGrams: 100,
    estimatedEatenGrams: 100,
    eaten: true,
    isDeleted: false,
    assumption: null,
    ingredients: [],
    residualNutrition: { proteinG: 0, fatG: 0, carbsG: 0, fiberG: 0 },
    nutritionPer100g: { proteinG: 4, fatG: 2, carbsG: 24, fiberG: 2 },
    nutrition: { energyKcal: 130, proteinG: 4, fatG: 2, carbsG: 24, fiberG: 2 },
  }
  const snapshot: MealNutritionSnapshot = {
    name: '午餐',
    foods: [
      { ...food, id: randomUUID(), name: '米饭' },
      { ...food, id: randomUUID(), name: '青菜' },
    ],
  }
  await db.transaction(async (tx) => {
    const syncSeq = await allocateNextSyncSeq(tx, account.id)
    await tx.insert(meals).values({
      id: mealId,
      userId: account.id,
      mealDate: new Date(),
      mealLocalDate: '2026-12-29',
      mealTimezone: 'Asia/Shanghai',
      sourceKind: 'image',
      title: '番茄炒蛋',

      syncSeq,
    })
    await tx.insert(mealNutritionAnalyses).values({
      id: snapshotId,
      mealId,
      userId: account.id,
      version: 1,
      formatVersion: 1,
      snapshotJson: snapshot,
      energyKcal: 144,
      proteinG: 13.3,
      fatG: 8.8,
      carbsG: 2.8,
      fiberG: 0,
    })
    await tx.update(meals).set({ currentSnapshotId: snapshotId }).where(eq(meals.id, mealId))
  })
  return { mealId, snapshotId }
}

async function createRecipeMeal(account: Account) {
  const mealId = randomUUID()
  await db.transaction(async (tx) => {
    const syncSeq = await allocateNextSyncSeq(tx, account.id)
    await tx.insert(meals).values({
      id: mealId,
      userId: account.id,
      mealDate: new Date(),
      mealLocalDate: '2026-12-29',
      mealTimezone: 'Asia/Shanghai',
      sourceKind: 'recipe',
      title: '清蒸鲈鱼',
      syncSeq,
    })
  })
  return {
    mealId,
    mealSnapshot: {
      foods: [
        {
          name: '清蒸鲈鱼',
          sourceKind: 'recipe',
          steps: [],
          ingredients: [{ id: randomUUID(), name: '鲈鱼', category: 'fish', amounts: [] }],
        },
      ],
    },
  }
}

async function createReadyPhotoAsset(account: Account) {
  const assetId = randomUUID()
  await db.insert(mediaAssets).values({
    id: assetId,
    userId: account.id,
    objectKey: `users/${account.id}/${assetId}.jpg`,
    sha256: 'a'.repeat(64),
    mimeType: 'image/jpeg',
    byteSize: 1024,
    width: 512,
    height: 512,
    purpose: 'foreground',
    status: 'ready',
  })
  return assetId
}

// =============================================================================
// 单元测试：Asia/Shanghai 自然月/日周期与额外额度配置
// =============================================================================

test('Asia/Shanghai 周期跨月跨年与额度权重配置解析准确', () => {
  const beforeMidnight = getShanghaiWindow(new Date('2026-12-31T15:59:59.999Z'))
  assert.equal(beforeMidnight.periodKey, '2026-12')
  assert.equal(beforeMidnight.dayKey, '2026-12-31')
  assert.equal(beforeMidnight.resetsAt, '2027-01-01T00:00:00+08:00')

  const afterMidnight = getShanghaiWindow(new Date('2026-12-31T16:00:00.000Z'))
  assert.equal(afterMidnight.periodKey, '2027-01')
  assert.equal(afterMidnight.dayKey, '2027-01-01')
  assert.equal(afterMidnight.resetsAt, '2027-02-01T00:00:00+08:00')
  assert.equal(formatShanghaiPeriodKey(new Date('2026-12-31T16:00:00.000Z')), '2027-01')

  const defaults = getUsageConfig({})
  assert.equal(defaults.globalDailyAiJobLimit, null)
  assert.deepEqual(defaults.weights, {
    recipe_generate: 1,
    meal_image_analysis: 1,
    recipe_nutrition: 1,
    meal_edit: 1,
    plating_recognition: 0,
    recipe_triage: 0,
  })

  const custom = getUsageConfig({
    GLOBAL_DAILY_AI_JOB_LIMIT: '500',
    AI_QUOTA_WEIGHT_RECIPE_GENERATE: '2',
  })
  assert.equal(custom.globalDailyAiJobLimit, 500)
  assert.equal(custom.weights.recipe_generate, 2)
  assert.throws(() => getUsageConfig({ GLOBAL_DAILY_AI_JOB_LIMIT: '-1' }), /额度配置无效/)
})

// =============================================================================
// 集成测试：GET /api/v1/usage 档位、新手包、试用期与开关快照
// =============================================================================

test('GET /api/v1/usage 区分新号首月新手包、次月基础额度、关闭免费 AI、Pro 试用与正式态', async () => {
  const newFree = await createAccount()
  const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
  const oldFree = await createAccount({ createdAt: oldDate })

  const newRes = await getUsage(newFree)
  assert.equal(newRes.status, 200)
  const newBody = usageResponseSchema.parse(await newRes.json())
  assert.equal(newBody.tier, 'free')
  assert.equal(newBody.isTrial, false)
  assert.equal(newBody.freeAiEnabled, true)
  assert.equal(newBody.baseLimit, 20)
  assert.equal(newBody.bonusLimit, 15)
  assert.equal(newBody.limit, 35)
  assert.equal(newBody.remaining, 35)
  assert.equal(newBody.maxActiveRecipeJobs, 1)
  assert.equal(newBody.mealEditDailyUsed, 0)
  assert.equal(newBody.mealEditDailyLimit, null)

  const oldBody = usageResponseSchema.parse(await (await getUsage(oldFree)).json())
  assert.equal(oldBody.baseLimit, 20)
  assert.equal(oldBody.bonusLimit, 0)
  assert.equal(oldBody.limit, 20)
  assert.equal(oldBody.remaining, 20)

  await withEnv({ FREE_AI_ENABLED: 'false' }, async () => {
    const disabledBody = usageResponseSchema.parse(await (await getUsage(newFree)).json())
    assert.equal(disabledBody.freeAiEnabled, false)
    assert.equal(disabledBody.baseLimit, 0)
    assert.equal(disabledBody.bonusLimit, 0)
    assert.equal(disabledBody.limit, 0)
    assert.equal(disabledBody.remaining, 0)
  })

  const sub = await grantProSubscription(oldFree, { isTrial: true })
  const trialBody = usageResponseSchema.parse(await (await getUsage(oldFree)).json())
  assert.equal(trialBody.tier, 'pro')
  assert.equal(trialBody.isTrial, true)
  assert.equal(trialBody.baseLimit, 40)
  assert.equal(trialBody.bonusLimit, 0)
  assert.equal(trialBody.limit, 40)
  assert.equal(trialBody.maxActiveRecipeJobs, 5)
  assert.equal(trialBody.mealEditDailyLimit, 30)

  await db.update(subscriptions).set({ isTrial: false }).where(eq(subscriptions.id, sub.id))
  const paidBody = usageResponseSchema.parse(await (await getUsage(oldFree)).json())
  assert.equal(paidBody.tier, 'pro')
  assert.equal(paidBody.isTrial, false)
  assert.equal(paidBody.limit, 300)
})

// =============================================================================
// 集成测试：预占 → 重试不重复扣 → 成功结算 / 失败释放 / 超时释放
// =============================================================================

test('任务提交预占、幂等重发不重扣、Worker 重试保持预占、成功结算、失败与超时自动释放', async () => {
  const user = await createAccount()
  const workerRepo = createWorkerJobRepository(db)
  const clientRequestId = randomUUID()

  // 1. 首次提交预占 1 单位，幂等重发不重复扣
  const firstRes = await postJson(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '宫保鸡丁',
    clientRequestId,
  })
  assert.equal(firstRes.status, 202)
  const { job } = (await firstRes.json()) as { job: { id: string } }

  const dupRes = await postJson(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '宫保鸡丁',
    clientRequestId,
  })
  assert.equal(dupRes.status, 200)

  const afterReserve = usageResponseSchema.parse(await (await getUsage(user)).json())
  assert.equal(afterReserve.reserved, 1)
  assert.equal(afterReserve.used, 0)
  assert.equal(afterReserve.remaining, 34)
  assert.equal(afterReserve.activeRecipeJobs, 1)

  // 2. Worker 首次可重试失败，账本仍保持 reserved
  let failOnce = true
  const mockRecipe = createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: false })
  const recipeWorker = createRecipeJobWorker(workerRepo, async (ctx) => {
    if (failOnce) {
      failOnce = false
      throw new Error('transient network error')
    }
    return mockRecipe(ctx)
  })
  await assert.rejects(recipeWorker.processJob(job.id), /AI_UPSTREAM_ERROR/)
  const [ledgerMid] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, job.id))
  assert.equal(ledgerMid.status, 'reserved')

  // 3. 第二次重试成功，同事务结算为 settled
  await recipeWorker.processJob(job.id)
  const [ledgerSettled] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, job.id))
  assert.equal(ledgerSettled.status, 'settled')
  assert.ok(ledgerSettled.settledAt)

  const afterSettle = usageResponseSchema.parse(await (await getUsage(user)).json())
  assert.equal(afterSettle.used, 1)
  assert.equal(afterSettle.reserved, 0)
  assert.equal(afterSettle.remaining, 34)
  assert.equal(afterSettle.activeRecipeJobs, 0)

  // 4. 最终失败自动释放，remaining 恢复
  const failRes = await postJson(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '失败测试 [MOCK_FAIL]',
    clientRequestId: randomUUID(),
  })
  assert.equal(failRes.status, 202)
  const failJobId = ((await failRes.json()) as { job: { id: string } }).job.id
  const failingWorker = createRecipeJobWorker(
    workerRepo,
    createMockRecipeGenerator({ delayMs: 0, mockFailEnabled: true }),
  )
  await assert.rejects(failingWorker.processJob(failJobId))
  await assert.rejects(failingWorker.processJob(failJobId))
  const [ledgerFailed] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, failJobId))
  assert.equal(ledgerFailed.status, 'released')
  assert.equal(ledgerFailed.releaseReason, 'job_failed')

  const afterFail = usageResponseSchema.parse(await (await getUsage(user)).json())
  assert.equal(afterFail.used, 1)
  assert.equal(afterFail.reserved, 0)
  assert.equal(afterFail.remaining, 34)

  // 5. 排队超时（queue_timeout）与僵尸处理超时（zombie_recovered）均释放账本
  const timeoutRes = await postJson(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '超时测试',
    clientRequestId: randomUUID(),
  })
  assert.equal(timeoutRes.status, 202)
  const timeoutJobId = ((await timeoutRes.json()) as { job: { id: string } }).job.id
  await db
    .update(aiJobs)
    .set({ createdAt: new Date(Date.now() - 300_000) })
    .where(eq(aiJobs.id, timeoutJobId))
  assert.ok(boss)
  const queue = boss
  const sweeper = createJobTimeoutSweeper(
    createJobRepository(db, (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload)),
    { queueTimeoutMs: 60_000, processingStaleMs: 120_000 },
  )
  await sweeper.expireUser(user.id)
  const [ledgerTimeout] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, timeoutJobId))
  assert.equal(ledgerTimeout.status, 'released')
  assert.equal(ledgerTimeout.releaseReason, 'queue_timeout')

  const zombieRes = await postJson(user, '/api/v1/jobs/recipe-generate', {
    sourceText: '僵尸测试',
    clientRequestId: randomUUID(),
  })
  assert.equal(zombieRes.status, 202)
  const zombieJobId = ((await zombieRes.json()) as { job: { id: string } }).job.id
  await db
    .update(aiJobs)
    .set({ status: 'processing', startedAt: new Date(Date.now() - 300_000) })
    .where(eq(aiJobs.id, zombieJobId))
  await sweeper.expireUser(user.id)
  const [ledgerZombie] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, zombieJobId))
  assert.equal(ledgerZombie.status, 'released')
  assert.equal(ledgerZombie.releaseReason, 'zombie_recovered')

  const finalUsage = usageResponseSchema.parse(await (await getUsage(user)).json())
  assert.equal(finalUsage.used, 1)
  assert.equal(finalUsage.reserved, 0)
  assert.equal(finalUsage.remaining, 34)
})

// =============================================================================
// 集成测试：免费单餐微调减免与释放恢复、灶单按道计次、摆盘 0 消耗与一键关闭免费 AI
// =============================================================================

test('免费单餐首次微调 0 单位、失败释放不占名额、二次扣 1、灶单按道计次、摆盘恒 0 及关闭免费 AI', async () => {
  const freeUser = await createAccount()
  const proUser = await createAccount()
  await grantProSubscription(proUser, { isTrial: false })

  const { mealId, snapshotId } = await createAnalyzedMeal(freeUser)
  const workerRepo = createWorkerJobRepository(db)
  const prompts = await loadAiPrompts()

  // 1. 免费用户同一食记第 1 次 meal_edit 记 0 单位
  const edit1Res = await postJson(freeUser, '/api/v1/jobs/meal-edit', {
    mealId,
    baseSnapshotId: snapshotId,
    message: '少吃了一半',
    clientRequestId: randomUUID(),
  })
  assert.equal(edit1Res.status, 202)
  const edit1Id = ((await edit1Res.json()) as { job: { id: string } }).job.id
  const [edit1Ledger] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, edit1Id))
  assert.equal(edit1Ledger.units, 0)
  assert.equal(edit1Ledger.tier, 'free')

  // 若首次微调失败释放，不占用该食记免费微调名额
  await workerRepo.markMealJobFailed(
    { jobId: edit1Id, userId: freeUser.id, attemptNumber: 0, jobType: 'meal_edit' },
    { errorCode: 'AI_UPSTREAM_ERROR', errorMessage: '失败' },
  )
  await db.update(aiJobs).set({ status: 'processing', attemptCount: 1 }).where(eq(aiJobs.id, edit1Id))
  await workerRepo.markMealJobFailed(
    { jobId: edit1Id, userId: freeUser.id, attemptNumber: 1, jobType: 'meal_edit' },
    { errorCode: 'AI_UPSTREAM_ERROR', errorMessage: '失败' },
  )
  const [edit1Released] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, edit1Id))
  assert.equal(edit1Released.status, 'released')

  // 重新发起第 1 次有效微调仍享受 0 单位，并成功结算
  const edit1RetryRes = await postJson(freeUser, '/api/v1/jobs/meal-edit', {
    mealId,
    baseSnapshotId: snapshotId,
    message: '少吃了一半',
    clientRequestId: randomUUID(),
  })
  assert.equal(edit1RetryRes.status, 202)
  const edit1RetryId = ((await edit1RetryRes.json()) as { job: { id: string } }).job.id
  const [edit1RetryLedger] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, edit1RetryId))
  assert.equal(edit1RetryLedger.units, 0)

  const mealWorker = createAiJobWorker(
    workerRepo,
    createMockAiGenerator({ delayMs: 0, mockFailEnabled: false }),
    prompts,
  )
  await mealWorker.processJob(edit1RetryId, 'meal_edit', 1)
  const [mealAfterEdit1] = await db
    .select({ currentSnapshotId: meals.currentSnapshotId })
    .from(meals)
    .where(eq(meals.id, mealId))
  assert.ok(mealAfterEdit1.currentSnapshotId)

  // 同一食记第 2 次 meal_edit 扣 1 单位
  const edit2Res = await postJson(freeUser, '/api/v1/jobs/meal-edit', {
    mealId,
    baseSnapshotId: mealAfterEdit1.currentSnapshotId,
    message: '再加一点油',
    clientRequestId: randomUUID(),
  })
  assert.equal(edit2Res.status, 202)
  const edit2Id = ((await edit2Res.json()) as { job: { id: string } }).job.id
  const [edit2Ledger] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, edit2Id))
  assert.equal(edit2Ledger.units, 1)
  assert.equal(edit2Ledger.tier, 'free')

  // 2. 灶单 3 道菜发起 3 条 recipe_nutrition，严格按道预占 3 单位
  for (let i = 0; i < 3; i += 1) {
    const dish = await createRecipeMeal(freeUser)
    const nutritionRes = await postJson(freeUser, '/api/v1/jobs/recipe-nutrition', {
      ...dish,
      clientRequestId: randomUUID(),
    })
    assert.equal(nutritionRes.status, 202)
  }
  const usageAfterDishes = usageResponseSchema.parse(await (await getUsage(freeUser)).json())
  assert.equal(usageAfterDishes.reserved, 4) // 1 (edit2) + 3 (recipe_nutrition)

  // 3. FREE_AI_ENABLED=false 时免费用户提交任意计费 AI 返回 402 FREE_AI_DISABLED，摆盘与 Pro 不受影响
  const photoAssetId = await createReadyPhotoAsset(freeUser)
  const extraDish = await createRecipeMeal(freeUser)
  await withEnv({ FREE_AI_ENABLED: 'false' }, async () => {
    for (const [path, body] of [
      ['/api/v1/jobs/recipe-generate', { sourceText: '青椒肉丝', clientRequestId: randomUUID() }],
      ['/api/v1/jobs/recipe-triage', { sourceText: '青椒肉丝', clientRequestId: randomUUID() }],
      ['/api/v1/jobs/recipe-nutrition', { ...extraDish, clientRequestId: randomUUID() }],
    ] as const) {
      const blocked = await postJson(freeUser, path, body)
      assert.equal(blocked.status, 402)
      assert.deepEqual(await blocked.json(), {
        code: 'FREE_AI_DISABLED',
        message: '当前 AI 功能仅限 Pro 会员使用，升级即可开启 7 天免费试用',
        tier: 'free',
        upgradeRequired: true,
      })
    }

    // plating_recognition 恒定 0 单位，不受 FREE_AI_ENABLED=false 拦截
    const platingRes = await postJson(freeUser, '/api/v1/jobs/plating-recognition', {
      targetType: 'meal',
      targetId: mealId,
      imageAssetId: photoAssetId,
      clientRequestId: randomUUID(),
    })
    assert.equal(platingRes.status, 202)
    const platingId = ((await platingRes.json()) as { job: { id: string } }).job.id
    const [platingLedger] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, platingId))
    assert.equal(platingLedger.units, 0)

    // Pro 用户不受 FREE_AI_ENABLED=false 影响
    const proRes = await postJson(proUser, '/api/v1/jobs/recipe-generate', {
      sourceText: '黑椒牛柳',
      clientRequestId: randomUUID(),
    })
    assert.equal(proRes.status, 202)
  })
})

// =============================================================================
// 集成测试：Pro 试用期 40 限额 → 转正式 300 解锁 + Pro 语音日软上限
// =============================================================================

test('Pro 试用期独立限额转正式态立即解锁，Pro 语音修改不扣月池且独立校验自然日软上限', async () => {
  const user = await createAccount()
  const sub = await grantProSubscription(user, { isTrial: true })

  await withEnv(
    { PRO_TRIAL_AI_QUOTA: '2', PRO_MONTHLY_AI_QUOTA: '300', PRO_DAILY_MEAL_EDIT_SOFT_LIMIT: '2' },
    async () => {
      // 试用期仅允许 2 次
      for (let i = 0; i < 2; i += 1) {
        const res = await postJson(user, '/api/v1/jobs/recipe-generate', {
          sourceText: `试用食谱 ${i}`,
          clientRequestId: randomUUID(),
        })
        assert.equal(res.status, 202)
      }

      const trialBlocked = await postJson(user, '/api/v1/jobs/recipe-generate', {
        sourceText: '超出试用额度',
        clientRequestId: randomUUID(),
      })
      assert.equal(trialBlocked.status, 402)
      const trialErr = (await trialBlocked.json()) as Record<string, unknown>
      assert.equal(trialErr.code, 'QUOTA_EXCEEDED')
      assert.equal(trialErr.tier, 'pro')
      assert.equal(trialErr.isTrial, true)
      assert.equal(trialErr.limit, 2)
      assert.equal(trialErr.reserved, 2)
      assert.equal(trialErr.upgradeRequired, false)
      assert.match(String(trialErr.message), /300/)

      // 转为正式付费后同月立即解锁 300 次
      await db.update(subscriptions).set({ isTrial: false }).where(eq(subscriptions.id, sub.id))
      const unlocked = await postJson(user, '/api/v1/jobs/recipe-generate', {
        sourceText: '转正后第 3 道',
        clientRequestId: randomUUID(),
      })
      assert.equal(unlocked.status, 202)

      // 先写入一条同日 free tier 的 meal_edit，验证不会计入 Pro 日软上限
      const { mealId: meal1, snapshotId: snap1 } = await createAnalyzedMeal(user)
      const { mealId: meal2, snapshotId: snap2 } = await createAnalyzedMeal(user)
      const { mealId: meal3, snapshotId: snap3 } = await createAnalyzedMeal(user)
      const { periodKey, dayKey } = getShanghaiWindow()
      const [seedFreeJob] = await db
        .insert(aiJobs)
        .values({
          userId: user.id,
          jobType: 'meal_edit',
          status: 'succeeded',
          clientRequestId: randomUUID(),
          inputPayload: { mealId: meal1, baseSnapshotId: snap1, message: '旧免费记录', followUp: null },
        })
        .returning()
      await db.insert(aiUsageLedger).values({
        userId: user.id,
        jobId: seedFreeJob.id,
        jobType: 'meal_edit',
        targetMealId: meal1,
        periodKey,
        dayKey,
        units: 0,
        status: 'settled',
        tier: 'free',
      })

      // Pro 语音修改不消耗月池（reserved 仍为 3），允许 2 次后第 3 次返回 429 PRO_MEAL_EDIT_DAILY_LIMIT
      for (const [mId, sId] of [
        [meal1, snap1],
        [meal2, snap2],
      ] as const) {
        const editRes = await postJson(user, '/api/v1/jobs/meal-edit', {
          mealId: mId,
          baseSnapshotId: sId,
          message: '调整分量',
          clientRequestId: randomUUID(),
        })
        assert.equal(editRes.status, 202)
      }

      const usageBeforeLimit = usageResponseSchema.parse(await (await getUsage(user)).json())
      assert.equal(usageBeforeLimit.reserved, 3)
      assert.equal(usageBeforeLimit.mealEditDailyUsed, 2)
      assert.equal(usageBeforeLimit.mealEditDailyLimit, 2)

      const softBlocked = await postJson(user, '/api/v1/jobs/meal-edit', {
        mealId: meal3,
        baseSnapshotId: snap3,
        message: '第 3 次调整',
        clientRequestId: randomUUID(),
      })
      assert.equal(softBlocked.status, 429)
      assert.deepEqual(await softBlocked.json(), {
        code: 'PRO_MEAL_EDIT_DAILY_LIMIT',
        message: '今日语音调整已达合理使用上限，明日 0 点恢复',
        usedToday: 2,
        dailyLimit: 2,
        upgradeRequired: false,
      })
    },
  )
})

// =============================================================================
// 集成测试：差异化并发、竞态防超扣、分诊批量预占与全局日预算护栏
// =============================================================================

test('免费 1 并发 / Pro 5 并发、高并发防超扣、分诊批量预占与全局每日预算护栏', async () => {
  // 1. 免费用户并发发起 5 次入谱：仅 1 次放行，其余 4 次 429 FREE_CONCURRENCY_LIMIT
  const freeUser = await createAccount()
  const freeBurst = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      postJson(freeUser, '/api/v1/jobs/recipe-generate', {
        sourceText: `免费并发 ${i}`,
        clientRequestId: randomUUID(),
      }),
    ),
  )
  assert.equal(freeBurst.filter((r) => r.status === 202).length, 1)
  const freeRejected = freeBurst.filter((r) => r.status !== 202)
  assert.equal(freeRejected.length, 4)
  for (const res of freeRejected) {
    assert.equal(res.status, 429)
    const body = (await res.json()) as { code: string; upgradeRequired: boolean }
    assert.equal(body.code, 'FREE_CONCURRENCY_LIMIT')
    assert.equal(body.upgradeRequired, true)
  }

  // 2. Pro 用户并发发起 8 次入谱：仅 5 次放行，其余 3 次 429 SUBSCRIBER_CONCURRENCY_LIMIT
  const proUser = await createAccount()
  await grantProSubscription(proUser, { isTrial: false })
  const proBurst = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      postJson(proUser, '/api/v1/jobs/recipe-generate', {
        sourceText: `Pro 并发 ${i}`,
        clientRequestId: randomUUID(),
      }),
    ),
  )
  assert.equal(proBurst.filter((r) => r.status === 202).length, 5)
  const proRejected = proBurst.filter((r) => r.status !== 202)
  assert.equal(proRejected.length, 3)
  for (const res of proRejected) {
    assert.equal(res.status, 429)
    const body = (await res.json()) as { code: string; upgradeRequired: boolean }
    assert.equal(body.code, 'SUBSCRIBER_CONCURRENCY_LIMIT')
    assert.equal(body.upgradeRequired, false)
  }

  // 3. 额度竞态防超扣：剩余 2 额度并发发起 5 次请求，仅 2 次成功、3 次 402 QUOTA_EXCEEDED
  const raceUser = await createAccount()
  await grantProSubscription(raceUser, { isTrial: false })
  await withEnv({ PRO_MONTHLY_AI_QUOTA: '2' }, async () => {
    const raceBurst = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        postJson(raceUser, '/api/v1/jobs/recipe-generate', {
          sourceText: `竞态 ${i}`,
          clientRequestId: randomUUID(),
        }),
      ),
    )
    assert.equal(raceBurst.filter((r) => r.status === 202).length, 2)
    for (const res of raceBurst.filter((r) => r.status !== 202)) {
      assert.equal(res.status, 402)
      const body = (await res.json()) as { code: string; upgradeRequired: boolean }
      assert.equal(body.code, 'QUOTA_EXCEEDED')
      assert.equal(body.upgradeRequired, false)
    }
    const usage = usageResponseSchema.parse(await (await getUsage(raceUser)).json())
    assert.equal(usage.reserved, 2)
    assert.equal(usage.remaining, 0)
  })

  // 4. 分诊单菜自动派发预占 1 单位；多菜确认按勾选数量原子校验额度
  const triageUser = await createAccount()
  await grantProSubscription(triageUser, { isTrial: false })
  assert.ok(boss)
  const queue = boss
  const triageWorker = createRecipeTriageWorker(
    db,
    createWorkerJobRepository(db),
    (tx, payload) => enqueueRecipeGenerateJob(queue, tx, payload),
    createMockTriageGenerator(),
  )
  await withEnv({ PRO_MONTHLY_AI_QUOTA: '2' }, async () => {
    // 单菜分诊自动派发子任务并预占 1 单位
    const singleRes = await postJson(triageUser, '/api/v1/jobs/recipe-triage', {
      sourceText: '番茄炒蛋做法',
      clientRequestId: randomUUID(),
    })
    assert.equal(singleRes.status, 202)
    const singleId = ((await singleRes.json()) as { job: { id: string } }).job.id
    await triageWorker.processJob(singleId, 1)
    const [singleRow] = await db.select().from(aiJobs).where(eq(aiJobs.id, singleId))
    const autoChildId = (singleRow.resultPayload as { autoDispatchedJobId: string }).autoDispatchedJobId
    assert.ok(autoChildId)
    const [childLedger] = await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.jobId, autoChildId))
    assert.equal(childLedger.status, 'reserved')
    assert.equal(childLedger.units, 1)

    // 剩余 1 单位，多菜分诊勾选 2 道菜应返回 402 QUOTA_EXCEEDED 且不派发任何子任务
    const multiRes = await postJson(triageUser, '/api/v1/jobs/recipe-triage', {
      sourceText: '两道菜合集',
      clientRequestId: randomUUID(),
    })
    assert.equal(multiRes.status, 202)
    const multiId = ((await multiRes.json()) as { job: { id: string } }).job.id
    await triageWorker.processJob(multiId, 1)

    const overQuotaConfirm = await postJson(triageUser, `/api/v1/jobs/recipe-triage/${multiId}/confirm`, {
      clientRequestId: randomUUID(),
      selections: [{ candidateId: 'cand_1' }, { candidateId: 'cand_2' }],
    })
    assert.equal(overQuotaConfirm.status, 402)
    assert.equal(((await overQuotaConfirm.json()) as { code: string }).code, 'QUOTA_EXCEEDED')
    const childrenAfterReject = await db.select().from(aiJobs).where(eq(aiJobs.parentJobId, multiId))
    assert.equal(childrenAfterReject.length, 0)

    // 仅勾选 1 道菜时放行并预占最后 1 单位
    const okConfirm = await postJson(triageUser, `/api/v1/jobs/recipe-triage/${multiId}/confirm`, {
      clientRequestId: randomUUID(),
      selections: [{ candidateId: 'cand_1' }],
    })
    assert.equal(okConfirm.status, 202)
    const usage = usageResponseSchema.parse(await (await getUsage(triageUser)).json())
    assert.equal(usage.reserved, 2)
    assert.equal(usage.remaining, 0)
  })

  // 5. 全局每日安全预算护栏（GLOBAL_DAILY_AI_JOB_LIMIT）返回 503 AI_DAILY_BUDGET_EXCEEDED
  const budgetUser = await createAccount()
  const [seedJob] = await db
    .insert(aiJobs)
    .values({
      userId: budgetUser.id,
      jobType: 'recipe_generate',
      status: 'succeeded',
      clientRequestId: randomUUID(),
      inputPayload: { sourceText: '预算探针' },
    })
    .returning()
  await db.insert(promptInvocations).values({
    jobId: seedJob.id,
    userId: budgetUser.id,
    jobType: 'recipe_generate',
    attemptNumber: 1,
    provider: 'mock',
    model: 'mock',
    promptVersion: 'v1',
    status: 'succeeded',
    latencyMs: 10,
  })
  await withEnv({ GLOBAL_DAILY_AI_JOB_LIMIT: '1' }, async () => {
    const blocked = await postJson(budgetUser, '/api/v1/jobs/recipe-generate', {
      sourceText: '触发全局日预算',
      clientRequestId: randomUUID(),
    })
    assert.equal(blocked.status, 503)
    assert.equal(((await blocked.json()) as { code: string }).code, 'AI_DAILY_BUDGET_EXCEEDED')
  })
})
