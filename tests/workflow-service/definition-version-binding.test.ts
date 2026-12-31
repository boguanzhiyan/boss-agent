/**
 * 阶段 1 验收：版本绑定与"只加定义不改引擎"守护。
 *
 * 计划 §三.阶段1 验收标准：
 *   - v1 实例创建后注册 v2，旧意图仍按 v1 物化并完成；
 *   - 新增流程 = 只加 presets 常量：调度器/执行器/路由源码零改动
 *     （静态守护：断言这些文件不含"认识具体流程名"的代码路径）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkflowRepository } from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  PresetRegistry,
  WorkflowService,
  type PresetDefinition,
} from '@boss-agent/workflow-service'

const caller: CallerContext = {
  subject: 'u1',
  tenant: 't1',
  dataScopes: [],
  permissions: ['workflow:start', 'workflow:read'],
  source: 'development-config',
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(presets: readonly PresetDefinition[], storage?: BossAgentStorage) {
  const dir = mkdtempSync(join(tmpdir(), 'def-version-'))
  dirs.push(dir)
  const owned = !storage
  const db = storage ?? BossAgentStorage.open(join(dir, 'wf.db'))
  db.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({
    storage: db,
    referenceableTools: allTools,
    presets: new PresetRegistry(presets),
  })
  return { dir, db, owned, service, engine: new WorkflowRepository(db) }
}

/** stock-query 的单步透传定义复制：两个版本只有 description 不同，结构完全一致。 */
function stockQuery(version: string, marker: string): PresetDefinition {
  const src = BUILTIN_PRESETS.find((p) => p.defName === 'stock-query')!
  const cloned = JSON.parse(JSON.stringify(src)) as PresetDefinition
  cloned.defVersion = version
  cloned.description = `stock-query ${marker}`
  return cloned
}

describe('阶段 1 验收：版本绑定', () => {
  it('v1 意图创建并物化后注册 v2：v1 实例仍按 v1 步骤结构完整执行', () => {
    const v1 = stockQuery('1', 'v1')
    const dir = mkdtempSync(join(tmpdir(), 'def-version-'))
    dirs.push(dir)
    const storage = BossAgentStorage.open(join(dir, 'wf.db'))
    storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
    try {
      // 先只注册 v1 并创建意图
      const ctx1 = setup([v1], storage)
      const created = ctx1.service.create({ defName: 'stock-query' }, caller)
      const intentIdV1 = created.intentId
      expect(intentIdV1).toBeTruthy()

      // "注册 v2 后重启服务"：同一 storage（意图行持久），新注册表含 v1+v2
      const v2 = stockQuery('2', 'v2')
      const ctx2 = setup([v1, v2], storage)

      // 最新版本现在是 2，但 v1 意图已固定 defVersion=1
      const row = storage
        .prepare('SELECT def_version FROM boss_agent_workflow_intents WHERE intent_id=?')
        .get(intentIdV1) as { def_version: string }
      expect(row.def_version).toBe('1')

      // start（物化）仍按 v1 解析定义并完成
      const started = ctx2.service.start(intentIdV1, caller)
      expect(started.phase).toBe('started')
      const wf = storage
        .prepare('SELECT workflow_def, def_version FROM boss_agent_workflow_instances WHERE workflow_id=?')
        .get(started.engineWorkflowId!) as { workflow_def: string; def_version: string }
      expect(wf.workflow_def.startsWith('stock-query@1#')).toBe(true)
      expect(wf.def_version).toBe('1')
      // 步骤结构来自 v1 定义（单步、透传）——v2 的注册不影响
      const steps = ctx2.engine.listSteps(started.engineWorkflowId!)
      expect(steps).toHaveLength(1)
      expect(steps[0]!.stepType).toBe('domain-tool')
    } finally {
      storage.close()
    }
  })

  it('不传 defVersion 时 latest 取数值最大版本（10 > 9，字符串比较缺陷回归）', () => {
    const presets = ['1', '2', '10'].map((v) => stockQuery(v, `v${v}`))
    const ctx = setup(presets)
    try {
      // create 不带版本 → 落到数值最大的 10（旧实现会选 '2'）
      const created = ctx.service.create({ defName: 'stock-query' }, caller)
      const row = ctx.db
        .prepare('SELECT def_version FROM boss_agent_workflow_intents WHERE intent_id=?')
        .get(created.intentId) as { def_version: string }
      expect(row.def_version).toBe('10')
    } finally {
      ctx.db.close()
    }
  })
})

describe('阶段 1 验收：新增流程只加定义，不改执行路径', () => {
  it('调度器/执行器/引擎仓库源码不引用任何具体流程名或业务工具名', () => {
    // 通用性守护：执行路径必须对"流程叫什么、用什么工具"完全无感。
    // 若未来某人在调度器里写了 if (defName === '...')，这里会先红。
    const engineDir = fileURLToPath(new URL('../../packages/boss-agent-workflow/src/', import.meta.url))
    const engineFiles = [
      'workflow-scheduler.ts',
      'step-executor.ts',
      'workflow-repository.ts',
      'scheduler-support.ts',
    ]
    const banned = [
      /inventory-replenishment/,
      /boss_agent_query_/,
      /stock-query/,
      /purchase-order/,
      /replenishment/i,
    ]
    for (const f of engineFiles) {
      const text = readFileSync(join(engineDir, f), 'utf8')
      for (const re of banned) {
        expect(text.match(re), `${f} 出现业务名 ${re}`).toBeNull()
      }
    }
  })

  it('正式路由层同样不含具体流程名（流程只活在 presets.ts 与其常量消费者）', () => {
    const routesText = readFileSync(
      fileURLToPath(new URL('../../apps/capability-api/src/workflow-routes.ts', import.meta.url)),
      'utf8',
    )
    for (const re of [/inventory-replenishment/, /stock-query/, /replenishment/i]) {
      expect(routesText.match(re)).toBeNull()
    }
  })
})
