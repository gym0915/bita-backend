/**
 * [INPUT]: 使用食记仓储和可选任务超时懒判定回调。
 * [OUTPUT]: 在账号锁内手动编辑或重置营养，返回快照指针、餐名与同步版本。
 * [POS]: 食记路由与营养事务之间的业务入口。重置前收口本账号超时任务以解除阻塞。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { createMealRepository } from '../repositories/meal-repository.js'

import type { ManualEditMealNutrition, ManualEditMealNutritionResponse } from '../schemas/meal-nutrition.js'
import { serializeMealAnalysis } from './sync-service.js'

export function createMealService(
  repository: Pick<ReturnType<typeof createMealRepository>, 'resetMealNutrition' | 'applyManualMealEdit'>,
  expireUserJobs: (userId: string) => Promise<unknown> = async () => {},
) {
  return {
    async manualEditNutrition(
      userId: string,
      mealId: string,
      input: ManualEditMealNutrition,
    ): Promise<ManualEditMealNutritionResponse> {
      await expireUserJobs(userId)
      const { analysis, ...result } = await repository.applyManualMealEdit({ userId, mealId, ...input })
      return { ...result, analysis: serializeMealAnalysis(analysis) }
    },
    async resetNutrition(userId: string, mealId: string) {
      await expireUserJobs(userId)
      const { currentSnapshotId, title, revision, syncSeq } = await repository.resetMealNutrition({ userId, mealId })
      return { mealId, currentSnapshotId, title, revision, syncSeq, reset: true as const }
    },
  }
}
