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
  const path = new URL('../../prompts/recipe-structuring-prompt-v1.2.1.md', import.meta.url)
  const markdown = await readFile(path, 'utf8')
  const marker = markdown.indexOf('## 六、待处理的美食文案')
  assert.ok(marker > 0)
  assert.equal(RECIPE_PROMPT_VERSION, 'recipe-structuring-prompt-v1.2.1')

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

test('加载分诊指令并截断原文区', async () => {
  const markdown = await readFile(new URL('../../prompts/recipe-triage-prompt-v1.0.0.md', import.meta.url), 'utf8')
  assert.equal(await loadRecipeTriagePrompt(), markdown.split('## 六、待处理的美食文案')[0].trim())
})
