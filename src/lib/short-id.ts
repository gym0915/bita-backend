/**
 * [INPUT]: 使用 Node.js 密码学安全随机数生成器 node:crypto。
 * [OUTPUT]: 提供 8 位首位非 0 纯数字短 ID 生成器与格式校验正则。
 * [POS]: 用户对外唯一标识生成边界，供 schema 默认值与认证建号重试共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { randomInt } from 'node:crypto'

export const SHORT_ID_MIN = 10_000_000
export const SHORT_ID_MAX_EXCLUSIVE = 100_000_000
export const SHORT_ID_PATTERN = /^[1-9][0-9]{7}$/
export const SHORT_ID_MAX_INSERT_ATTEMPTS = 8

export function generateShortId(): string {
  return String(randomInt(SHORT_ID_MIN, SHORT_ID_MAX_EXCLUSIVE))
}

export function isValidShortId(value: string): boolean {
  return SHORT_ID_PATTERN.test(value)
}
