/**
 * H3-3 段 5：正向写分支 outcome 矩阵（P41）、真实 ErpOutcomeLookup
 * 只读负向（P43）与 C-1 修复回归。
 *
 * 全部走真实 HTTP（mock ERP）：调用器/lookup 产出以 mock requests[] 与
 * 服务端状态为准，不以调用次数代替网络事实。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HttpClient } from '@boss-agent/connector-http'
import { ErpInventoryConnector } from '@boss-agent/domain-supply-chain'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'
import { SupplyChainCaller } from '@boss-agent/capability-api/lib/supply-chain-caller.js'
import { ErpCompensationCaller, ErpOutcomeLookup } from '@boss-agent/capability-api/lib/erp-compensation-caller.js'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkflowRepository } from '@boss-agent/workflow'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

describe('H3-3 段 5：写 outcome 矩阵与 lookup（真实 HTTP）', () => {
  let server: MockInventoryServer
  let connector: ErpInventoryConnector
  let storage: BossAgentStorage
  let workflows: WorkflowRepository
  let dir: string

  beforeEach(async () => {
    server = await startMockInventoryServer()
    connector = new ErpInventoryConnector(new HttpClient({ connector: 't', baseUrl: server.url, apiKey: 'dev-mock-key' }))
    dir = mkdtempSync(join(tmpdir(), 'h33-caller-'))
    storage = BossAgentStorage.open(join(dir, 'wf.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    workflows = new WorkflowRepository(storage)
  })
  afterEach(async () => {
    await server.close().catch(() => undefined)
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 在引擎表中插一个最小的正向写步骤实例（caller 只依赖引擎行）。 */
  function seedWriteStep(toolName: string, inputJson: Record<string, unknown>, idempotencyKey: string | null): {
    workflowId: string
    stepId: string
    callId: string
  } {
    const workflowId = `wf-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    const now = new Date().toISOString()
    storage.prepare(
      `INSERT INTO boss_agent_workflow_instances (workflow_id, workflow_def, def_version, subject, tenant, status, cancel_requested, created_at, updated_at)
       VALUES (?,?,?,?,?,'running',0,?,?)`,
    ).run(workflowId, 't', '1', 'tester', 't-huabei', now, now)
    const stepId = `${workflowId}-s1`
    storage.prepare(
      `INSERT INTO boss_agent_workflow_steps (step_id, workflow_id, seq, step_type, tool_name, status, arguments_snapshot, arguments_hash, created_at, updated_at)
       VALUES (?,?,1,'domain-tool',?,'running',?,?,?,?)`,
    ).run(stepId, workflowId, toolName, JSON.stringify(inputJson), 'seed', now, now)
    const callId = `${workflowId}-c1`
    storage.prepare(
      `INSERT INTO boss_agent_workflow_attempts (attempt_id, workflow_id, step_id, call_id, attempt_no, dispatch_state, idempotency_key, created_at, updated_at)
       VALUES (?,?,?,?,1,'dispatched',?,?,?)`,
    ).run(`${stepId}-a1`, workflowId, stepId, callId, idempotencyKey, now, now)
    return { workflowId, stepId, callId }
  }

  function seedWorkflow(workflowId: string, status: string): void {
    const now = new Date().toISOString()
    storage.prepare(
      `INSERT INTO boss_agent_workflow_instances (workflow_id, workflow_def, def_version, subject, tenant, status, cancel_requested, created_at, updated_at)
       VALUES (?,?,?,?,?,?,0,?,?)`,
    ).run(workflowId, 't', '1', 'tester', 't-huabei', status, now, now)
  }

  const caller = () => new SupplyChainCaller(connector, workflows)

  it('P41-1 建单 201 → succeeded，出站键 == DB 键（P40 转发链断言）', async () => {
    const s = seedWriteStep('boss_agent_create_purchase_order', { plant: 'HB01', materialCode: 'M-1001', orderQty: 3, amount: 10, supplier: 's' }, 'wf:wf-x:step:s1')
    const outcome = await caller().call({ ...s, idempotencyKey: 'wf:wf-x:step:s1' })
    expect(outcome.effect).toBe('succeeded')
    expect(outcome.externalRef).toMatch(/^PO-/)
    expect(server.requests.at(-1)?.idempotencyKey).toBe('wf:wf-x:step:s1')
  })

  it('P41-2 建单同键重放 200 duplicated → succeeded + externalRef=原单', async () => {
    const s = seedWriteStep('boss_agent_create_purchase_order', { plant: 'HB01', materialCode: 'M-1001', orderQty: 3 }, 'wf:wf-y:step:s1')
    const c = caller()
    const first = await c.call({ ...s, idempotencyKey: 'wf:wf-y:step:s1' })
    expect(first.effect).toBe('succeeded')
    const replay = await c.call({ ...s, idempotencyKey: 'wf:wf-y:step:s1' })
    expect(replay.effect).toBe('succeeded')
    expect(replay.externalRef).toBe(first.externalRef)
    expect((replay.result as { duplicated: boolean }).duplicated).toBe(true)
  })

  it('P41-3 缺幂等键 → 调用器 fail-closed（零外呼）', async () => {
    const s = seedWriteStep('boss_agent_create_purchase_order', { plant: 'HB01', materialCode: 'M-1001' }, null)
    const outcome = await caller().call({ ...s, idempotencyKey: null })
    expect(outcome).toMatchObject({ effect: 'failed-no-side-effect', failureCode: 'missing-idempotency-key' })
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(0)
  })

  it('P41-4 上游 503 → uncertain（绝不臆断未生效）', async () => {
    server.setFault({ failNext: 1, status: 503 })
    const s = seedWriteStep('boss_agent_create_purchase_order', { plant: 'HB01', materialCode: 'M-1001' }, 'wf:wf-z:step:s1')
    const outcome = await caller().call({ ...s, idempotencyKey: 'wf:wf-z:step:s1' })
    expect(outcome.effect).toBe('uncertain')
  })

  it('P41-5 guard 解析失败（bad body）→ uncertain', async () => {
    server.setFault({ badBodyNext: 1 })
    const s = seedWriteStep('boss_agent_create_purchase_order', { plant: 'HB01', materialCode: 'M-1001' }, 'wf:wf-w:step:s1')
    const outcome = await caller().call({ ...s, idempotencyKey: 'wf:wf-w:step:s1' })
    expect(outcome.effect).toBe('uncertain')
  })

  it('P41-6 未注册工具 → uncertain（fail-closed 保持）', async () => {
    const s = seedWriteStep('boss_agent_not_a_tool', {}, 'wf:wf-v:step:s1')
    const outcome = await caller().call({ ...s, idempotencyKey: 'wf:wf-v:step:s1' })
    expect(outcome.effect).toBe('uncertain')
    expect(outcome.failureCode).toContain('unknown-tool')
  })

  it('P41-7 补偿撤销 200 → succeeded externalRef=收据；404 → failed-no-side-effect(not-found-safe)', async () => {
    // 先建一单（真实服务端状态）
    const created = await connector.createPurchaseOrder(
      { idempotencyKey: 'wf:wf-c:step:create', supplier: 's', amount: 1, plant: 'HB01', materialCode: 'M-1001', orderQty: 1 }, 't-huabei',
    )
    const compCaller = new ErpCompensationCaller(connector, workflows)
    seedWorkflow('wf-c', 'running')
    const base = {
      workflowId: 'wf-c', stepId: 's1', actionId: 'a1', originalCallId: 'oc1',
      originalExternalRef: created.orderNo, reverseTool: 'boss_agent_revoke_purchase_order',
      arguments: null, callId: 'cc1', idempotencyKey: 'comp:wf-c:s1:oc1',
    }
    const ok = await compCaller.compensate(base)
    expect(ok.effect).toBe('succeeded')
    expect(ok.externalRef).toMatch(/^REV-/)

    const missing = await compCaller.compensate({ ...base, originalExternalRef: 'PO-NOPE', callId: 'cc2', idempotencyKey: 'comp:wf-c:s1:oc2' })
    expect(missing).toMatchObject({ httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'upstream-4xx' })
  })

  it('P41-8 补偿撤销 5xx → uncertain；未知 reverseTool → uncertain（不猜端点）', async () => {
    seedWorkflow('wf-d', 'running')
    const compCaller = new ErpCompensationCaller(connector, workflows)
    server.setFault({ failNext: 1, status: 502 })
    const un = await compCaller.compensate({
      workflowId: 'wf-d', stepId: 's1', actionId: 'a1', originalCallId: 'oc1',
      originalExternalRef: 'PO-2026-1001', reverseTool: 'boss_agent_revoke_purchase_order',
      arguments: null, callId: 'cc1', idempotencyKey: 'comp:wf-d:s1:oc1',
    })
    expect(un.effect).toBe('uncertain')
    const unknownTool = await compCaller.compensate({
      workflowId: 'wf-d', stepId: 's1', actionId: 'a1', originalCallId: 'oc1',
      originalExternalRef: 'PO-2026-1001', reverseTool: 'boss_agent_some_other_reverse',
      arguments: null, callId: 'cc2', idempotencyKey: 'comp:wf-d:s1:oc2',
    })
    expect(unknownTool).toMatchObject({ effect: 'uncertain', failureCode: 'unknown-tool:boss_agent_some_other_reverse' })
    expect(server.requests.filter((r) => r.path.endsWith('/revoke'))).toHaveLength(1)
  })

  describe('ErpOutcomeLookup（P43 只读 + 四态）', () => {
    const lookup = () => new ErpOutcomeLookup(connector)

    it('P43a 按补偿键查已撤销 → found-success(收据)；全路径零 POST', async () => {
      const created = await connector.createPurchaseOrder(
        { idempotencyKey: 'wf:wf-l:step:create', supplier: 's', amount: 1, plant: 'HB01', materialCode: 'M-1001', orderQty: 1 }, 't-huabei',
      )
      await connector.revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-l:s1:oc1' }, 't-huabei')
      const postsBefore = server.requests.filter((r) => r.method === 'POST').length
      const res = await lookup().lookup({ externalSystem: 'mock-erp', idempotencyKey: 'comp:wf-l:s1:oc1', callId: 'x', externalRef: null, tenant: 't-huabei' })
      expect(res).toMatchObject({ kind: 'found-success' })
      expect((res as { externalRef: string }).externalRef).toMatch(/^REV-/)
      expect(server.requests.filter((r) => r.method === 'POST').length).toBe(postsBefore) // 零新增写
      expect(server.requests.at(-1)?.path.startsWith('/api/outcomes/')).toBe(true)
    })

    it('P43b 未登记键 → not-found-safe；缺租户 → unknown（fail-closed）', async () => {
      expect(await lookup().lookup({ externalSystem: 'm', idempotencyKey: 'comp:none:1:1', callId: 'x', externalRef: null, tenant: 't-huabei' }))
        .toEqual({ kind: 'not-found-safe' })
      expect(await lookup().lookup({ externalSystem: 'm', idempotencyKey: 'k', callId: 'x', externalRef: null }))
        .toEqual({ kind: 'unknown', reason: 'no-tenant-context' })
      expect(await lookup().lookup({ externalSystem: 'm', idempotencyKey: null, callId: 'x', externalRef: null, tenant: 't-huabei' }))
        .toEqual({ kind: 'unknown', reason: 'no-query-handle' })
    })

    it('P43c lookup 超时 → unknown（不外溢异常）', async () => {
      server.setFault({ latencyNext: 1, latencyMs: 1000 })
      const fastLookup = new ErpOutcomeLookup(new ErpInventoryConnector(new HttpClient({
        connector: 't', baseUrl: server.url, apiKey: 'dev-mock-key', timeoutMs: 50, maxRetries: 0, totalDeadlineMs: 200,
      })))
      const res = await fastLookup.lookup({ externalSystem: 'm', idempotencyKey: 'comp:wf-t:1:1', callId: 'x', externalRef: null, tenant: 't-huabei' })
      expect(res.kind).toBe('unknown')
    })

    it('P43d 按 externalRef 查已撤销单据 → found-success；未终局 → unknown', async () => {
      const created = await connector.createPurchaseOrder(
        { idempotencyKey: 'wf:wf-r:step:create', supplier: 's', amount: 1, plant: 'HB01', materialCode: 'M-1001', orderQty: 1 }, 't-huabei',
      )
      expect(await lookup().lookup({ externalSystem: 'm', idempotencyKey: null, callId: 'x', externalRef: created.orderNo, tenant: 't-huabei' }))
        .toMatchObject({ kind: 'unknown' }) // 单据在 PENDING，无撤销终局
      await connector.revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-r:s1:oc1' }, 't-huabei')
      expect(await lookup().lookup({ externalSystem: 'm', idempotencyKey: null, callId: 'x', externalRef: created.orderNo, tenant: 't-huabei' }))
        .toMatchObject({ kind: 'found-success' })
    })
  })
})
