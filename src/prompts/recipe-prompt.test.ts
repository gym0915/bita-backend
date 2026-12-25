/**
 * [INPUT]: 使用仓库提示词与指令加载器。
 * [OUTPUT]: 验证指令截断、工作目录隔离和格式错误。
 * [POS]: 覆盖 Worker 启动前加载提示词的契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { loadRecipePrompt, loadRecipeTriagePrompt, parseRecipePrompt, RECIPE_PROMPT_VERSION } from './recipe-prompt.js'

test('从任意工作目录读取仓库提示词并精确截断原文区', async () => {
  const path = new URL('../../prompts/recipe-structuring-prompt-v1.3.1.md', import.meta.url)
  const markdown = await readFile(path, 'utf8')
  const marker = markdown.indexOf('## 六、待处理的美食文案')
  assert.ok(marker > 0)
  assert.equal(RECIPE_PROMPT_VERSION, 'recipe-structuring-prompt-v1.3.1')

  const cwd = process.cwd()
  try {
    process.chdir(tmpdir())
    assert.equal(await loadRecipePrompt(), markdown.slice(0, marker).trim())
  } finally {
    process.chdir(cwd)
  }
})

test('拒绝缺少原文标题或指令为空的提示词', () => {
  assert.throws(() => parseRecipePrompt('只有指令'), /缺少原文标题/)
  assert.throws(() => parseRecipePrompt(' \r\n## 六、待处理的美食文案\n原文'), /指令为空/)
})

test('加载分诊指令并截断原文区，示范均符合复杂度输出契约', async () => {
  const markdown = await readFile(new URL('../../prompts/recipe-triage-prompt-v1.1.0.md', import.meta.url), 'utf8')
  const instructions = await loadRecipeTriagePrompt()
  assert.equal(instructions, markdown.split('## 六、待处理的美食文案')[0].trim())
  for (const snippet of ['simple', 'complex', '无法可靠判断时一律填 `complex`', '仅有菜名时按该菜常规做法']) {
    assert.ok(instructions.includes(snippet), `分诊提示词缺少规则片段: ${snippet}`)
  }
  const examples = [...instructions.matchAll(/输出：\n(\{[^\n]+\})/g)].map((match) => JSON.parse(match[1]))
  assert.equal(examples.length, 4)
  for (const example of examples) {
    assert.equal(typeof example.is_recipe, 'boolean')
    for (const candidate of example.candidates) {
      assert.ok(candidate.complexity === 'simple' || candidate.complexity === 'complex')
    }
  }
})

test('食谱示范符合生成契约，食材、器具和计时引用真实步骤', async () => {
  const { normalizeRecipeContent } = await import('../services/deepseek-recipe-generator.js')
  const { recipeContentSchema } = await import('../schemas/recipe.js')
  const example = (await loadRecipePrompt()).split('```json')[1].split('```')[0]
  const recipe = recipeContentSchema.parse(normalizeRecipeContent(JSON.parse(example)))
  const steps = [...recipe.preparation, ...recipe.steps]
  const details = new Map(steps.map((item) => [item.step, item.details]))
  assert.equal(details.size, steps.length)
  assert.deepEqual(
    recipe.ingredients.map((item) => item.name),
    ['番茄', '鸡蛋', '食用油', '水', '盐'],
  )
  for (const item of [...recipe.ingredients, ...recipe.equipment, ...recipe.tools]) {
    for (const use of item.uses) {
      assert.ok(details.has(use.at))
      if (use.anchor) assert.ok(details.get(use.at)?.includes(use.anchor))
    }
  }
  for (const step of steps) {
    for (const timer of step.timers) assert.ok(step.details.includes(timer.text))
  }
})
