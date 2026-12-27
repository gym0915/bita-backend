/**
 * [INPUT]: 使用模型调用参数、DeepSeek Responses 客户端和 Qwen Chat Completions 客户端。
 * [OUTPUT]: 按 route.provider 分发底层模型协议请求，返回统一解析内容与用量。
 * [POS]: Worker 各业务生成器与具体供应商协议客户端之间的统一分发门面。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { AiModelInvokeOptions } from './ai-client-shared.js'
import { invokeDeepSeekResponses } from './deepseek-responses-client.js'
import { invokeQwenChatCompletions } from './qwen-chat-client.js'

export function invokeAiModel(options: AiModelInvokeOptions) {
  if (options.route.provider === 'qwen') {
    return invokeQwenChatCompletions(options)
  }
  return invokeDeepSeekResponses(options)
}
