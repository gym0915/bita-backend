/**
 * [INPUT]: 使用 bita_test 数据库、注销清理 Worker、模拟对象存储与计时器。
 * [OUTPUT]: 验证租约接管、外键环全量表清理、活动券匿名归档与显式物理删除、跨账号隔离、媒体分批物理删除幂等重试、退避上限失败告警及周期轮询优雅停机。
 * [POS]: Story 8.2 & 11.4 账号注销异步清理 Worker 单元与集成测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import {
  accountDeletionJobs,
  aiJobs,
  aiUsageLedger,
  campaignIdentityClaims,
  marketingCampaigns,
  mealEdits,
  mealNutritionAnalyses,
  meals,
  mediaAssets,
  mediaReferences,
  promptInvocations,
  pushOutbox,
  recipes,
  refreshSessions,
  rotatedRefreshTokens,
  sessionTakeovers,
  syncMutations,
  userDevices,
  userIdentities,
  users,
  userVouchers,
} from '../db/schema.js'
import type { MealNutritionSnapshot } from '../schemas/meal-nutrition.js'
import type { RecipeContent } from '../schemas/recipe.js'
import {
  ACCOUNT_DELETION_MAX_ATTEMPTS,
  getAccountDeletionRetryDelayMs,
  runAccountDeletionBatch,
  startAccountDeletionWorker,
} from './account-deletion-worker.js'

const sampleRecipeContent: RecipeContent = {
  id: '',
  name: '番茄炒蛋',
  servings: { stated: '2人份', estimated_people: 2 },
  ingredients: [
    {
      name: '鸡蛋',
      category: 'eggs',
      role: 'main',
      emoji: '🥚',
      is_estimated: false,
      substitutes: [],
      uses: [{ at: '翻炒', anchor: null, quantity_value: 2, quantity_modifier: null, unit: '个' }],
    },
  ],
  preparation: [],
  steps: [{ order: 1, step: '翻炒', details: '下锅翻炒至熟。', highlights: [], timers: [], tips: [] }],
  tips: [],
  time: {
    stated: null,
    prep_active_minutes: 5,
    prep_wait_minutes: 0,
    steps_active_minutes: 5,
    steps_wait_minutes: 0,
    basis: '估算',
  },
  equipment: [],
  tools: [],
  cuisine_tags: [],
  category: 'eggs_legumes',
  emoji: '🍳',
  season: [],
  cooking_methods: ['saute'],
  difficulty: '简单',
  flavor: { taste: '咸鲜', mouthfeel: '滑嫩' },
}

const sampleNutritionSnapshot: MealNutritionSnapshot = {
  name: '番茄炒蛋',
  foods: [],
}

let database: ReturnType<typeof createDatabase> | undefined
let db: ReturnType<typeof createDatabase>['db']
const trackedUserIds = new Set<string>()
const trackedCampaignIds = new Set<string>()

function trackUser(userId: string) {
  trackedUserIds.add(userId)
  return userId
}

function trackCampaign(campaignId: string) {
  trackedCampaignIds.add(campaignId)
  return campaignId
}

function makeSha256(seed: string) {
  return seed.repeat(64).slice(0, 64)
}

async function seedFullAccountData(options: {
  status: 'active' | 'deleting'
  displayName: string
  pushTokenChar: string
  shaSeed1: string
  shaSeed2: string
  now: Date
}) {
  const userId = trackUser(randomUUID())
  const sessionId = randomUUID()
  const parentJobId = randomUUID()
  const childJobId = randomUUID()
  const retryJobId = randomUUID()
  const recipeId = randomUUID()
  const mealId = randomUUID()
  const snapshot1Id = randomUUID()
  const snapshot2Id = randomUUID()
  const asset1Id = randomUUID()
  const asset2Id = randomUUID()
  const objectKey1 = `users/${userId}/media/${asset1Id}.jpg`
  const objectKey2 = `users/${userId}/media/${asset2Id}.jpg`

  await db.insert(users).values({
    id: userId,
    displayName: options.displayName,
    status: options.status,
    deletedAt: options.status === 'deleting' ? options.now : null,
  })

  await db.insert(userIdentities).values({
    userId,
    provider: 'apple',
    providerSubject: `apple-sub-${userId}`,
    email: `${userId}@privaterelay.appleid.com`,
    emailVerified: true,
    isPrivateEmail: true,
  })

  await db.insert(refreshSessions).values({
    id: sessionId,
    userId,
    installationId: `install-${userId}`,
    refreshTokenHash: `refresh-hash-${userId}`,
    expiresAt: new Date(options.now.getTime() + 86_400_000),
  })

  await db.insert(rotatedRefreshTokens).values({
    tokenHash: `rotated-hash-${userId}`,
    sessionId,
    rotatedAt: options.now,
  })

  await db.insert(sessionTakeovers).values({
    userId,
    installationId: `install-takeover-${userId}`,
    targetSessionId: sessionId,
    expectedSessionVersion: 1,
    tokenHash: `takeover-hash-${userId}`,
    expiresAt: new Date(options.now.getTime() + 300_000),
  })

  await db.insert(userDevices).values({
    userId,
    sessionId,
    installationId: `install-${userId}`,
    platform: 'ios',
    apnsEnvironment: 'sandbox',
    bundleId: 'com.guqinghua.bita',
    pushToken: options.pushTokenChar.repeat(64),
    enabled: options.status === 'active',
    disabledReason: options.status === 'deleting' ? 'account_deleted' : null,
    disabledAt: options.status === 'deleting' ? options.now : null,
  })

  await db.insert(aiJobs).values({
    id: parentJobId,
    userId,
    jobType: 'recipe_triage',
    status: 'succeeded',
    clientRequestId: randomUUID(),
    inputPayload: { sourceText: '番茄炒蛋' },
  })

  await db.insert(aiJobs).values({
    id: childJobId,
    userId,
    jobType: 'recipe_generate',
    status: 'succeeded',
    clientRequestId: randomUUID(),
    parentJobId,
    parentCandidateId: 'cand-1',
    inputPayload: { sourceText: '番茄炒蛋' },
  })

  await db.insert(aiJobs).values({
    id: retryJobId,
    userId,
    jobType: 'recipe_generate',
    status: 'failed',
    clientRequestId: randomUUID(),
    retryOfJobId: childJobId,
    inputPayload: { sourceText: '番茄炒蛋' },
  })

  await db.insert(recipes).values({
    id: recipeId,
    userId,
    sourceJobId: childJobId,
    title: '番茄炒蛋',
    contentJson: sampleRecipeContent,
    syncSeq: 1,
  })

  // 建立 ai_jobs <-> recipes 双向引用
  await db.update(aiJobs).set({ resultRecipeId: recipeId }).where(eq(aiJobs.id, childJobId))

  await db.insert(promptInvocations).values({
    jobId: childJobId,
    userId,
    jobType: 'recipe_generate',
    attemptNumber: 1,
    provider: 'mock',
    model: 'mock-model',
    promptVersion: 'v1',
    status: 'succeeded',
    latencyMs: 120,
  })

  await db.insert(pushOutbox).values({
    userId,
    jobId: childJobId,
    eventType: 'recipe_generate_succeeded',
    targetEntityType: 'recipe',
    targetEntityId: recipeId,
    payloadJson: {
      title: '食谱已整理完成',
      body: '点击查看',
      route: { entityType: 'recipe', entityId: recipeId, jobId: childJobId },
    },
    status: options.status === 'deleting' ? 'skipped' : 'pending',
  })

  await db.insert(meals).values({
    id: mealId,
    userId,
    mealDate: options.now,
    mealLocalDate: '2026-12-21',
    mealTimezone: 'Asia/Shanghai',
    sourceKind: 'image',
    title: '午餐',
    syncSeq: 2,
  })

  await db.insert(mealNutritionAnalyses).values({
    id: snapshot1Id,
    mealId,
    userId,
    version: 1,
    snapshotJson: sampleNutritionSnapshot,
  })

  // 建立 meal_nutrition_analyses 自引用链与 meals <-> meal_nutrition_analyses 循环外键
  await db.insert(mealNutritionAnalyses).values({
    id: snapshot2Id,
    mealId,
    userId,
    version: 2,
    previousSnapshotId: snapshot1Id,
    snapshotJson: sampleNutritionSnapshot,
  })

  await db.update(meals).set({ currentSnapshotId: snapshot2Id }).where(eq(meals.id, mealId))

  await db.insert(mealEdits).values({
    mealId,
    userId,
    sourceJobId: childJobId,
    instructionText: '少放一点油',
    status: 'succeeded',
    baseSnapshotId: snapshot1Id,
    resultSnapshotId: snapshot2Id,
  })

  await db.insert(syncMutations).values({
    userId,
    clientMutationId: randomUUID(),
    entityType: 'recipe',
    entityId: recipeId,
    operation: 'upsert',
    resultingRevision: 1,
    resultingSyncSeq: 1,
  })

  await db.insert(mediaAssets).values([
    {
      id: asset1Id,
      userId,
      objectKey: objectKey1,
      sha256: makeSha256(options.shaSeed1),
      mimeType: 'image/jpeg',
      byteSize: 1024,
      width: 640,
      height: 480,
      purpose: 'display',
      status: 'ready',
      verifiedAt: options.now,
    },
    {
      id: asset2Id,
      userId,
      objectKey: objectKey2,
      sha256: makeSha256(options.shaSeed2),
      mimeType: 'image/jpeg',
      byteSize: 2048,
      width: 800,
      height: 600,
      purpose: 'original',
      status: 'pending',
    },
  ])

  await db.insert(mediaReferences).values({
    userId,
    mediaAssetId: asset1Id,
    entityType: 'meal',
    entityId: mealId,
    role: 'display',
  })

  return {
    userId,
    sessionId,
    recipeId,
    mealId,
    asset1Id,
    asset2Id,
    objectKey1,
    objectKey2,
  }
}

async function createDeletionJob(userId: string, now: Date) {
  const [job] = await db
    .insert(accountDeletionJobs)
    .values({
      userId,
      provider: 'apple',
      status: 'cleaning_data',
      appleRevokeStatus: 'succeeded',
      statusTokenHash: `status-hash-${randomUUID()}`,
      statusTokenExpiresAt: new Date(now.getTime() + 900_000),
      nextAttemptAt: now,
      requestedAt: now,
      updatedAt: now,
    })
    .returning()
  return job
}

before(async () => {
  const baseUrl = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (baseUrl?.pathname !== '/bita_test') throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  database = createDatabase(baseUrl.toString())
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: 'drizzle' })
})

afterEach(async () => {
  if (!db) return
  if (trackedUserIds.size > 0) {
    const ids = [...trackedUserIds]
    await db.transaction(async (tx) => {
      await tx.update(meals).set({ currentSnapshotId: null }).where(inArray(meals.userId, ids))
      await tx
        .update(mealNutritionAnalyses)
        .set({ previousSnapshotId: null })
        .where(inArray(mealNutritionAnalyses.userId, ids))
      await tx.update(aiJobs).set({ parentJobId: null, retryOfJobId: null }).where(inArray(aiJobs.userId, ids))

      await tx.delete(pushOutbox).where(inArray(pushOutbox.userId, ids))
      await tx.delete(promptInvocations).where(inArray(promptInvocations.userId, ids))
      await tx.delete(mealEdits).where(inArray(mealEdits.userId, ids))
      await tx.delete(mealNutritionAnalyses).where(inArray(mealNutritionAnalyses.userId, ids))
      await tx.delete(meals).where(inArray(meals.userId, ids))
      await tx.delete(recipes).where(inArray(recipes.userId, ids))
      await tx.delete(aiUsageLedger).where(inArray(aiUsageLedger.userId, ids))
      await tx.delete(userVouchers).where(inArray(userVouchers.userId, ids))
      await tx.delete(aiJobs).where(inArray(aiJobs.userId, ids))
      await tx.delete(syncMutations).where(inArray(syncMutations.userId, ids))
      await tx.delete(mediaReferences).where(inArray(mediaReferences.userId, ids))
      await tx.delete(mediaAssets).where(inArray(mediaAssets.userId, ids))
      await tx.delete(userDevices).where(inArray(userDevices.userId, ids))
      await tx.delete(sessionTakeovers).where(inArray(sessionTakeovers.userId, ids))
      await tx.delete(refreshSessions).where(inArray(refreshSessions.userId, ids))
      await tx.delete(userIdentities).where(inArray(userIdentities.userId, ids))
      await tx.delete(accountDeletionJobs).where(inArray(accountDeletionJobs.userId, ids))
      await tx.delete(users).where(inArray(users.id, ids))
    })
    trackedUserIds.clear()
  }
  if (trackedCampaignIds.size > 0) {
    const cIds = [...trackedCampaignIds]
    await db.transaction(async (tx) => {
      await tx.delete(userVouchers).where(inArray(userVouchers.campaignId, cIds))
      await tx.delete(campaignIdentityClaims).where(inArray(campaignIdentityClaims.campaignId, cIds))
      await tx.delete(marketingCampaigns).where(inArray(marketingCampaigns.id, cIds))
    })
    trackedCampaignIds.clear()
  }
})

after(async () => {
  await database?.pool.end()
})

test('退避延迟曲线符合规格', () => {
  assert.equal(getAccountDeletionRetryDelayMs(1), 10_000)
  assert.equal(getAccountDeletionRetryDelayMs(2), 30_000)
  assert.equal(getAccountDeletionRetryDelayMs(3), 120_000)
  assert.equal(getAccountDeletionRetryDelayMs(4), 300_000)
  assert.equal(getAccountDeletionRetryDelayMs(5), 600_000)
  assert.equal(getAccountDeletionRetryDelayMs(9), 600_000)
})

test('周期调度按 setTimeout 串行执行、吞掉单次异常并支持 AbortSignal 优雅停机', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let releaseFirstRun: () => void = () => {}
  const firstRunGate = new Promise<void>((resolve) => {
    releaseFirstRun = resolve
  })

  let capturedSignal: AbortSignal | undefined
  let callCount = 0
  const onError = t.mock.fn(() => {})
  const processBatch = t.mock.fn(async (signal?: AbortSignal) => {
    callCount += 1
    capturedSignal = signal
    if (callCount === 1) throw new Error('transient')
    await firstRunGate
    return 0
  })

  const stop = startAccountDeletionWorker(processBatch, 500, onError)
  t.mock.timers.tick(500)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(processBatch.mock.callCount(), 1)
  assert.equal(onError.mock.callCount(), 1)

  t.mock.timers.tick(500)
  assert.equal(processBatch.mock.callCount(), 2)
  t.mock.timers.tick(2000)
  assert.equal(processBatch.mock.callCount(), 2)

  let stopped = false
  const stopping = stop().then(() => {
    stopped = true
  })
  assert.equal(capturedSignal?.aborted, true)
  await Promise.resolve()
  assert.equal(stopped, false)
  releaseFirstRun()
  await stopping
  assert.equal(stopped, true)

  t.mock.timers.tick(2000)
  assert.equal(processBatch.mock.callCount(), 2)
})

test('彻底清理含外键环与媒体的注销账号，且另一账号 B 全部数据 100% 不受影响', async (t) => {
  const now = new Date('2026-12-21T08:00:00.000Z')
  const logs: string[] = []
  t.mock.method(console, 'log', (line: string) => logs.push(line))

  const accountA = await seedFullAccountData({
    status: 'deleting',
    displayName: '已注销用户',
    pushTokenChar: 'a',
    shaSeed1: '1',
    shaSeed2: '2',
    now,
  })
  const accountB = await seedFullAccountData({
    status: 'active',
    displayName: '正常用户 B',
    pushTokenChar: 'b',
    shaSeed1: '3',
    shaSeed2: '4',
    now,
  })
  const deletionJob = await createDeletionJob(accountA.userId, now)

  const deletedKeys: string[] = []
  const storage = {
    async deleteObject(objectKey: string) {
      deletedKeys.push(objectKey)
    },
  }

  const processed = await runAccountDeletionBatch(db, storage, { now })
  assert.equal(processed, 1)
  assert.deepEqual(deletedKeys.sort(), [accountA.objectKey1, accountA.objectKey2].sort())

  // 断言账号 A 的全量业务表、会话与媒体表已彻底清空
  assert.equal((await db.select().from(pushOutbox).where(eq(pushOutbox.userId, accountA.userId))).length, 0)
  assert.equal(
    (await db.select().from(promptInvocations).where(eq(promptInvocations.userId, accountA.userId))).length,
    0,
  )
  assert.equal((await db.select().from(mealEdits).where(eq(mealEdits.userId, accountA.userId))).length, 0)
  assert.equal(
    (await db.select().from(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.userId, accountA.userId))).length,
    0,
  )
  assert.equal((await db.select().from(meals).where(eq(meals.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(recipes).where(eq(recipes.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(aiJobs).where(eq(aiJobs.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(syncMutations).where(eq(syncMutations.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(mediaReferences).where(eq(mediaReferences.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(userDevices).where(eq(userDevices.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(sessionTakeovers).where(eq(sessionTakeovers.userId, accountA.userId))).length, 0)
  assert.equal((await db.select().from(refreshSessions).where(eq(refreshSessions.userId, accountA.userId))).length, 0)
  const rotatedA = await db
    .select()
    .from(rotatedRefreshTokens)
    .where(eq(rotatedRefreshTokens.sessionId, accountA.sessionId))
  assert.equal(rotatedA.length, 0)
  assert.equal((await db.select().from(userIdentities).where(eq(userIdentities.userId, accountA.userId))).length, 0)

  // 断言账号 A 占位行与注销工单收口
  const [userA] = await db.select().from(users).where(eq(users.id, accountA.userId))
  assert.equal(userA?.status, 'deleted')
  assert.equal(userA?.displayName, '已注销用户')

  const [jobAfter] = await db.select().from(accountDeletionJobs).where(eq(accountDeletionJobs.id, deletionJob.id))
  assert.equal(jobAfter?.status, 'completed')
  assert.equal(jobAfter?.attemptCount, 1)
  assert.equal(jobAfter?.lastErrorCode, null)
  assert.ok(jobAfter?.completedAt)

  // 断言结构化脱敏完成日志
  const completedLog = logs
    .map((line) => JSON.parse(line))
    .find((entry) => entry.event === 'account_deletion_completed')
  assert.ok(completedLog)
  assert.equal(completedLog.deletionId, deletionJob.id)
  assert.equal(completedLog.attemptCount, 1)
  assert.equal(completedLog.deletedMediaCount, 2)
  assert.equal(completedLog.userId, undefined)
  assert.equal(JSON.stringify(completedLog).includes(accountA.objectKey1), false)

  // 断言账号 B 的全部数据 100% 完好无损
  const [userB] = await db.select().from(users).where(eq(users.id, accountB.userId))
  assert.equal(userB?.status, 'active')
  assert.equal(userB?.displayName, '正常用户 B')
  assert.equal((await db.select().from(userIdentities).where(eq(userIdentities.userId, accountB.userId))).length, 1)
  assert.equal((await db.select().from(refreshSessions).where(eq(refreshSessions.userId, accountB.userId))).length, 1)
  const rotatedB = await db
    .select()
    .from(rotatedRefreshTokens)
    .where(eq(rotatedRefreshTokens.sessionId, accountB.sessionId))
  assert.equal(rotatedB.length, 1)
  assert.equal((await db.select().from(sessionTakeovers).where(eq(sessionTakeovers.userId, accountB.userId))).length, 1)
  assert.equal((await db.select().from(userDevices).where(eq(userDevices.userId, accountB.userId))).length, 1)
  assert.equal((await db.select().from(recipes).where(eq(recipes.userId, accountB.userId))).length, 1)
  assert.equal((await db.select().from(meals).where(eq(meals.userId, accountB.userId))).length, 1)
  assert.equal(
    (await db.select().from(mealNutritionAnalyses).where(eq(mealNutritionAnalyses.userId, accountB.userId))).length,
    2,
  )
  assert.equal((await db.select().from(mealEdits).where(eq(mealEdits.userId, accountB.userId))).length, 1)
  assert.equal((await db.select().from(aiJobs).where(eq(aiJobs.userId, accountB.userId))).length, 3)
  assert.equal(
    (await db.select().from(promptInvocations).where(eq(promptInvocations.userId, accountB.userId))).length,
    1,
  )
  assert.equal((await db.select().from(pushOutbox).where(eq(pushOutbox.userId, accountB.userId))).length, 1)
  assert.equal((await db.select().from(syncMutations).where(eq(syncMutations.userId, accountB.userId))).length, 1)
  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId, accountB.userId))).length, 2)
  assert.equal((await db.select().from(mediaReferences).where(eq(mediaReferences.userId, accountB.userId))).length, 1)
})

test('对象存储临时失败后幂等跳过已删对象，按指数退避重试直至成功', async (t) => {
  const t0 = new Date('2026-12-21T09:00:00.000Z')
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})

  const userId = trackUser(randomUUID())
  const [asset1Id, asset2Id] = [randomUUID(), randomUUID()].sort()
  const key1 = `users/${userId}/media/${asset1Id}.jpg`
  const key2 = `users/${userId}/media/${asset2Id}.jpg`

  await db.insert(users).values({ id: userId, displayName: '已注销用户', status: 'deleting', deletedAt: t0 })
  await db.insert(mediaAssets).values([
    {
      id: asset1Id,
      userId,
      objectKey: key1,
      sha256: makeSha256('a'),
      mimeType: 'image/jpeg',
      byteSize: 512,
      width: 100,
      height: 100,
      purpose: 'display',
      status: 'ready',
    },
    {
      id: asset2Id,
      userId,
      objectKey: key2,
      sha256: makeSha256('b'),
      mimeType: 'image/jpeg',
      byteSize: 512,
      width: 100,
      height: 100,
      purpose: 'original',
      status: 'ready',
    },
  ])
  const job = await createDeletionJob(userId, t0)

  let failKey2 = true
  const calls: string[] = []
  const storage = {
    async deleteObject(objectKey: string) {
      calls.push(objectKey)
      if (objectKey === key2 && failKey2) {
        failKey2 = false
        throw new Error(`secret-s3-error:${objectKey}`)
      }
    },
  }

  // 第 1 次尝试：key1 删除成功并写 storage_deleted_at，key2 失败触发 10s 退避
  assert.equal(await runAccountDeletionBatch(db, storage, { now: t0 }), 1)
  const [afterFirst] = await db.select().from(accountDeletionJobs).where(eq(accountDeletionJobs.id, job.id))
  assert.equal(afterFirst?.status, 'cleaning_data')
  assert.equal(afterFirst?.attemptCount, 1)
  assert.equal(afterFirst?.lastErrorCode, 'MEDIA_STORAGE_DELETE_FAILED')
  assert.equal(afterFirst?.nextAttemptAt.getTime(), t0.getTime() + 10_000)

  const [asset1Mid] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, asset1Id))
  const [asset2Mid] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, asset2Id))
  assert.ok(asset1Mid?.storageDeletedAt)
  assert.equal(asset2Mid?.storageDeletedAt, null)

  // 未到退避时间点不被认领
  assert.equal(await runAccountDeletionBatch(db, storage, { now: new Date(t0.getTime() + 9_999) }), 0)

  // 第 2 次尝试：幂等跳过 key1，只删 key2 并收敛完成
  const t1 = new Date(t0.getTime() + 10_000)
  assert.equal(await runAccountDeletionBatch(db, storage, { now: t1 }), 1)
  assert.deepEqual(calls, [key1, key2, key2])

  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId, userId))).length, 0)
  const [userAfter] = await db.select().from(users).where(eq(users.id, userId))
  assert.equal(userAfter?.status, 'deleted')
  const [afterSecond] = await db.select().from(accountDeletionJobs).where(eq(accountDeletionJobs.id, job.id))
  assert.equal(afterSecond?.status, 'completed')
  assert.equal(afterSecond?.attemptCount, 2)
  assert.equal(afterSecond?.lastErrorCode, null)
})

test('未配置 storage 时：存在待删媒体的账号拒绝误标 completed，无媒体账号正常完成', async (t) => {
  const now = new Date('2026-12-21T10:00:00.000Z')
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})

  const userWithMedia = trackUser(randomUUID())
  const userWithoutMedia = trackUser(randomUUID())
  await db.insert(users).values([
    { id: userWithMedia, displayName: '已注销用户', status: 'deleting', deletedAt: now },
    { id: userWithoutMedia, displayName: '已注销用户', status: 'deleting', deletedAt: now },
  ])
  await db.insert(mediaAssets).values({
    userId: userWithMedia,
    objectKey: `users/${userWithMedia}/media/${randomUUID()}.jpg`,
    sha256: makeSha256('c'),
    mimeType: 'image/jpeg',
    byteSize: 256,
    width: 64,
    height: 64,
    purpose: 'display',
    status: 'ready',
  })
  const jobWithMedia = await createDeletionJob(userWithMedia, now)
  const jobWithoutMedia = await createDeletionJob(userWithoutMedia, now)

  assert.equal(await runAccountDeletionBatch(db, undefined, { now }), 2)

  const [withMediaAfter] = await db
    .select()
    .from(accountDeletionJobs)
    .where(eq(accountDeletionJobs.id, jobWithMedia.id))
  assert.equal(withMediaAfter?.status, 'cleaning_data')
  assert.equal(withMediaAfter?.attemptCount, 1)
  assert.equal(withMediaAfter?.lastErrorCode, 'STORAGE_NOT_CONFIGURED')
  assert.equal((await db.select().from(mediaAssets).where(eq(mediaAssets.userId, userWithMedia))).length, 1)

  const [withoutMediaAfter] = await db
    .select()
    .from(accountDeletionJobs)
    .where(eq(accountDeletionJobs.id, jobWithoutMedia.id))
  assert.equal(withoutMediaAfter?.status, 'completed')
  const [cleanUser] = await db.select().from(users).where(eq(users.id, userWithoutMedia))
  assert.equal(cleanUser?.status, 'deleted')
})

test('连续失败达到 10 次后置为 failed 并输出脱敏告警日志', async (t) => {
  const start = new Date('2026-12-21T11:00:00.000Z')
  const errors: string[] = []
  t.mock.method(console, 'warn', () => {})
  t.mock.method(console, 'error', (line: string) => errors.push(line))

  const userId = trackUser(randomUUID())
  const objectKey = `users/${userId}/media/${randomUUID()}.jpg`
  await db.insert(users).values({ id: userId, displayName: '已注销用户', status: 'deleting', deletedAt: start })
  await db.insert(mediaAssets).values({
    userId,
    objectKey,
    sha256: makeSha256('d'),
    mimeType: 'image/jpeg',
    byteSize: 256,
    width: 64,
    height: 64,
    purpose: 'display',
    status: 'ready',
  })
  const job = await createDeletionJob(userId, start)

  const brokenStorage = {
    async deleteObject() {
      throw new Error(`storage-down:${objectKey}`)
    },
  }

  let cursor = start
  const expectedDelays = [10_000, 30_000, 120_000, 300_000, 600_000, 600_000, 600_000, 600_000, 600_000]
  for (let attempt = 1; attempt <= ACCOUNT_DELETION_MAX_ATTEMPTS; attempt += 1) {
    const processed = await runAccountDeletionBatch(db, brokenStorage, { now: cursor })
    assert.equal(processed, 1)
    const [current] = await db.select().from(accountDeletionJobs).where(eq(accountDeletionJobs.id, job.id))
    assert.equal(current?.attemptCount, attempt)
    assert.equal(current?.lastErrorCode, 'MEDIA_STORAGE_DELETE_FAILED')
    if (attempt < ACCOUNT_DELETION_MAX_ATTEMPTS) {
      assert.equal(current?.status, 'cleaning_data')
      assert.equal(current?.nextAttemptAt.getTime(), cursor.getTime() + expectedDelays[attempt - 1])
      cursor = current.nextAttemptAt
    } else {
      assert.equal(current?.status, 'failed')
    }
  }

  // 进入终态 failed 后不再被轮询认领
  assert.equal(await runAccountDeletionBatch(db, brokenStorage, { now: new Date(cursor.getTime() + 3_600_000) }), 0)

  const failedLog = errors.map((line) => JSON.parse(line)).find((entry) => entry.event === 'account_deletion_failed')
  assert.ok(failedLog)
  assert.equal(failedLog.deletionId, job.id)
  assert.equal(failedLog.attemptCount, ACCOUNT_DELETION_MAX_ATTEMPTS)
  assert.equal(failedLog.errorCode, 'MEDIA_STORAGE_DELETE_FAILED')
  assert.equal(failedLog.userId, undefined)
  assert.equal(JSON.stringify(failedLog).includes(objectKey), false)
})

test('租约到期允许接管，旧实例迟到的失败不能覆盖完成状态', async () => {
  const now = new Date()
  const account = await seedFullAccountData({
    status: 'deleting',
    displayName: '已注销用户',
    pushTokenChar: 'a',
    shaSeed1: '1',
    shaSeed2: '2',
    now,
  })
  const job = await createDeletionJob(account.userId, now)
  const claims: number[] = []
  const storage = {
    async deleteObject() {
      const replacement = { async deleteObject() {} }
      for (const elapsed of [59_999, 60_000]) {
        claims.push(await runAccountDeletionBatch(db, replacement, { now: new Date(now.getTime() + elapsed) }))
      }
      throw new Error('旧实例删除超时')
    },
  }
  await runAccountDeletionBatch(db, storage, { now })
  assert.deepEqual(claims, [0, 1])
  const [row] = await db.select().from(accountDeletionJobs).where(eq(accountDeletionJobs.id, job.id))
  assert.equal(row.status, 'completed')
  assert.equal(row.lastErrorCode, null)
})

test('阶段 A 匿名归档活动券计数、显式清理 user_vouchers、保留防重指纹，并在重试时保持幂等与跨账号隔离', async (t) => {
  const now = new Date('2027-01-15T08:00:00.000Z')
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})

  const suffix = randomUUID().slice(0, 8)
  const [campExhausted] = await db
    .insert(marketingCampaigns)
    .values({
      code: `camp_del_exh_${suffix}`,
      name: '用完归档测试活动',
      status: 'published',
      rewardPayload: { units: 5 },
      rewardValidityDays: 30,
      publishedAt: new Date('2027-01-01T00:00:00.000Z'),
    })
    .returning()
  trackCampaign(campExhausted.id)

  const [campExpired] = await db
    .insert(marketingCampaigns)
    .values({
      code: `camp_del_exp_${suffix}`,
      name: '过期归档测试活动',
      status: 'published',
      rewardPayload: { units: 10 },
      rewardValidityDays: 7,
      publishedAt: new Date('2027-01-01T00:00:00.000Z'),
    })
    .returning()
  trackCampaign(campExpired.id)

  const userA = trackUser(randomUUID())
  const userB = trackUser(randomUUID())
  await db.insert(users).values([
    { id: userA, displayName: '已注销用户', status: 'deleting', deletedAt: now },
    { id: userB, displayName: '正常用户 B', status: 'active' },
  ])

  const hashA = makeSha256('e')
  const hashB = makeSha256('f')
  await db.insert(campaignIdentityClaims).values([
    { campaignId: campExhausted.id, identityHash: hashA, claimedAt: now },
    { campaignId: campExpired.id, identityHash: hashA, claimedAt: now },
    { campaignId: campExhausted.id, identityHash: hashB, claimedAt: now },
  ])

  // 账号 A：1 张已用完活动券（落库仍为 active，按 effectiveStatus 判 exhausted）+ 1 张恰好到期活动券（判 expired）+ 1 个免费月包
  const [voucherAExhausted] = await db
    .insert(userVouchers)
    .values({
      userId: userA,
      sourceKind: 'campaign',
      campaignId: campExhausted.id,
      status: 'active',
      totalUnits: 5,
      usedUnits: 5,
      reservedUnits: 0,
      validityDays: 30,
      grantedAt: new Date('2027-01-02T00:00:00.000Z'),
      activatedAt: new Date('2027-01-02T00:00:00.000Z'),
      expiresAt: new Date('2027-02-01T00:00:00.000Z'),
    })
    .returning()

  const [voucherAExpired] = await db
    .insert(userVouchers)
    .values({
      userId: userA,
      sourceKind: 'campaign',
      campaignId: campExpired.id,
      status: 'active',
      totalUnits: 10,
      usedUnits: 2,
      reservedUnits: 0,
      validityDays: 7,
      grantedAt: new Date('2027-01-08T08:00:00.000Z'),
      activatedAt: new Date('2027-01-08T08:00:00.000Z'),
      expiresAt: now,
    })
    .returning()

  const [voucherAMonthly] = await db
    .insert(userVouchers)
    .values({
      userId: userA,
      sourceKind: 'monthly_reset',
      tierScope: 'free',
      periodKey: '2027-01',
      status: 'active',
      totalUnits: 20,
      usedUnits: 3,
      reservedUnits: 0,
      grantedAt: new Date('2027-01-02T00:00:00.000Z'),
      activatedAt: new Date('2027-01-02T00:00:00.000Z'),
      expiresAt: new Date('2027-02-01T00:00:00+08:00'),
    })
    .returning()

  // 账号 B：持有同活动券，验证跨账号隔离
  const [voucherB] = await db
    .insert(userVouchers)
    .values({
      userId: userB,
      sourceKind: 'campaign',
      campaignId: campExhausted.id,
      status: 'active',
      totalUnits: 5,
      usedUnits: 1,
      reservedUnits: 0,
      validityDays: 30,
      grantedAt: new Date('2027-01-02T00:00:00.000Z'),
      activatedAt: new Date('2027-01-02T00:00:00.000Z'),
      expiresAt: new Date('2027-02-01T00:00:00.000Z'),
    })
    .returning()

  async function addLedgerEntry(
    userId: string,
    voucherId: string | null,
    status: 'settled' | 'released' | 'reserved',
    units: number,
  ) {
    const [job] = await db
      .insert(aiJobs)
      .values({
        userId,
        jobType: 'recipe_generate',
        status: status === 'settled' ? 'succeeded' : 'failed',
        clientRequestId: randomUUID(),
        inputPayload: { source: 'archive-test' },
      })
      .returning({ id: aiJobs.id })
    await db.insert(aiUsageLedger).values({
      userId,
      jobId: job.id,
      voucherId,
      jobType: 'recipe_generate',
      periodKey: '2027-01',
      dayKey: '2027-01-15',
      units,
      status,
      releaseReason: status === 'released' ? 'job_failed' : null,
      tier: 'free',
    })
  }

  for (let i = 0; i < 5; i += 1) await addLedgerEntry(userA, voucherAExhausted.id, 'settled', 1)
  await addLedgerEntry(userA, voucherAExhausted.id, 'released', 1)
  for (let i = 0; i < 2; i += 1) await addLedgerEntry(userA, voucherAExpired.id, 'settled', 1)
  await addLedgerEntry(userA, voucherAExpired.id, 'released', 1)
  await addLedgerEntry(userA, voucherAExpired.id, 'reserved', 1)
  for (let i = 0; i < 3; i += 1) await addLedgerEntry(userA, voucherAMonthly.id, 'settled', 1)
  await addLedgerEntry(userA, null, 'settled', 0)
  await addLedgerEntry(userB, voucherB.id, 'settled', 1)

  // 为账号 A 添加 1 个媒体对象，构造第 1 次尝试阶段 B 失败以验证重试幂等
  await db.insert(mediaAssets).values({
    userId: userA,
    objectKey: `users/${userA}/media/${randomUUID()}.jpg`,
    sha256: makeSha256('9'),
    mimeType: 'image/jpeg',
    byteSize: 256,
    width: 64,
    height: 64,
    purpose: 'display',
    status: 'ready',
  })
  const deletionJob = await createDeletionJob(userA, now)

  let shouldFailMedia = true
  const flakyStorage = {
    async deleteObject() {
      if (shouldFailMedia) {
        shouldFailMedia = false
        throw new Error('transient-storage-error')
      }
    },
  }

  // 第 1 次尝试：阶段 A 事务提交（归档 + 删券），阶段 B 失败触发退避重试
  assert.equal(await runAccountDeletionBatch(db, flakyStorage, { now }), 1)
  assert.equal((await db.select().from(userVouchers).where(eq(userVouchers.userId, userA))).length, 0)
  assert.equal((await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.userId, userA))).length, 0)

  const [exhMid] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, campExhausted.id))
  assert.equal(exhMid.deletedGrantedUsers, 1)
  assert.equal(exhMid.deletedActivatedUsers, 1)
  assert.equal(exhMid.deletedGrantedUnits, 5)
  assert.equal(exhMid.deletedSettledUnits, 5)
  assert.equal(exhMid.deletedReleasedUnits, 1)
  assert.equal(exhMid.deletedExhaustedUsers, 1)
  assert.equal(exhMid.deletedExpiredUsers, 0)

  const [expMid] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, campExpired.id))
  assert.equal(expMid.deletedGrantedUsers, 1)
  assert.equal(expMid.deletedActivatedUsers, 1)
  assert.equal(expMid.deletedGrantedUnits, 10)
  assert.equal(expMid.deletedSettledUnits, 2)
  assert.equal(expMid.deletedReleasedUnits, 1)
  assert.equal(expMid.deletedExhaustedUsers, 0)
  assert.equal(expMid.deletedExpiredUsers, 1)

  // 第 2 次重试完成：归档计数不重复累加，防重指纹保留，账号 B 完好
  const retryAt = new Date(now.getTime() + 10_000)
  assert.equal(await runAccountDeletionBatch(db, flakyStorage, { now: retryAt }), 1)

  const [jobDone] = await db.select().from(accountDeletionJobs).where(eq(accountDeletionJobs.id, deletionJob.id))
  assert.equal(jobDone.status, 'completed')

  const [exhAfter] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, campExhausted.id))
  assert.equal(exhAfter.deletedGrantedUsers, 1)
  assert.equal(exhAfter.deletedGrantedUnits, 5)
  assert.equal(exhAfter.deletedSettledUnits, 5)
  assert.equal(exhAfter.deletedReleasedUnits, 1)
  assert.equal(exhAfter.deletedExhaustedUsers, 1)

  const [expAfter] = await db.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, campExpired.id))
  assert.equal(expAfter.deletedGrantedUsers, 1)
  assert.equal(expAfter.deletedGrantedUnits, 10)
  assert.equal(expAfter.deletedSettledUnits, 2)
  assert.equal(expAfter.deletedReleasedUnits, 1)
  assert.equal(expAfter.deletedExpiredUsers, 1)

  const claimsA = await db.select().from(campaignIdentityClaims).where(eq(campaignIdentityClaims.identityHash, hashA))
  assert.equal(claimsA.length, 2)

  assert.equal((await db.select().from(userVouchers).where(eq(userVouchers.userId, userB))).length, 1)
  assert.equal((await db.select().from(aiUsageLedger).where(eq(aiUsageLedger.userId, userB))).length, 1)
  assert.equal(
    (await db.select().from(campaignIdentityClaims).where(eq(campaignIdentityClaims.identityHash, hashB))).length,
    1,
  )
})
