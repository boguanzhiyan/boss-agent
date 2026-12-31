#!/usr/bin/env node
/**
 * OpenAPI 一致性门禁（check:openapi）。
 *
 * 单一事实源是能力目录（apps/capability-api/src/capability-catalog.ts）：
 * 对外契约文档（docs/api/capability-api.openapi.yaml）必须与目录的**公开面**
 * 路由集合严格一致——加路由先改目录再改文档，漏改任一侧本门禁转红。
 *
 * 检查项：
 *  1. 文档结构：openapi 版本、paths 内每个 path 至少一个方法、每个方法有 responses；
 *  2. $ref 完整性：所有 #/components/* 引用在文档内有对应锚点（防断链）；
 *  3. 路由集合比对：文档 paths（含方法） == 目录公开面（排除 /api/admin、/api/debug、/workbench）。
 *
 * 零依赖：YAML 按本仓库受控格式做行级解析（path 行两空格、方法行四空格），
 * 文档整体可解析性已由编写时 python yaml 校验过一次；本脚本守的是**漂移**。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DOC_PATH = join(ROOT, 'docs/api/capability-api.openapi.yaml')
const CATALOG_PATH = join(ROOT, 'apps/capability-api/src/capability-catalog.ts')

const INTERNAL_PREFIXES = ['/api/admin', '/api/debug']
const INTERNAL_EXACT = new Set(['/workbench'])
const METHODS = new Set(['get', 'post', 'delete', 'put', 'patch'])

const failures = []
const fail = (msg) => failures.push(msg)

// ── 1. 解析 OpenAPI 文档（行级状态机：只跟踪 paths: 区段）──────────────────
const docText = readFileSync(DOC_PATH, 'utf8')
const docLines = docText.split('\n')
if (!docLines.some((l) => l.startsWith('openapi: 3.'))) fail('文档缺 openapi: 3.x 版本行')

const docPaths = new Set() // 'METHOD /path/{tpl}'
let section = null
let currentPath = null
let currentMethod = null
let methodHasResponses = false
const flushMethod = () => {
  if (currentPath && currentMethod && !methodHasResponses) {
    fail(`文档 ${currentMethod.toUpperCase()} ${currentPath} 缺 responses`)
  }
}
for (const line of docLines) {
  if (/^\S/.test(line)) {
    flushMethod()
    section = line.split(':')[0]
    currentPath = null
    currentMethod = null
    continue
  }
  if (section !== 'paths') continue
  const pathMatch = /^ {2}(\/\S*):\s*$/.exec(line)
  if (pathMatch) {
    flushMethod()
    currentPath = pathMatch[1]
    currentMethod = null
    continue
  }
  const methodMatch = /^ {4}(get|post|delete|put|patch):\s*$/.exec(line)
  if (methodMatch) {
    flushMethod()
    currentMethod = methodMatch[1]
    methodHasResponses = false
    if (currentPath) docPaths.add(`${currentMethod.toUpperCase()} ${currentPath}`)
    continue
  }
  if (currentMethod && /^ {6}responses:/.test(line)) methodHasResponses = true
}
flushMethod()
for (const m of docPaths) if (m.startsWith('undefined')) fail('文档存在无 path 归属的方法行')

// ── 2. $ref 锚点完整性 ─────────────────────────────────────────────────────
const anchors = new Set()
for (const m of docText.matchAll(/^ {4}([A-Za-z][A-Za-z0-9]*):/gm)) anchors.add(m[1])
for (const m of docText.matchAll(/\$ref: '#\/components\/(?:schemas|responses|parameters|securitySchemes)\/([A-Za-z][A-Za-z0-9]*)'/g)) {
  if (!anchors.has(m[1])) fail(`文档 $ref 断链：#/components/*/${m[1]} 无对应锚点`)
}

// ── 3. 目录公开面路由集合 ─────────────────────────────────────────────────
const catalogText = readFileSync(CATALOG_PATH, 'utf8')
const catalogPaths = new Set()
for (const m of catalogText.matchAll(/method: '(\w+)',\s*path: '([^']+)'/gs)) {
  const [, method, path] = m
  if (INTERNAL_EXACT.has(path) || INTERNAL_PREFIXES.some((p) => path.startsWith(p))) continue
  // 目录 :param 模板 → OpenAPI {param} 模板
  catalogPaths.add(`${method} ${path.replace(/:(\w+)/g, '{$1}')}`)
}

const missingInDoc = [...catalogPaths].filter((r) => !docPaths.has(r)).sort()
const extraInDoc = [...docPaths].filter((r) => !catalogPaths.has(r)).sort()
for (const r of missingInDoc) fail(`目录有而 OpenAPI 文档缺：${r}（对外契约漏写）`)
for (const r of extraInDoc) fail(`OpenAPI 文档有而目录无：${r}（文档写了不存在的路由，或忘了登记目录）`)

// ── 结果 ──────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`check:openapi 未通过（${failures.length} 项）：`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log(`check:openapi 通过：目录公开面 ${catalogPaths.size} 条路由与 docs/api/capability-api.openapi.yaml 完全一致；结构与 $ref 锚点完整`)
