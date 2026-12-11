/**
 * [INPUT]: 使用食记仓储在账号锁内重置营养。
 * [OUTPUT]: 返回重置后的快照指针、餐名与同步版本。
 * [POS]: 食记路由与营养事务之间的业务入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { createMealRepository } from '../repositories/meal-repository.js'

export function createMealService(repository: Pick<ReturnType<typeof createMealRepository>, 'resetMealNutrition'>) {
  return {
    async resetNutrition(userId: string, mealId: string) {
      const { currentSnapshotId, title, revision, syncSeq } = await repository.resetMealNutrition({ userId, mealId })
      return { mealId, currentSnapshotId, title, revision, syncSeq, reset: true as const }
    },
  }
}
