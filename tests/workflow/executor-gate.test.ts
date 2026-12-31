import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  ReconciliationRepository,
  StepExecutor,
  WorkflowRepository,
  type ExternalCaller,
} from '@boss-agent/workflow'
import { fileURLToPath } from 'node:url'
import { startMockErp, type MockHooks } from './mock-erp.js'

function storageWithMigrations() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-exec-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  return { dir, storage }
}

/** 通过真实 HTTP 调 Mock ERP 的 ExternalCaller（在网络边界计数）。 */
function httpCaller(mock: MockHooks): ExternalCaller {
  return {
    async call({ callId, idempotencyKey }) {
      const res = await fetch(`${mock.baseUrl()}/api/execute`, {
        method: 'POST',
        // C-3 对齐：建单契约要求租户自报头（缺头 400，不再静默建单）
        headers: { 'content-type': 'application/json', 'x-call-id': callId, 'x-bossagent-tenant': 't-dev' },
        body: JSON.stringify({ idempotencyKey }),
      })
      if (res.status === 422) {
        // 外部明确拒绝；测试 Mock 契约表示"未产生副作用"
        return { httpStatus: res.status, effect: 'failed-no-side-effect', failureCode: 'rejected' }
      }
      if (!res.ok) return { httpStatus: res.status, effect: 'uncertain', failureCode: `http-${res.status}` }
      const body = (await res.json()) as { ref?: string }
      return { httpStatus: res.status, effect: 'succeeded', externalRef: body.ref ?? null }
    },
  }
}

