/**
 * [INPUT]: 使用 Node 文件接口读取仓库中的版本化提示词。
 * [OUTPUT]: 提供入谱和分诊提示词版本、加载函数和指令解析函数。
 * [POS]: Worker 在启动时校验并加载两阶段入谱指令。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { readFile } from 'node:fs/promises'

export const RECIPE_PROMPT_VERSION = 'recipe-structuring-prompt-v1.3.1'
export const RECIPE_TRIAGE_PROMPT_VERSION = 'recipe-triage-prompt-v1.1.0'
const sourceHeading = '## 六、待处理的美食文案'

export function parseRecipePrompt(markdown: string): string {
  const marker = markdown.indexOf(sourceHeading)
  if (marker === -1) throw new Error('食谱提示词缺少原文标题')
  const instructions = markdown.slice(0, marker).trim()
  if (!instructions) throw new Error('食谱提示词指令为空')
  return instructions
}

export async function loadRecipePrompt(): Promise<string> {
  const path = new URL(`../../prompts/${RECIPE_PROMPT_VERSION}.md`, import.meta.url)
  return parseRecipePrompt(await readFile(path, 'utf8'))
}

export async function loadRecipeTriagePrompt(): Promise<string> {
  const path = new URL(`../../prompts/${RECIPE_TRIAGE_PROMPT_VERSION}.md`, import.meta.url)
  return parseRecipePrompt(await readFile(path, 'utf8'))
}
