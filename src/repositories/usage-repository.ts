/**
 * [INPUT]: 依赖 Drizzle ORM 查询构造器、数据库表（userVouchers、aiJobs、aiUsageLedger、promptInvocations）与额度契约类型。
 * [OUTPUT]: 提供原券计数、Pro 语音日计数、免费单餐微调计数、活跃入谱计数、全局日预算计数及账本预占/结算/释放写入。
 * [POS]: 额度数据访问层，所有函数均支持数据库连接与事务对象，供额度服务、任务提交、Worker 与超时收口共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, count, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiJobs, aiUsageLedger, promptInvocations, userVouchers } from '../db/schema.js'
import type { AiJobType } from '../schemas/jobs.js'
import type { AiUsageReleaseReason, AiUsageTier } from '../schemas/usage.js'

type Database = ReturnType<typeof createDatabase>['db']
export type UsageDb = Pick<Database, 'select' | 'insert' | 'update'>

const activeLedgerStatuses = ['reserved', 'settled'] as const
const activeRecipeJobTypes = ['recipe_generate', 'recipe_triage'] as const
const activeJobStatuses = ['queued', 'processing'] as const

export type UsageLedgerInsert = {
  userId: string
  jobId: string
  jobType: AiJobType
  targetMealId: string | null
  periodKey: string
  dayKey: string
  voucherId: string | null
  units: number
  tier: AiUsageTier
}

export async function countProDailyMealEdits(db: UsageDb, userId: string, dayKey: string): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(aiUsageLedger)
    .where(
      and(
        eq(aiUsageLedger.userId, userId),
        eq(aiUsageLedger.dayKey, dayKey),
        eq(aiUsageLedger.jobType, 'meal_edit'),
        eq(aiUsageLedger.tier, 'pro'),
        inArray(aiUsageLedger.status, activeLedgerStatuses),
      ),
    )
  return row?.total ?? 0
}

export async function countFreeMealEditsForMeal(db: UsageDb, userId: string, mealId: string): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(aiUsageLedger)
    .where(
      and(
        eq(aiUsageLedger.userId, userId),
        eq(aiUsageLedger.targetMealId, mealId),
        eq(aiUsageLedger.jobType, 'meal_edit'),
        eq(aiUsageLedger.tier, 'free'),
        inArray(aiUsageLedger.status, activeLedgerStatuses),
      ),
    )
  return row?.total ?? 0
}

export async function countActiveRecipeJobs(db: UsageDb, userId: string): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(aiJobs)
    .where(
      and(
        eq(aiJobs.userId, userId),
        inArray(aiJobs.jobType, activeRecipeJobTypes),
        inArray(aiJobs.status, activeJobStatuses),
      ),
    )
  return row?.total ?? 0
}

export async function countGlobalDailyAiInvocations(db: UsageDb, dayStart: Date, dayEnd: Date): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(promptInvocations)
    .where(and(gte(promptInvocations.createdAt, dayStart), lt(promptInvocations.createdAt, dayEnd)))
  return row?.total ?? 0
}

export async function insertUsageReservation(db: UsageDb, entry: UsageLedgerInsert): Promise<void> {
  const inserted = await db
    .insert(aiUsageLedger)
    .values({
      ...entry,
      status: 'reserved',
    })
    .onConflictDoNothing({ target: aiUsageLedger.jobId })
    .returning({ id: aiUsageLedger.jobId })
  if (inserted.length && entry.voucherId) {
    await db
      .update(userVouchers)
      .set({ reservedUnits: sql`${userVouchers.reservedUnits}+${entry.units}`, updatedAt: sql`now()` })
      .where(eq(userVouchers.id, entry.voucherId))
  }
}

export async function settleUsageLedger(db: UsageDb, jobId: string, now?: Date): Promise<void> {
  const changed = await db
    .update(aiUsageLedger)
    .set({
      status: 'settled',
      settledAt: now ?? sql`now()`,
    })
    .where(and(eq(aiUsageLedger.jobId, jobId), eq(aiUsageLedger.status, 'reserved')))
    .returning({ voucherId: aiUsageLedger.voucherId, units: aiUsageLedger.units })
  await finishPacks(db, changed, true, now)
}

export async function releaseUsageLedger(
  db: UsageDb,
  jobIds: readonly string[],
  releaseReason: AiUsageReleaseReason,
  now?: Date,
): Promise<void> {
  if (jobIds.length === 0) return
  const changed = await db
    .update(aiUsageLedger)
    .set({
      status: 'released',
      releaseReason,
      settledAt: now ?? sql`now()`,
    })
    .where(and(inArray(aiUsageLedger.jobId, jobIds), eq(aiUsageLedger.status, 'reserved')))
    .returning({ voucherId: aiUsageLedger.voucherId, units: aiUsageLedger.units })
  await finishPacks(db, changed, false, now)
}

async function finishPacks(
  db: UsageDb,
  rows: { voucherId: string | null; units: number }[],
  settle: boolean,
  now?: Date,
) {
  const totals = new Map<string, number>()
  for (const { voucherId, units } of rows) if (voucherId) totals.set(voucherId, (totals.get(voucherId) ?? 0) + units)
  const v = userVouchers
  for (const [id, units] of totals) {
    await db
      .update(v)
      .set({
        reservedUnits: sql`${v.reservedUnits}-${units}`,
        usedUnits: settle ? sql`${v.usedUnits}+${units}` : undefined,
        status: settle
          ? sql`case when ${v.usedUnits}+${units}>=${v.totalUnits} and ${v.reservedUnits}=${units} then 'exhausted' else ${v.status} end`
          : undefined,
        updatedAt: now ?? sql`now()`,
      })
      .where(eq(v.id, id))
  }
}
