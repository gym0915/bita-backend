/**
 * [INPUT]: 使用 migrate.ts 的迁移目录解析函数与 Node 文件接口。
 * [OUTPUT]: 验证迁移目录解析及编译后 dist/ 产物路径一致性。
 * [POS]: 守护源码目录与 dist/ 编译产物在运行时定位 drizzle/ 和 prompts/ 一致。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { resolveMigrationsFolder } from './migrate.js'

test('resolveMigrationsFolder 定位仓库根目录的 drizzle/ 与 journal', async () => {
  const folder = resolveMigrationsFolder()
  assert.equal(path.basename(folder), 'drizzle')
  await access(path.join(folder, 'meta', '_journal.json'))
})

test('编译产物 dist/scripts/migrate.js 与源码定位同一 drizzle/ 目录', () => {
  const fromSrc = resolveMigrationsFolder()
  const simulatedDistEntry = pathToFileURL(path.resolve(fromSrc, '..', 'dist', 'scripts', 'migrate.js')).href
  const fromDist = resolveMigrationsFolder(simulatedDistEntry)
  assert.equal(fromDist, fromSrc)
})
