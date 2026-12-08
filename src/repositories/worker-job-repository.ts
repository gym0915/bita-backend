/**
 * [INPUT]: 使用任务、食谱和提示词调用表，以及食谱 v1 契约。
 * [OUTPUT]: 领取任务、独立记录用量、保存结果或写入终态失败。
 * [POS]: 按任务尝试去重调用记录。按来源任务去重食谱。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import type { createDatabase } from '../db/client.js'
import { aiJobs, promptInvocations, recipes } from '../db/schema.js'
import { JOB_TYPES } from '../schemas/jobs.js'
import { RECIPE_SCHEMA_VERSION, type RecipeContent } from '../schemas/recipe.js'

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
        const [inserted] = await tx.insert(recipes).values({
          userId,
          sourceJobId: jobId,
          title: content.name,
          sourceText,
          schemaVersion: RECIPE_SCHEMA_VERSION,
          contentJson: content,
        }).onConflictDoNothing({
          target: recipes.sourceJobId,
          where: isNotNull(recipes.sourceJobId),
        }).returning({ id: recipes.id })

        let recipeId = inserted?.id
        if (!recipeId) {
          const [existing] = await tx.select({ id: recipes.id })
            .from(recipes).where(eq(recipes.sourceJobId, jobId))
          if (!existing) throw new Error('来源任务的食谱回查失败')
          recipeId = existing.id
        }

        await tx.update(aiJobs).set({
          status: 'succeeded',
          resultRecipeId: recipeId,
          errorCode: null,
          errorMessage: null,
          completedAt: sql`now()`,
          updatedAt: sql`now()`,
        }).where(and(recipeJob(jobId), ne(aiJobs.status, 'succeeded')))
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
