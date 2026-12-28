/**
 * [INPUT]: 使用 bita_test、媒体仓储与独立测试账号。
 * [OUTPUT]: 验证注销隔离、哈希复用、并发确认、孤儿过期和实体与任务引用保护。
 * [POS]: 经 PostgreSQL 事务和约束检验媒体生命周期。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, before, type TestContext, test } from 'node:test'
import { DrizzleQueryError, eq, inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDatabase } from '../db/client.js'
import { aiJobs, mediaAssets, mediaReferences, users } from '../db/schema.js'
import { createMediaRepository } from './media-repository.js'
import { lockUserForSync } from './sync-account-lock.js'

let database: ReturnType<typeof createDatabase> | undefined
let db: NonNullable<typeof database>['db']
let repository: ReturnType<typeof createMediaRepository>

before(async () => {
  const url = URL.parse(process.env.TEST_DATABASE_URL ?? '')
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/bita_test') {
    throw new Error('请设置 TEST_DATABASE_URL 并指向 bita_test')
  }
  database = createDatabase(url.href)
  db = database.db
  const { rows } = await database.pool.query<{ name: string }>('SELECT current_database() AS name')
  assert.equal(rows[0]?.name, 'bita_test')
  await migrate(db, { migrationsFolder: './drizzle' })
  repository = createMediaRepository(db)
})

after(async () => {
  await database?.pool.end()
})

async function createUser(t: TestContext) {
  const [{ id }] = await db.insert(users).values({ displayName: '媒体测试账号' }).returning({ id: users.id })
  t.after(() =>
    db.transaction(async (tx) => {
      await tx.delete(aiJobs).where(eq(aiJobs.userId, id))
      await tx.delete(mediaReferences).where(eq(mediaReferences.userId, id))
      await tx.delete(mediaAssets).where(eq(mediaAssets.userId, id))
      await tx.delete(users).where(eq(users.id, id))
    }),
  )
  return id
}

function pending(userId: string, sha256 = createHash('sha256').update(randomUUID()).digest('hex')) {
  return repository.createPendingAsset({
    userId,
    sha256,
    mimeType: 'image/png',
    byteSize: 200,
    width: 20,
    height: 10,
    purpose: 'original',
  })
}

test('注销受理后拒绝在途请求新增媒体资产', async (t) => {
  const userId = await createUser(t)
  await db.update(users).set({ status: 'deleting', deletedAt: new Date() }).where(eq(users.id, userId))
  await assert.rejects(pending(userId), { code: 'SESSION_REVOKED' })
})

async function ready(userId: string, sha256?: string) {
  const uploaded = await pending(userId, sha256)
  const result = await repository.markAssetReady(userId, uploaded.id, new Date())
  assert.ok(result && !result.deduplicated)
  return result.asset
}

test('媒体按账号复用哈希，跨账号无法查询或确认资产', async (t) => {
  const userA = await createUser(t)
  const userB = await createUser(t)
  const asset = await pending(userA)
  assert.equal(asset.status, 'pending')
  assert.equal(await repository.findReadyAssetBySha256(userA, asset.sha256), null)
  assert.equal(await repository.findAssetByIdForUser(userB, asset.id), null)
  assert.equal(await repository.markAssetReady(userB, asset.id, new Date()), null)

  const verifiedAt = new Date()
  const result = await repository.markAssetReady(userA, asset.id, verifiedAt)
  assert.equal(result?.asset.status, 'ready')
  assert.deepEqual(result?.asset.verifiedAt, verifiedAt)
  assert.deepEqual(await repository.findReadyAssetBySha256(userA, asset.sha256), result?.asset)
  assert.deepEqual(await repository.markAssetReady(userA, asset.id, new Date()), result)
  assert.equal(await repository.findReadyAssetBySha256(userB, asset.sha256), null)

  const other = await ready(userB, asset.sha256)
  assert.equal(asset.objectKey, `users/${userA}/media/${asset.id}.png`)
  assert.equal(other.objectKey, `users/${userB}/media/${other.id}.png`)
  assert.notEqual(asset.objectKey, other.objectKey)
  assert.deepEqual(await repository.findReadyAssetsByIdsForUser(userB, [asset.id, other.id]), [other])
  assert.deepEqual(await repository.findReadyAssetsByIdsForUser(userB, []), [])
})

test('同账号并发确认相同哈希仅留一个 ready 资产', async (t) => {
  const userId = await createUser(t)
  const first = await pending(userId)
  const second = await pending(userId, first.sha256)
  const results = await Promise.all([first, second].map(({ id }) => repository.markAssetReady(userId, id, new Date())))
  const winning = results.find((result) => result?.deduplicated === false)
  const redundant = results.find((result) => result?.deduplicated === true)
  assert.ok(winning && redundant?.deduplicated)
  assert.equal(redundant.asset.id, winning.asset.id)
  const loser = winning.asset.id === first.id ? second : first
  assert.equal(redundant.redundantObjectKey, loser.objectKey)
  const deleted = await repository.findAssetByIdForUser(userId, loser.id)
  assert.equal(deleted?.status, 'deleted')
  assert.ok(deleted.deletedAt)
  assert.equal(deleted.storageDeletedAt, null)
  assert.equal((await repository.findReadyAssetBySha256(userId, first.sha256))?.id, winning.asset.id)
  assert.ok((await repository.listPendingStorageDeletes(100)).some(({ id }) => id === loser.id))
  await repository.markStorageDeleted(loser.id)
  const physicallyDeleted = await repository.findAssetByIdForUser(userId, loser.id)
  assert.ok(physicallyDeleted?.storageDeletedAt)
  await repository.markStorageDeleted(loser.id)
  assert.deepEqual(await repository.findAssetByIdForUser(userId, loser.id), physicallyDeleted)
  assert.ok(!(await repository.listPendingStorageDeletes(100)).some(({ id }) => id === loser.id))
})

test('引用按角色更新，仍有引用时保留共享资产，归零后按账号软删除', async (t) => {
  const userId = await createUser(t)
  const otherUser = await createUser(t)
  const [shared, replacement, notReady, foreign] = await Promise.all([
    ready(userId),
    ready(userId),
    pending(userId),
    ready(otherUser),
  ])
  const meal = { userId, entityType: 'meal', entityId: randomUUID() } as const
  const recipe = { userId, entityType: 'recipe', entityId: randomUUID() } as const
  const display = { mediaAssetId: shared.id, role: 'display' } as const

  await db.transaction(async (tx) => {
    for (const entity of [meal, recipe]) {
      assert.deepEqual(await repository.replaceEntityReferences(tx, { ...entity, references: [display] }), {
        ok: true,
        unboundAssetIds: [],
      })
    }
  })
  const [mealDisplay] = await db.select().from(mediaReferences).where(eq(mediaReferences.entityId, meal.entityId))
  await assert.rejects(db.insert(mediaReferences).values({ ...meal, ...display }), (error: unknown) => {
    assert.ok(error instanceof DrizzleQueryError)
    const cause = error.cause
    return (
      cause &&
      'code' in cause &&
      'constraint' in cause &&
      cause.code === '23505' &&
      cause.constraint === 'media_references_user_entity_role_idx'
    )
  })

  const invalid = await db.transaction((tx) =>
    repository.replaceEntityReferences(tx, {
      ...meal,
      references: [
        { role: 'display', mediaAssetId: notReady.id },
        { role: 'original', mediaAssetId: foreign.id },
      ],
    }),
  )
  assert.deepEqual(invalid, { ok: false, invalidAssetIds: [notReady.id, foreign.id] })
  assert.deepEqual(await db.select().from(mediaReferences).where(eq(mediaReferences.entityId, meal.entityId)), [
    mealDisplay,
  ])

  await db.transaction(async (tx) => {
    assert.deepEqual(
      await repository.replaceEntityReferences(tx, {
        ...meal,
        references: [display, { role: 'original', mediaAssetId: replacement.id }],
      }),
      { ok: true, unboundAssetIds: [] },
    )
  })
  const [preserved] = await db.select().from(mediaReferences).where(eq(mediaReferences.id, mealDisplay.id))
  assert.deepEqual(preserved, mealDisplay)

  const retained = await db.transaction(async (tx) => {
    const updated = await repository.replaceEntityReferences(tx, {
      ...meal,
      references: [{ ...display, mediaAssetId: replacement.id }],
    })
    assert.ok(updated.ok)
    assert.deepEqual(updated.unboundAssetIds.sort(), [shared.id, replacement.id].sort())
    return repository.markUnreferencedAssetsDeleted(tx, userId, updated.unboundAssetIds)
  })
  assert.deepEqual(retained, { deletedAssets: [], retainedAssetIds: [shared.id, replacement.id].sort() })
  assert.equal((await repository.findAssetByIdForUser(userId, shared.id))?.status, 'ready')

  const deleted = await db.transaction(async (tx) => {
    const unbound = await repository.removeAllEntityReferences(tx, recipe)
    assert.deepEqual(unbound, [shared.id])
    return repository.markUnreferencedAssetsDeleted(tx, userId, [...unbound, shared.id, foreign.id])
  })
  assert.deepEqual(deleted, { deletedAssets: [{ id: shared.id, objectKey: shared.objectKey }], retainedAssetIds: [] })
  assert.equal((await repository.findAssetByIdForUser(userId, shared.id))?.status, 'deleted')
  assert.equal((await repository.findAssetByIdForUser(otherUser, foreign.id))?.status, 'ready')
  assert.deepEqual(
    await db.transaction((tx) => repository.replaceEntityReferences(tx, { ...recipe, references: [display] })),
    { ok: false, invalidAssetIds: [shared.id] },
  )
})

test('清理在引用提交后复查资产，仍有引用时保留', async (t) => {
  const userId = await createUser(t)
  const asset = await ready(userId)
  const { cleanup } = await db.transaction(async (tx) => {
    const result = await repository.replaceEntityReferences(tx, {
      userId,
      entityType: 'meal',
      entityId: randomUUID(),
      references: [{ role: 'display', mediaAssetId: asset.id }],
    })
    assert.ok(result.ok)
    return { cleanup: db.transaction((tx) => repository.markUnreferencedAssetsDeleted(tx, userId, [asset.id])) }
  })
  assert.deepEqual(await cleanup, { deletedAssets: [], retainedAssetIds: [asset.id] })
})

test('清理扫描仅返回在截止时间之前创建的 pending 资产', async (t) => {
  const userId = await createUser(t)
  const beforeUploads = new Date(Date.now() - 60_000)
  const [old, fresh, confirmed] = await Promise.all([pending(userId), pending(userId), ready(userId)])
  await db
    .update(mediaAssets)
    .set({ createdAt: new Date(0) })
    .where(eq(mediaAssets.id, old.id))
  await db
    .update(mediaAssets)
    .set({ createdAt: new Date(0) })
    .where(eq(mediaAssets.id, confirmed.id))
  const candidates = await repository.listOrphanPendingAssets(beforeUploads, 100)
  assert.deepEqual(
    candidates.filter((asset) => asset.userId === userId).map(({ id }) => id),
    [old.id],
  )
  assert.equal((await repository.listOrphanPendingAssets(beforeUploads, 0)).length, 0)
  assert.equal((await repository.findAssetByIdForUser(userId, fresh.id))?.status, 'pending')
})

test('就绪资产按核验时间分批回收，保留实体和未终态任务引用', async (t) => {
  const userId = await createUser(t)
  const cutoff = new Date('2000-01-01T00:00:00Z')
  const old = new Date('1999-12-31T00:00:00Z')
  const freshTime = new Date('2000-01-01T12:00:00Z')
  const [orphan, fallback, fresh, boundary, referenced, queued, processing, finished] = await Promise.all(
    Array.from({ length: 8 }, () => ready(userId)),
  )
  const oldAssets = [orphan, fallback, referenced, queued, processing, finished]
  await db
    .update(mediaAssets)
    .set({ verifiedAt: old })
    .where(
      inArray(
        mediaAssets.id,
        oldAssets.map(({ id }) => id),
      ),
    )
  await db.update(mediaAssets).set({ verifiedAt: null, createdAt: old }).where(eq(mediaAssets.id, fallback.id))
  await db.update(mediaAssets).set({ verifiedAt: freshTime, createdAt: old }).where(eq(mediaAssets.id, fresh.id))
  await db.update(mediaAssets).set({ verifiedAt: cutoff, createdAt: old }).where(eq(mediaAssets.id, boundary.id))
  await db.insert(mediaReferences).values({
    userId,
    entityType: 'meal',
    entityId: randomUUID(),
    role: 'display',
    mediaAssetId: referenced.id,
  })
  await db.insert(aiJobs).values(
    (
      [
        ['queued', queued],
        ['processing', processing],
        ['succeeded', finished],
      ] as const
    ).map(([status, asset]) => ({
      userId,
      jobType: 'meal_image_analysis' as const,
      status,
      clientRequestId: randomUUID(),
      inputPayload: { imageAssetId: asset.id },
    })),
  )

  await db.transaction(async (tx) => {
    await lockUserForSync(tx, userId)
    assert.equal(await repository.expireOrphanReadyAssets(cutoff, 1), 0)
  })
  assert.equal(await repository.expireOrphanReadyAssets(cutoff, 1), 1)
  assert.equal(await repository.expireOrphanReadyAssets(cutoff, 10), 2)
  assert.equal(await repository.expireOrphanReadyAssets(cutoff, 10), 0)
  for (const { id } of [orphan, fallback, finished]) {
    const asset = await repository.findAssetByIdForUser(userId, id)
    assert.equal(asset?.status, 'deleted')
    assert.ok(asset.deletedAt)
    assert.deepEqual(asset.updatedAt, asset.deletedAt)
    assert.equal(asset.storageDeletedAt, null)
  }
  for (const { id } of [fresh, boundary, referenced, queued, processing]) {
    const asset = await repository.findAssetByIdForUser(userId, id)
    assert.equal(asset?.status, 'ready')
    assert.equal(asset.deletedAt, null)
  }
})

test('摆盘任务排队或执行时保护已解绑的前景图，任务结束后允许删除', async (t) => {
  const userId = await createUser(t)
  const asset = await ready(userId)
  await db.insert(aiJobs).values({
    userId,
    jobType: 'plating_recognition',
    clientRequestId: randomUUID(),
    inputPayload: { imageAssetId: asset.id },
  })
  for (const status of ['queued', 'processing'] as const) {
    await db.update(aiJobs).set({ status }).where(eq(aiJobs.userId, userId))
    const result = await db.transaction((tx) => repository.markUnreferencedAssetsDeleted(tx, userId, [asset.id]))
    assert.deepEqual(result, { deletedAssets: [], retainedAssetIds: [asset.id] })
    assert.deepEqual(await repository.deleteAssetIfUnreferenced(userId, asset.id), {
      status: 'in_use',
      referenceCount: 1,
    })
  }
  await db.update(aiJobs).set({ status: 'succeeded' }).where(eq(aiJobs.userId, userId))
  assert.equal((await repository.deleteAssetIfUnreferenced(userId, asset.id)).status, 'deleted')
})
