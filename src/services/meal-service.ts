/**
 * [INPUT]: 使用食记仓储和可选任务超时懒判定回调。
 * [OUTPUT]: 在账号锁内重置营养，返回快照指针、餐名与同步版本。
 * [POS]: 食记路由与营养事务之间的业务入口。重置前收口本账号超时任务以解除阻塞。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { createMealRepository } from '../repositories/meal-repository.js'

export function createMealService(
  repository: Pick<ReturnType<typeof createMealRepository>, 'resetMealNutrition'>,
  expireUserJobs: (userId: string) => Promise<unknown> = async () => {},
) {
  return {
    async resetNutrition(userId: string, mealId: string) {
      await expireUserJobs(userId)
      const { currentSnapshotId, title, revision, syncSeq } = await repository.resetMealNutrition({ userId, mealId })
      return { mealId, currentSnapshotId, title, revision, syncSeq, reset: true as const }
    },
  }
}
