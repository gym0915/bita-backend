/**
 * [INPUT]: 依赖 Drizzle ORM 查询构造器、数据库表（users、aiJobs、aiUsageLedger、promptInvocations）与额度契约类型。
 * [OUTPUT]: 提供自然月额度汇总、Pro 语音日计数、免费单餐微调计数、活跃入谱计数、全局日预算计数及账本预占/结算/释放写入。
 * [POS]: 额度数据访问层，所有函数均支持数据库连接与事务对象，供额度服务、任务提交、Worker 与超时收口共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, count, eq, gte, inArray, lt, or, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiJobs, aiUsageLedger, promptInvocations, userQuotaAdjustments, users } from '../db/schema.js'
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
  units: number
  tier: AiUsageTier
}

export async function readActiveUserCreatedAt(db: UsageDb, userId: string): Promise<Date | null> {
  const [row] = await db
    .select({ createdAt: users.createdAt })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, 'active')))
  return row?.createdAt ?? null
}

export type UserQuotaAdjustmentsSummary = {
  firstMonthBonusRevoked: boolean
  carriedOverFreeUsed: number
}

export async function readUserQuotaAdjustments(
  db: UsageDb,
  userId: string,
  periodKey: string,
): Promise<UserQuotaAdjustmentsSummary> {
  const rows = await db
    .select({
      kind: userQuotaAdjustments.kind,
      units: userQuotaAdjustments.units,
    })
    .from(userQuotaAdjustments)
    .where(
      and(
        eq(userQuotaAdjustments.userId, userId),
        or(
          eq(userQuotaAdjustments.kind, 'revoke_first_month_bonus'),
          and(eq(userQuotaAdjustments.kind, 'carryover_free_usage'), eq(userQuotaAdjustments.periodKey, periodKey)),
        ),
      ),
    )

  let firstMonthBonusRevoked = false
  let carriedOverFreeUsed = 0
  for (const row of rows) {
    if (row.kind === 'revoke_first_month_bonus') firstMonthBonusRevoked = true
    if (row.kind === 'carryover_free_usage') carriedOverFreeUsed += Number(row.units ?? 0)
  }
  return { firstMonthBonusRevoked, carriedOverFreeUsed }
}

export async function readMonthlyUsageTotals(
  db: UsageDb,
  userId: string,
  periodKey: string,
): Promise<{ used: number; reserved: number }> {
  const [row] = await db
    .select({
      used: sql<number>`coalesce(sum(case when ${aiUsageLedger.status} = 'settled' then ${aiUsageLedger.units} else 0 end), 0)::int`,
      reserved: sql<number>`coalesce(sum(case when ${aiUsageLedger.status} = 'reserved' then ${aiUsageLedger.units} else 0 end), 0)::int`,
    })
    .from(aiUsageLedger)
    .where(
      and(
        eq(aiUsageLedger.userId, userId),
        eq(aiUsageLedger.periodKey, periodKey),
        inArray(aiUsageLedger.status, activeLedgerStatuses),
      ),
    )
  return {
    used: Number(row?.used ?? 0),
    reserved: Number(row?.reserved ?? 0),
  }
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
  await db
    .insert(aiUsageLedger)
    .values({
      ...entry,
      status: 'reserved',
    })
    .onConflictDoNothing({ target: aiUsageLedger.jobId })
}

export async function settleUsageLedger(db: UsageDb, jobId: string, now?: Date): Promise<void> {
  await db
    .update(aiUsageLedger)
    .set({
      status: 'settled',
      settledAt: now ?? sql`now()`,
    })
    .where(and(eq(aiUsageLedger.jobId, jobId), eq(aiUsageLedger.status, 'reserved')))
}

export async function releaseUsageLedger(
  db: UsageDb,
  jobIds: readonly string[],
  releaseReason: AiUsageReleaseReason,
  now?: Date,
): Promise<void> {
  if (jobIds.length === 0) return
  await db
    .update(aiUsageLedger)
    .set({
      status: 'released',
      releaseReason,
      settledAt: now ?? sql`now()`,
    })
    .where(and(inArray(aiUsageLedger.jobId, jobIds), eq(aiUsageLedger.status, 'reserved')))
}
