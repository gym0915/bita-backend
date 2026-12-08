/**
 * [INPUT]: 使用任务、食谱、提示词调用表、食谱 v1 契约和同步发号器。
 * [OUTPUT]: 领取任务、独立记录用量、保存结果或写入终态失败。
 * [POS]: 按任务尝试去重调用记录。持有账号锁后按来源任务去重食谱。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiJobs, promptInvocations, recipes } from '../db/schema.js'
import { JOB_TYPES } from '../schemas/jobs.js'
import { RECIPE_SCHEMA_VERSION, type RecipeContent } from '../schemas/recipe.js'
import { allocateNextSyncSeq, lockUserForSync } from './sync-repository.js'

type Database = ReturnType<typeof createDatabase>['db']
type ClaimResult =
  | { kind: 'claimed'; userId: string; sourceText: string | null; attemptCount: number; maxAttempts: number }
  | { kind: 'not_found' }
  | { kind: 'already_terminal' }

const [recipeGenerate] = JOB_TYPES

function recipeJob(jobId: string) {
  return and(eq(aiJobs.id, jobId), eq(aiJobs.jobType, recipeGenerate))
}

function activeRecipeJob(jobId: string) {
  return and(recipeJob(jobId), inArray(aiJobs.status, ['queued', 'processing']))
}

export function createWorkerJobRepository(db: Database) {
  return {
    async claimJob(jobId: string): Promise<ClaimResult> {
      const [job] = await db.update(aiJobs).set({
        status: 'processing',
        startedAt: sql`now()`,
        attemptCount: sql`${aiJobs.attemptCount} + 1`,
        updatedAt: sql`now()`,
      }).where(activeRecipeJob(jobId)).returning({
        userId: aiJobs.userId,
        inputPayload: aiJobs.inputPayload,
        attemptCount: aiJobs.attemptCount,
        maxAttempts: aiJobs.maxAttempts,
      })

      if (!job) {
        const [existing] = await db.select({ id: aiJobs.id, status: aiJobs.status })
          .from(aiJobs).where(recipeJob(jobId))
        return { kind: existing ? 'already_terminal' : 'not_found' }
      }

      const { inputPayload, ...claimed } = job
      const sourceText = typeof inputPayload === 'object' && inputPayload !== null
        && 'sourceText' in inputPayload && typeof inputPayload.sourceText === 'string'
        ? inputPayload.sourceText
        : null
      return { kind: 'claimed', ...claimed, sourceText }
    },

    async recordInvocation(input: Omit<typeof promptInvocations.$inferInsert, 'id' | 'jobType' | 'createdAt'>) {
      await db.insert(promptInvocations).values({ ...input, jobType: recipeGenerate }).onConflictDoNothing({
        target: [promptInvocations.jobId, promptInvocations.attemptNumber],
      })
    },

    completeJob({ jobId, userId, sourceText, content }: {
      jobId: string
      userId: string
      sourceText: string
      content: RecipeContent
    }) {
      return db.transaction(async (tx) => {
        const ownerId = await lockUserForSync(tx, userId)
        const [existing] = await tx.select({ id: recipes.id, userId: recipes.userId })
          .from(recipes).where(eq(recipes.sourceJobId, jobId))
        const ownedJob = and(recipeJob(jobId), eq(aiJobs.userId, ownerId))
        const [job] = await tx.select({ id: aiJobs.id }).from(aiJobs).where(ownedJob)
        if (!job || (existing && existing.userId !== ownerId)) throw new Error('当前账号的来源任务或食谱无效')

        let recipeId = existing?.id
        if (!recipeId) {
          const syncSeq = await allocateNextSyncSeq(tx, ownerId)
          const [inserted] = await tx.insert(recipes).values({
            userId: ownerId,
            sourceJobId: jobId,
            title: content.name,
            sourceText,
            schemaVersion: RECIPE_SCHEMA_VERSION,
            contentJson: content,
            syncSeq,
            plateSeedId: null,
          }).returning({ id: recipes.id })
          recipeId = inserted.id
        }

        await tx.update(aiJobs).set({
          status: 'succeeded',
          resultRecipeId: recipeId,
          errorCode: null,
          errorMessage: null,
          completedAt: sql`now()`,
          updatedAt: sql`now()`,
        }).where(and(ownedJob, or(ne(aiJobs.status, 'succeeded'), sql`${aiJobs.resultRecipeId} IS DISTINCT FROM ${recipeId}`)))
        return recipeId
      }, { isolationLevel: 'read committed' })
    },

    async markJobFailed({ jobId, errorCode, errorMessage }: {
      jobId: string
      errorCode: string
      errorMessage: string
    }) {
      await db.update(aiJobs).set({
        status: 'failed',
        errorCode,
        errorMessage,
        completedAt: sql`now()`,
        updatedAt: sql`now()`,
      }).where(activeRecipeJob(jobId))
    },
  }
}
