/**
 * [INPUT]: 使用模型调用参数和 DeepSeek Responses 客户端。
 * [OUTPUT]: 调用 DeepSeek Responses，返回解析内容与用量。
 * [POS]: Worker 各业务生成器的统一模型调用入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { AiModelInvokeOptions } from './ai-client-shared.js'
import { invokeDeepSeekResponses } from './deepseek-responses-client.js'

export function invokeAiModel(options: AiModelInvokeOptions) {
  return invokeDeepSeekResponses(options)
}
