/**
 * [INPUT]: 使用任务编号、账号、食谱原文和 Mock 配置。
 * [OUTPUT]: 返回固定食谱 v1 模板及 Mock 调用记录。支持取消延迟和模拟失败。
 * [POS]: Worker 注入的生成器。模板覆盖详情页使用的食谱字段。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { setTimeout } from 'node:timers/promises'
import { RECIPE_PROMPT_VERSION } from '../prompts/recipe-prompt.js'
import type { RecipeContent } from '../schemas/recipe.js'
import { RecipeGenerationError, type RecipeGenerator, type RecipeInvocationMetrics } from './recipe-generator.js'

const mockFailMarker = '[MOCK_FAIL]'

export function createMockRecipeGenerator({
  delayMs,
  mockFailEnabled,
}: {
  delayMs: number
  mockFailEnabled: boolean
}): RecipeGenerator {
  return async ({ jobId, sourceText, signal }) => {
    const start = performance.now()
    const metrics = (): RecipeInvocationMetrics => ({
      provider: 'mock',
      model: 'mock',
      promptVersion: RECIPE_PROMPT_VERSION,
      providerRequestId: null,
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cacheHitTokens: null,
      cacheMissTokens: null,
      totalTokens: null,
      latencyMs: Math.round(performance.now() - start),
    })
    try {
      signal?.throwIfAborted()
      if (delayMs > 0) await setTimeout(delayMs, undefined, { signal })
    } catch (error) {
      if (signal?.aborted) throw RecipeGenerationError.fromCode('AI_NETWORK_ERROR', metrics())
      throw error
    }
    if (mockFailEnabled && sourceText.includes(mockFailMarker)) {
      throw RecipeGenerationError.fromCode('AI_UPSTREAM_ERROR', metrics())
    }

    const firstLine =
      sourceText
        .split(/\r\n|[\r\n]/)
        .map((line) => line.trim())
        .find(Boolean) ?? ''
    const snippet = Array.from(firstLine.replaceAll(mockFailMarker, '').trim()).slice(0, 12).join('')
    const prepare = '准备食材'
    const steam = '蒸番茄鸡蛋羹'
    const tip = '盖上耐热盘，防止水汽滴入蛋液。'

    const content: RecipeContent = {
      id: '',
      name: `${snippet || '测试食谱'}（#${jobId.slice(0, 4)}）`,
      servings: { stated: null, estimated_people: 2 },
      ingredients: [
        {
          name: '鸡蛋',
          category: 'eggs',
          role: 'main',
          emoji: '🥚',
          is_estimated: false,
          substitutes: [],
          uses: [{ at: prepare, quantity_value: 2, unit: '个', quantity_modifier: null, anchor: '鸡蛋' }],
        },
        {
          name: '番茄',
          category: 'vegetables',
          role: 'supporting',
          emoji: '🍅',
          is_estimated: false,
          substitutes: ['小番茄'],
          uses: [{ at: prepare, quantity_value: 1, unit: '个', quantity_modifier: null, anchor: '番茄' }],
        },
        {
          name: '盐',
          category: 'seasonings_spices',
          role: 'seasoning',
          emoji: '🧂',
          is_estimated: false,
          substitutes: [],
          uses: [{ at: steam, quantity_value: 1, unit: 'g', quantity_modifier: null, anchor: '盐' }],
        },
        {
          name: '温水',
          category: 'water',
          role: 'seasoning',
          emoji: '💧',
          is_estimated: false,
          substitutes: [],
          uses: [{ at: steam, quantity_value: 150, unit: 'ml', quantity_modifier: null, anchor: '温水' }],
        },
      ],
      preparation: [
        {
          step: prepare,
          details: '将鸡蛋打入碗中，用筷子搅匀。用刀将番茄切丁。',
          highlights: [],
          timers: [],
          tips: [],
        },
      ],
      steps: [
        {
          order: 1,
          step: steam,
          details: '在蛋液中加温水、番茄丁和盐，搅匀后盖上耐热盘。水开后放入蒸锅，蒸8分钟。',
          highlights: ['水开后放入蒸锅'],
          timers: [{ label: '蒸鸡蛋羹', seconds: 480, text: '蒸8分钟' }],
          tips: [tip],
        },
      ],
      tips: [tip],
      review: [{ step: steam, type: '提醒', note: '出锅时用隔热手套取碗。' }],
      time: {
        stated: null,
        prep_active_minutes: 5,
        prep_wait_minutes: 0,
        steps_active_minutes: 2,
        steps_wait_minutes: 8,
        basis: '部分估算',
      },
      equipment: [
        {
          name: '蒸锅',
          required: false,
          substitute: '带蒸架的汤锅',
          uses: [{ at: steam, anchor: '蒸锅' }],
        },
      ],
      tools: [
        {
          name: '碗',
          uses: [
            { at: prepare, anchor: '碗' },
            { at: steam, anchor: null },
          ],
        },
        {
          name: '筷子',
          uses: [
            { at: prepare, anchor: '筷子' },
            { at: steam, anchor: null },
          ],
        },
        { name: '刀', uses: [{ at: prepare, anchor: '刀' }] },
        { name: '耐热盘', uses: [{ at: steam, anchor: '耐热盘' }] },
      ],
      cuisine_tags: ['家常菜'],
      category: 'eggs_legumes',
      emoji: '🥚',
      season: ['四季'],
      cooking_methods: ['steam'],
      difficulty: '简单',
      flavor: { taste: '咸鲜', mouthfeel: '滑嫩' },
    }
    return { content, invocation: metrics() }
  }
}