describe('执行器 + 本地门禁 + 真实 Mock HTTP', () => {
  let dir: string
  let storage: BossAgentStorage
  let workflows: WorkflowRepository
  let attempts: AttemptRepository
  let recon: ReconciliationRepository
  let mock: MockHooks

  beforeEach(async () => {
    ;({ dir, storage } = storageWithMigrations())
    workflows = new WorkflowRepository(storage)
    attempts = new AttemptRepository(storage)
    recon = new ReconciliationRepository(storage)
    mock = await startMockErp()
  })
  afterEach(async () => {
    await mock.close()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function seed(workflowDef = 'd') {
    const w = workflows.createWorkflow({ workflowDef, defVersion: 'v1', subject: 'u1', tenant: 't-dev' })
    const s = workflows.addStep({
      workflowId: w.workflowId,
      seq: 1,
      stepType: 'domain-tool',
      toolName: 'create-requisition',
      argumentsHash: 'h',
      failurePolicy: 'retry',
    })
    workflows.markReady(s.stepId)
    return { w, step: s }
  }

  function newStepExecutor(caller: ExternalCaller) {
    return new StepExecutor(workflows, attempts, caller, {
      storage,
      repo: recon,
      externalSystem: 'test',
      dueInMs: 24 * 60 * 60 * 1000,
    })
  }

  it('场景1：认领→门禁→外呼成功，真实 HTTP 恰好 1 次', async () => {
    const { step } = seed()
    mock.setMode({ kind: 'success', ref: 'PO-OK' })
    const exec = newStepExecutor(httpCaller(mock))
    const result = await exec.executeOnce(step.stepId, 'A', { idempotencyKey: 'KEY-1' })
    expect(result.attempted).toBe(true)
    expect(result.outcome?.effect).toBe('succeeded')
    expect(mock.count()).toBe(1)
    expect(attempts.listByStep(step.stepId)[0]).toMatchObject({
      dispatchState: 'confirmed_succeeded',
      externalRef: 'PO-OK',
      idempotencyKey: 'KEY-1',
    })
  })

  it('场景2：两个执行者竞争，只有一个派发并外呼（HTTP 总数=1）', async () => {
    const { step } = seed()
    mock.setMode({ kind: 'success' })
    const execA = newStepExecutor(httpCaller(mock))
    const execB = newStepExecutor(httpCaller(mock))
    const [ra, rb] = await Promise.all([
      execA.executeOnce(step.stepId, 'A', { idempotencyKey: 'K' }),
      execB.executeOnce(step.stepId, 'B', { idempotencyKey: 'K' }),
    ])
    const winners = [ra, rb].filter((r) => r.attempted)
    expect(winners).toHaveLength(1)
    expect([ra, rb].filter((r) => r.gateDenied)).toHaveLength(1)
    expect(mock.count()).toBe(1)
  })

  it('场景3：旧执行者租约被接管后，本地门禁拒绝其外呼；接管者不替旧 attempt 重发', async () => {
    const { step } = seed()
    mock.setMode({ kind: 'success' })
    const execB = newStepExecutor(httpCaller(mock))

    // A 在 T0 完成认领+派发（拿到旧 token），随后"暂停"（不执行 HTTP）
    const t0 = new Date('2026-01-01T00:00:00Z')
    const claimA = workflows.claimStep(step.stepId, 'A', t0)!
    const attA = attempts.createAndDispatch(
      { workflowId: step.workflowId, stepId: step.stepId, idempotencyKey: 'K' },
      claimA.leaseToken,
      t0,
    )!

    // 租约过期，B 在 T2 尝试执行：步骤可被接管，但已有在途 attempt → 不重复派发、不外呼
    const t2 = new Date('2026-01-01T00:02:00Z')
    const rb = await execB.executeOnce(step.stepId, 'B', { idempotencyKey: 'K', now: t2 })
    expect(rb.attempted).toBe(false)
    expect(rb.gateDenied).toBe('dispatch-already-exists')
    expect(mock.count()).toBe(0)

    // A 延迟恢复：用旧 token 过门禁必须被拒（owner/token 已变）
    const { DispatchGate, GateDeniedError } = await import('@boss-agent/workflow')
    const gate = new DispatchGate(workflows, attempts)
    expect(() =>
      gate.assertDispatchStillValid({ stepId: step.stepId, owner: 'A', leaseToken: claimA.leaseToken, now: t2 }),
    ).toThrow(GateDeniedError)

    // 旧 attempt 仍在（待回查/对账），没有产生第二次派发
    expect(attA.dispatchState).toBe('dispatched')
    expect(attempts.listByStep(step.stepId)).toHaveLength(1)
    expect(mock.count()).toBe(0)
  })

  it('场景4：同 owner 重新认领取代旧 token，旧 token 过门禁失败', async () => {
    const { step } = seed()
    const t1 = workflows.claimStep(step.stepId, 'A', new Date('2026-01-01T00:00:00Z'))!
    const t2 = workflows.claimStep(step.stepId, 'A', new Date('2026-01-01T00:00:30Z'))!
    // 用当前 token 派发一个 attempt（门禁需要匹配的在途尝试）
    attempts.createAndDispatch({ workflowId: step.workflowId, stepId: step.stepId }, t2.leaseToken, new Date('2026-01-01T00:00:30Z'))
    const { DispatchGate, GateDeniedError } = await import('@boss-agent/workflow')
    const gate = new DispatchGate(workflows, attempts)
    expect(() =>
      gate.assertDispatchStillValid({ stepId: step.stepId, owner: 'A', leaseToken: t1.leaseToken }),
    ).toThrow(GateDeniedError)
    expect(() =>
      gate.assertDispatchStillValid({
        stepId: step.stepId,
        owner: 'A',
        leaseToken: t2.leaseToken,
        now: new Date('2026-01-01T00:00:31Z'),
      }),
    ).not.toThrow()
  })

  it('场景5：外部明确失败且契约保证无副作用 → confirmed_failed；重试是新 attempt/新 callId 但复用幂等键', async () => {
    const { step } = seed()
    mock.setMode({ kind: 'business-failed' })
    const exec = newStepExecutor(httpCaller(mock))
    const r1 = await exec.executeOnce(step.stepId, 'A', { idempotencyKey: 'STABLE-KEY' })
    expect(r1.outcome?.effect).toBe('failed-no-side-effect')
    expect(attempts.listByStep(step.stepId)[0]).toMatchObject({
      dispatchState: 'confirmed_failed',
      idempotencyKey: 'STABLE-KEY',
    })

    // 第二次执行（上层失败策略允许）：新 attempt、新 callId、相同幂等键
    // 将步骤重新置 ready（模拟调度器重试；执行器本身不做此决定）
    storage.prepare("UPDATE boss_agent_workflow_steps SET status='ready', lease_owner=NULL, lease_token=NULL, lease_until=NULL WHERE step_id=?").run(step.stepId)
    const r2 = await exec.executeOnce(step.stepId, 'A', { idempotencyKey: 'STABLE-KEY' })
    expect(r2.attempted).toBe(true)
    const all = attempts.listByStep(step.stepId)
    expect(all).toHaveLength(2)
    expect(new Set(all.map((a) => a.callId)).size).toBe(2)
    expect(all.every((a) => a.idempotencyKey === 'STABLE-KEY')).toBe(true)
  })

  it('场景6：外部结果不确定（hang/超时）→ uncertain/blocked，不产生第二次外呼', async () => {
    const { step } = seed()
    mock.setMode({ kind: 'hang' })
    // hang 不响应：用一个会快速超时的 caller 模拟
    const uncertainCaller: ExternalCaller = {
      async call({ callId, idempotencyKey }) {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 50)
        try {
          await fetch(`${mock.baseUrl()}/api/execute`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-call-id': callId },
            body: JSON.stringify({ idempotencyKey }),
            signal: ctrl.signal,
          })
          return { httpStatus: 200, effect: 'succeeded' }
        } catch {
          return { httpStatus: 0, effect: 'uncertain', failureCode: 'timeout' }
        } finally {
          clearTimeout(timer)
        }
      },
    }
    const exec = newStepExecutor(uncertainCaller)
    const r = await exec.executeOnce(step.stepId, 'A', { idempotencyKey: 'K' })
    expect(r.outcome?.effect).toBe('uncertain')
    expect(attempts.listByStep(step.stepId)[0].dispatchState).toBe('uncertain')
    // 执行器不自动重试：仍只有这一个 attempt、一次真实 HTTP
    expect(attempts.listByStep(step.stepId)).toHaveLength(1)
    // hang 的 mock 收到了 1 次请求（连接已建立）
    expect(mock.count()).toBe(1)
  })

  it('场景7：外部幂等去重由 Mock 服务端实现——重复键只创建一张单据', async () => {    const { w, step } = seed()
    mock.setMode({ kind: 'idempotent-create' })
    const exec = newStepExecutor(httpCaller(mock))
    // 第一次成功
    const r1 = await exec.executeOnce(step.stepId, 'A', { idempotencyKey: 'BUSINESS-KEY-1' })
    expect(r1.outcome?.externalRef).toBe('DOC-1')

    // 模拟"不确定后重试"：新步骤尝试携带同一业务幂等键
    const s2 = workflows.addStep({ workflowId: w.workflowId, seq: 2, stepType: 'domain-tool', argumentsHash: 'h2', failurePolicy: 'retry' })
    workflows.markReady(s2.stepId)
    const r2 = await exec.executeOnce(s2.stepId, 'A', { idempotencyKey: 'BUSINESS-KEY-1' })
    expect(r2.attempted).toBe(true)

    // Mock 收到两次 HTTP，但外部只创建一张单据（第二次返回 replay）
    expect(mock.count()).toBe(2)
    const refs = mock.requests().map(() => null)
    expect(refs).toHaveLength(2)
    // 第二次的 ref 仍是 DOC-1（通过真实 HTTP 响应取得，不是本地推断）
    expect(r2.outcome?.externalRef).toBe('DOC-1')
  })

  it('场景8（门禁能力边界）：A 越过门禁后暂停→B 接管→A 恢复；外部无幂等可能重复，有幂等只建一张单', async () => {
    const { step } = seed()
    mock.setMode({ kind: 'idempotent-create' })

    // 构造"A 已认领+派发+通过门禁，但尚未发 HTTP 就暂停"
    const claimA = workflows.claimStep(step.stepId, 'A')!
    const attA = attempts.createAndDispatch(
      { workflowId: step.workflowId, stepId: step.stepId, idempotencyKey: 'SAME-KEY' },
      claimA.leaseToken,
    )!
    const { DispatchGate } = await import('@boss-agent/workflow')
    const gate = new DispatchGate(workflows, attempts)
    // A 在自己的令牌有效期内通过了门禁
    gate.assertDispatchStillValid({ stepId: step.stepId, owner: 'A', leaseToken: claimA.leaseToken })

    // A 暂停（不发 HTTP）；租约过期后 B 接管
    const later = new Date(Date.now() + 120_000)
    const claimB = workflows.claimStep(step.stepId, 'B', later)!
    // B 不能替旧 attempt 重发（在途保护）；这里模拟 B 为恢复后新建的执行——
    // 真正重复窗口是 A 醒来绕过 DB 直接发 HTTP。用真实 HTTP 模拟 A/B 各发一次相同键：
    async function rawHttp(idempotencyKey: string, callId: string) {
      const res = await fetch(`${mock.baseUrl()}/api/execute`, {
        method: 'POST',
        // C-3 对齐：建单契约要求租户自报头（缺头 400，不再静默建单）
        headers: { 'content-type': 'application/json', 'x-call-id': callId, 'x-bossagent-tenant': 't-dev' },
        body: JSON.stringify({ idempotencyKey }),
      })
      return res.json() as Promise<{ ref: string; duplicated?: boolean }>
    }
    const respA = await rawHttp('SAME-KEY', attA.callId)
    const respB = await rawHttp('SAME-KEY', claimB.step.stepId + '-recovery')

    // 网络层确实收到 2 次 HTTP（本地门禁无法抹掉这个窗口）
    expect(mock.count()).toBe(2)
    // 但外部系统用幂等键去重，只创建一张单据，第二次是 replay
    expect(respA.ref).toBe('DOC-1')
    expect(respB.ref).toBe('DOC-1')
    expect(respB.duplicated).toBe(true)

    // 对照：若外部不支持幂等（success 模式不按键去重），同键会被当成两次独立处理——
    // 因此无幂等契约时该窗口只能 blocked，不能自动重试（场景6 已验证阻断行为）。
  })
})
