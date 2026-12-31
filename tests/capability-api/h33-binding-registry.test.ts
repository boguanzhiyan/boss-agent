/**
 * H3-3 段 6：绑定登记表第七道门（P46）与装配缺省零写绑定（P42 前提）。
 *
 * - 绑定集含无实证工具 → validateCompensationBindings 抛错（进程拒启）
 * - 登记表实条目通过；serverDedupVerified='none' 视同缺失
 * - buildDebugWorkflowRuntime 缺省（不声明 compensation）→ caller/tools 皆 null
 * - 声明绑定但注册表缺实证 → 构造即抛错（fail-closed 先于运行期）
 */
import { describe, expect, it } from 'vitest'
import {
  COMPENSATION_BINDING_REGISTRY,
  BindingRegistryError,
  validateCompensationBindings,
} from '@boss-agent/capability-api/lib/compensation-binding-registry.js'
import { BOSS_AGENT_TOOL, BOSS_AGENT_TOOL_KIND } from '@boss-agent/contracts'

describe('H3-3 段 6：绑定登记表第七道门（P46）', () => {
  it('登记表中的工具通过校验，返回原集合', () => {
    const bound = new Set(['boss_agent_revoke_purchase_order'])
    expect(validateCompensationBindings(bound)).toBe(bound)
  })

  it('绑定集含无实证工具 → BindingRegistryError（进程拒启）', () => {
    expect(() => validateCompensationBindings(new Set(['boss_agent_revoke_purchase_order', 'boss_agent_not_in_registry']))).toThrow(BindingRegistryError)
    let missing: readonly string[] = []
    try {
      validateCompensationBindings(new Set(['boss_agent_not_in_registry']))
    } catch (e) {
      missing = (e as BindingRegistryError).missingTools
    }
    expect(missing).toEqual(['boss_agent_not_in_registry'])
  })

  it('serverDedupVerified=none 的条目视同缺失（防登记表空转）', () => {
    // 直接以契约表达：none 级别在注册表语义上不可绑定。
    // 用构造校验：若未来把某工具登记为 none，此测试强制它进不了绑定集。
    for (const [, entry] of COMPENSATION_BINDING_REGISTRY) {
      expect(entry.serverDedupVerified, entry.tool).not.toBe('none')
      expect(entry.evidence.length, entry.tool).toBeGreaterThan(0)
    }
  })

  it('kind 分级：撤销工具必须为 write（登记表与契约表一致，防漂移）', () => {
    expect(BOSS_AGENT_TOOL_KIND[BOSS_AGENT_TOOL.revokePurchaseOrder]).toBe('write')
    const entry = COMPENSATION_BINDING_REGISTRY.get(BOSS_AGENT_TOOL.revokePurchaseOrder)
    expect(entry?.kind).toBe('write')
    expect(entry?.idempotencyKey).toBe('engine-forwarded')
    expect(entry?.lookup).toBe('mock-verified')
  })

  it('C-4：正向建单工具不在登记表（本阶段只交付补偿撤销一条链）', () => {
    expect(COMPENSATION_BINDING_REGISTRY.has(BOSS_AGENT_TOOL.createPurchaseOrder)).toBe(false)
  })
})

// ── 装配缺省与第七道门在 buildDebugWorkflowRuntime 的落点 ────────────────────
describe('H3-3 段 6：装配注入点（buildDebugWorkflowRuntime）', () => {
  it('P46a 不声明 compensation → caller/tools 皆 null（零外呼缺省）', async () => {
    const { buildDebugWorkflowRuntime } = await import('@boss-agent/capability-api/lib/debug-workflow-runtime.js')
    const { ErpInventoryConnector } = await import('@boss-agent/domain-supply-chain')
    const { HttpClient } = await import('@boss-agent/connector-http')
    const { BossAgentStorage } = await import('@boss-agent/storage')
    const { loadMigrations } = await import('@boss-agent/storage/migrations')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')

    const dir = mkdtempSync(join(tmpdir(), 'h33-asm-'))
    try {
      const storage = BossAgentStorage.open(join(dir, 'wf.db'))
      const { WorkflowService, BUILTIN_PRESETS, PresetRegistry } = await import('@boss-agent/workflow-service')
      const svc = new WorkflowService({
        storage,
        referenceableTools: new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter((x): x is string => Boolean(x))),
      })
      const { MaterializationReconciler } = await import('@boss-agent/workflow-service')
      const erpConnector = new ErpInventoryConnector(new HttpClient({ connector: 't', baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }))
      const reconciler = new MaterializationReconciler(storage, svc.repositories.engineWorkflows)
      const runtime = buildDebugWorkflowRuntime(
        storage, svc, reconciler,
        { issuer: 'i', audience: 'a', secret: 's', kid: 'k' },
        { erp: erpConnector, stub: { async call() { return { httpStatus: 0, effect: 'uncertain' as const } } } },
      )
      expect(runtime.compensationCaller).toBeNull()
      expect(runtime.compensationTools).toBeNull()
      // lookup 缺省为 mock 契约 lookup（段 5 接线）
      expect(runtime.recovery).toBeDefined()
      storage.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P46b 声明绑定但注册表缺实证 → 构造即抛错（fail-closed 先于运行期）', async () => {
    const { buildDebugWorkflowRuntime } = await import('@boss-agent/capability-api/lib/debug-workflow-runtime.js')
    const { ErpInventoryConnector } = await import('@boss-agent/domain-supply-chain')
    const { HttpClient } = await import('@boss-agent/connector-http')
    const { BossAgentStorage } = await import('@boss-agent/storage')
    const { loadMigrations } = await import('@boss-agent/storage/migrations')
    const { WorkflowService, BUILTIN_PRESETS, PresetRegistry, MaterializationReconciler } = await import('@boss-agent/workflow-service')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const dir = mkdtempSync(join(tmpdir(), 'h33-asm2-'))
    try {
      const storage = BossAgentStorage.open(join(dir, 'wf.db'))
      const svc = new WorkflowService({
        storage,
        referenceableTools: new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter((x): x is string => Boolean(x))),
      })
      const erpConnector = new ErpInventoryConnector(new HttpClient({ connector: 't', baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }))
      const reconciler = new MaterializationReconciler(storage, svc.repositories.engineWorkflows)
      expect(() =>
        buildDebugWorkflowRuntime(
          storage, svc, reconciler,
          { issuer: 'i', audience: 'a', secret: 's', kid: 'k' },
          {
            erp: erpConnector,
            stub: { async call() { return { httpStatus: 0, effect: 'uncertain' as const } } },
            compensation: { registry: new Set(['boss_agent_unverified_tool']) },
          },
        ),
      ).toThrow(BindingRegistryError)
      storage.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
