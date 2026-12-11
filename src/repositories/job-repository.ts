/**
 * [INPUT]: 使用账号、任务与食谱表，以及业务层的提交策略和入队函数。
 * [OUTPUT]: 提供账号内食谱生成任务查询，以及同事务提交和入队。
 * [POS]: 按账号串行检查新任务的活跃数与幂等性。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, count, desc, eq, getTableColumns, inArray, isNull } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import type { enqueueRecipeGenerateJob } from '../db/queue.js'
import { aiJobs, recipes, users } from '../db/schema.js'
import { AppError } from '../lib/errors.js'
import { JOB_TYPES, type JobStatus } from '../schemas/jobs.js'

type Database = ReturnType<typeof createDatabase>['db']
type JobRow = typeof aiJobs.$inferSelect
export type EnqueueRecipeJob = (
  tx: Parameters<typeof enqueueRecipeGenerateJob>[1],
  payload: Parameters<typeof enqueueRecipeGenerateJob>[2],
) => Promise<unknown>

const [recipeGenerate] = JOB_TYPES
const { inputPayload, userId: jobOwner, ...summaryColumns } = getTableColumns(aiJobs)

type Submission = {
  userId: string
  clientRequestId: string
  sourceText: string
  retryOfJobId?: string
  maxAttempts: number
}

type SubmissionChecks = {
  checkExisting(job: JobRow): void
  checkRetry(job: JobRow | undefined): void
  resolveMaxActiveJobs(userId: string): Promise<number>
}

async function findOwnedJob(db: Pick<Database, 'select'>, userId: string, id: string) {
  const [job] = await db.select().from(aiJobs).where(and(eq(aiJobs.id, id), eq(aiJobs.userId, userId)))
  return job
}

export function createJobRepository(db: Database, enqueue: EnqueueRecipeJob) {
  return {
    createRecipeGenerateJob(input: Submission, checks: SubmissionChecks) {
      const { userId, clientRequestId, sourceText, retryOfJobId, maxAttempts } = input
      return db.transaction(async (tx) => {
        const findExisting = async () => {
          const [job] = await tx.select().from(aiJobs).where(and(
            eq(aiJobs.userId, userId),
            eq(aiJobs.jobType, recipeGenerate),
            eq(aiJobs.clientRequestId, clientRequestId),
          ))
          return job
        }
        const reuse = (job: JobRow) => {
          checks.checkExisting(job)
          return { created: false, job }
        }

        const existing = await findExisting()
        if (existing) return reuse(existing)

        await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
        const concurrentJob = await findExisting()
        if (concurrentJob) return reuse(concurrentJob)
        if (retryOfJobId) checks.checkRetry(await findOwnedJob(tx, userId, retryOfJobId))

        const maxActiveJobs = await checks.resolveMaxActiveJobs(userId)
        const [{ activeCount }] = await tx.select({ activeCount: count() }).from(aiJobs).where(and(
          eq(aiJobs.userId, userId),
          eq(aiJobs.jobType, recipeGenerate),
          inArray(aiJobs.status, ['queued', 'processing']),
        ))
        if (activeCount >= maxActiveJobs) throw new AppError('TOO_MANY_ACTIVE_JOBS')

        const [job] = await tx.insert(aiJobs).values({
          userId, jobType: recipeGenerate, clientRequestId, retryOfJobId, maxAttempts, inputPayload: { sourceText },
        }).returning()
        await enqueue(tx, { jobId: job.id, retryLimit: maxAttempts - 1 })
        return { created: true, job }
      }, { isolationLevel: 'read committed' })
    },
    async findOwnedJob(userId: string, id: string) {
      const job = await findOwnedJob(db, userId, id)
      return job?.jobType === recipeGenerate ? job : undefined
    },
    async findActiveRecipe(userId: string, id: string) {
      const [recipe] = await db.select({
        id: recipes.id,
        title: recipes.title,
        content: recipes.contentJson,
        revision: recipes.revision,
        createdAt: recipes.createdAt,
        updatedAt: recipes.updatedAt,
      }).from(recipes).where(and(eq(recipes.id, id), eq(recipes.userId, userId), isNull(recipes.deletedAt)))
      return recipe
    },
    listJobs(userId: string, { status, limit }: { status?: JobStatus[]; limit: number }) {
      return db.select(summaryColumns).from(aiJobs)
        .where(and(eq(aiJobs.userId, userId), eq(aiJobs.jobType, recipeGenerate), status && inArray(aiJobs.status, status)))
        .orderBy(desc(aiJobs.createdAt), desc(aiJobs.id))
        .limit(limit)
    },
  }
}
