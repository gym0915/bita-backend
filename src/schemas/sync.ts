/**
 * [INPUT]: 使用同步协议定义的实体类型与操作。
 * [OUTPUT]: 提供同步实体和操作的枚举常量与类型。
 * [POS]: 数据库约束和同步仓储共用的契约。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export const SYNC_ENTITY_TYPES = ['recipe'] as const
export const SYNC_OPERATIONS = ['upsert', 'delete'] as const

export type SyncEntityType = typeof SYNC_ENTITY_TYPES[number]
export type SyncOperation = typeof SYNC_OPERATIONS[number]
