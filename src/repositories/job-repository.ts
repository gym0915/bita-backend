/**
 * [INPUT]: 使用 Drizzle、任务与食谱表，以及同事务入队函数。
 * [OUTPUT]: 提供账号内查询，以及同事务提交和入队。
 * [POS]: 任务业务的数据库边界。提交规则由业务层传入。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, desc, eq, getTableColumns, inArray, isNull } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import type { enqueueRecipeGenerateJob } from '../db/queue.js'
import { aiJobs, recipes } from '../db/schema.js'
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
}

type SubmissionChecks = {
  checkExisting(job: JobRow): void
  checkRetry(job: JobRow | undefined): void
}

async function findOwnedJob(db: Pick<Database, 'select'>, userId: string, id: string) {
  const [job] = await db.select().from(aiJobs).where(and(eq(aiJobs.id, id), eq(aiJobs.userId, userId)))
  return job
}

export function createJobRepository(db: Database, enqueue: EnqueueRecipeJob) {
  return {
    createRecipeGenerateJob(input: Submission, checks: SubmissionChecks) {
      const { userId, clientRequestId, sourceText, retryOfJobId } = input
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
        if (retryOfJobId) checks.checkRetry(await findOwnedJob(tx, userId, retryOfJobId))

        const [job] = await tx.insert(aiJobs).values({
          userId, jobType: recipeGenerate, clientRequestId, retryOfJobId, inputPayload: { sourceText },
        }).onConflictDoNothing({
          target: [aiJobs.userId, aiJobs.jobType, aiJobs.clientRequestId],
        }).returning()

        if (job) {
          await enqueue(tx, { jobId: job.id })
          return { created: true, job }
        }

        // 唯一索引等待并发提交后，用新查询读取已有任务。
        const concurrentJob = await findExisting()
        if (!concurrentJob) throw new Error('幂等任务回查失败')
        return reuse(concurrentJob)
      }, { isolationLevel: 'read committed' })
    },
    findOwnedJob: (userId: string, id: string) => findOwnedJob(db, userId, id),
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
        .where(and(eq(aiJobs.userId, userId), status && inArray(aiJobs.status, status)))
        .orderBy(desc(aiJobs.createdAt), desc(aiJobs.id))
        .limit(limit)
    },
  }
}
