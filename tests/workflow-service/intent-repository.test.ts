import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { IntentRepository, type CreateIntentInput } from '@boss-agent/workflow-service'

function openCtx() {
  const dir = mkdtempSync(join(tmpdir(), 'svc-intent-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  return { dir, storage, repo: new IntentRepository(storage) }
}

function seedInput(over: Partial<CreateIntentInput> = {}): CreateIntentInput {
  return {
    intentId: 'i1',
    defName: 'd',
    defVersion: 'v1',
    tenant: 't',
    subject: 'u1',
    createdBy: 'u1',
    argumentsHash: 'h1',
    ...over,
  }
}

/** 插入一个引擎实例行以满足 intents.engine_workflow_id 外键。 */
function seedEngineInstance(storage: BossAgentStorage, workflowId: string, tenant = 't') {
  storage.exec(`INSERT INTO boss_agent_workflow_instances
    (workflow_id,workflow_def,def_version,subject,tenant,status,cancel_requested,created_at,updated_at)
    VALUES ('${workflowId}','d@v1#i','v1','u1','${tenant}','running',0,'2026-10-19T00:00:00Z','2026-10-19T00:00:00Z')`)
}

describe('IntentRepository 状态机 CAS（T1–T8）', () => {
  let ctx: ReturnType<typeof openCtx>
  beforeEach(() => {
    ctx = openCtx()
  })
  afterEach(() => {
    ctx.storage.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  it('T1 create：落 created；同键同参幂等回放，同键异参冲突', () => {
    const r1 = ctx.repo.create(seedInput({ idempotencyKey: 'k1' }))
    expect(r1.outcome).toBe('created')
    // 客户端重试：新 intentId、同幂等键、同参数 → 回放
    const r2 = ctx.repo.create(seedInput({ intentId: 'i1-retry', idempotencyKey: 'k1' }))
    expect(r2.outcome).toBe('idempotent-replay')
    // 同键异参 → 冲突
    const r3 = ctx.repo.create(seedInput({ intentId: 'i1-conflict', idempotencyKey: 'k1', argumentsHash: 'h-different' }))
    expect(r3.outcome).toBe('idempotency-conflict')
    if (r3.outcome === 'idempotency-conflict') {
      expect(r3.existingIntentId).toBe('i1')
      expect(r3.existingArgumentsHash).toBe('h1')
    }
  })

  it('无幂等键不去重；跨租户/主体同键不冲突', () => {
    expect(ctx.repo.create(seedInput({ intentId: 'a' })).outcome).toBe('created')
    expect(ctx.repo.create(seedInput({ intentId: 'b' })).outcome).toBe('created')
    expect(ctx.repo.create(seedInput({ intentId: 'c', idempotencyKey: 'k' })).outcome).toBe('created')
    expect(ctx.repo.create(seedInput({ intentId: 'd', tenant: 't2', idempotencyKey: 'k' })).outcome).toBe('created')
    expect(ctx.repo.create(seedInput({ intentId: 'e', createdBy: 'u2', idempotencyKey: 'k' })).outcome).toBe('created')
  })

  it('T2 begin：created→materializing 并发只有一个拿到租约', () => {
    ctx.repo.create(seedInput())
    const a = ctx.repo.beginMaterialization('i1', true)
    expect(a.changed).toBe(true)
    const leaseA = a.changed ? a.lease : undefined
    expect(leaseA).toBeDefined()
    // 第二个 begin（已在 materializing）失败
    const b = ctx.repo.beginMaterialization('i1', true)
    expect(b.changed).toBe(false)
    if (!b.changed) expect(b.reason).toBe('phase-mismatch')
    const row = ctx.repo.get('i1')!
    expect(row.phase).toBe('materializing')
    expect(row.materializingOwner).toBe(leaseA!.owner)
  })

  it('T3 complete：必须 owner+token 匹配；旧持有者 token 失效不能置 started', () => {
    ctx.repo.create(seedInput())
    const begin = ctx.repo.beginMaterialization('i1', true)
    expect(begin.changed).toBe(true)
    const lease = begin.changed ? begin.lease! : (() => { throw new Error('no lease') })()

    // 错误 token
    const bad = ctx.repo.completeMaterialization('i1', { ...lease, token: 'forged' }, 'wf1')
    expect(bad.changed).toBe(false)
    if (!bad.changed) expect(bad.reason).toBe('lease-mismatch')
    expect(ctx.repo.get('i1')!.phase).toBe('materializing')

    // 正确凭证
    seedEngineInstance(ctx.storage, 'wf1')
    const ok = ctx.repo.completeMaterialization('i1', lease, 'wf1')
    expect(ok.changed).toBe(true)
    if (ok.changed) {
      expect(ok.intent.phase).toBe('started')
      expect(ok.intent.engineWorkflowId).toBe('wf1')
      expect(ok.intent.materializingOwner).toBeNull()
    }
  })

  it('T4 fail：持有者 CAS 置 start_failed 并清租约、留冲突明细', () => {
    ctx.repo.create(seedInput())
    const begin = ctx.repo.beginMaterialization('i1', true)
    const lease = begin.changed ? begin.lease! : (() => { throw new Error('no lease') })()
    const r = ctx.repo.failMaterialization('i1', lease, 'structure-mismatch', 'seq1 tool x!=y')
    expect(r.changed).toBe(true)
    if (r.changed) {
      expect(r.intent.phase).toBe('start_failed')
      expect(r.intent.failureCode).toBe('structure-mismatch')
      expect(r.intent.conflictDetail).toBe('seq1 tool x!=y')
      expect(r.intent.materializingToken).toBeNull()
    }
  })

  it('T5：start_failed→materializing 仅显式重试（fromCreated=false），created 不适用', () => {
    ctx.repo.create(seedInput())
    const begin = ctx.repo.beginMaterialization('i1', true)
    const lease = begin.changed ? begin.lease! : (() => { throw new Error('no lease') })()
    ctx.repo.failMaterialization('i1', lease, 'structure-mismatch', 'detail')

    // T5 显式重试
    const retry = ctx.repo.beginMaterialization('i1', false)
    expect(retry.changed).toBe(true)
    expect(retry.changed && retry.lease).toBeDefined()
    // T2（fromCreated）不能用于 start_failed
    const wrong = ctx.repo.beginMaterialization('i1', true)
    expect(wrong.changed).toBe(false)
  })

  it('续租：持有者成功；接管后旧凭证续租失败', () => {
    ctx.repo.create(seedInput())
    const begin = ctx.repo.beginMaterialization('i1', true, new Date(1000), 60_000)
    const lease = begin.changed ? begin.lease! : (() => { throw new Error('no lease') })()
    expect(lease.leaseUntil).toBe(61_000)
    expect(ctx.repo.renewMaterialization('i1', lease, new Date(30_000))).toBe(true)
    expect(ctx.repo.get('i1')!.materializingUntil).toBe(90_000)

    // 对账器接管过期租约
    const takeover = ctx.repo.takeOverStaleMaterialization('i1', new Date(200_000))
    expect(takeover.changed).toBe(true)
    // 旧凭证续租失败
    expect(ctx.repo.renewMaterialization('i1', lease, new Date(200_000))).toBe(false)
  })

  it('takeOver：未过期不接管；过期换发新凭证且仅一个 CAS 成功', () => {
    ctx.repo.create(seedInput())
    const begin = ctx.repo.beginMaterialization('i1', true, new Date(0), 60_000)
    expect(begin.changed).toBe(true)
    // 未过期
    const early = ctx.repo.takeOverStaleMaterialization('i1', new Date(10_000))
    expect(early.changed).toBe(false)
    if (!early.changed) expect(early.reason).toBe('lease-mismatch')
    // 过期
    const late = ctx.repo.takeOverStaleMaterialization('i1', new Date(70_000))
    expect(late.changed).toBe(true)
    const lateAgain = ctx.repo.takeOverStaleMaterialization('i1', new Date(70_000))
    // 第二次：刚换发的租约 until 更晚，不匹配过期
    expect(lateAgain.changed).toBe(false)
  })

  it('listStaleMaterializing 只返回过期 materializing', () => {
    ctx.repo.create(seedInput({ intentId: 'i1' }))
    ctx.repo.create(seedInput({ intentId: 'i2' }))
    ctx.repo.beginMaterialization('i1', true, new Date(0), 60_000)
    ctx.repo.beginMaterialization('i2', true, new Date(0), 60_000)
    const stale = ctx.repo.listStaleMaterializing(new Date(70_000)).map((r) => r.intentId).sort()
    expect(stale).toEqual(['i1', 'i2'])
    expect(ctx.repo.listStaleMaterializing(new Date(-1))).toHaveLength(0)
  })

  it('T6/T7/T8 取消迁移：created→cancelled；started→cancel_requested→cancelled；非法前置失败', () => {
    // created 直接取消
    ctx.repo.create(seedInput({ intentId: 'c1' }))
    expect(ctx.repo.cancelCreated('c1').changed).toBe(true)
    expect(ctx.repo.cancelCreated('c1').changed).toBe(false) // 已 cancelled

    // started 路径
    ctx.repo.create(seedInput({ intentId: 'c2' }))
    const b = ctx.repo.beginMaterialization('c2', true)
    const lease = b.changed ? b.lease! : (() => { throw new Error('no lease') })()
    seedEngineInstance(ctx.storage, 'wf2')
    expect(ctx.repo.completeMaterialization('c2', lease, 'wf2').changed).toBe(true)
    expect(ctx.repo.requestStartedCancel('c2').changed).toBe(true)
    expect(ctx.repo.get('c2')!.phase).toBe('cancel_requested')
    // 不能跳过
    expect(ctx.repo.cancelCreated('c2').changed).toBe(false)
    expect(ctx.repo.completeCancel('c2').changed).toBe(true)
    expect(ctx.repo.get('c2')!.phase).toBe('cancelled')
  })

  it('getInTenant 跨租户隔离；listByTenant 限租户', () => {
    ctx.repo.create(seedInput({ intentId: 'a', tenant: 't1' }))
    ctx.repo.create(seedInput({ intentId: 'b', tenant: 't2' }))
    expect(ctx.repo.getInTenant('a', 't2')).toBeNull()
    expect(ctx.repo.listByTenant('t1').map((r) => r.intentId)).toEqual(['a'])
  })

  it('不存在意图：get null；CAS 返回 not-found', () => {
    expect(ctx.repo.get('nope')).toBeNull()
    expect(ctx.repo.cancelCreated('nope').changed).toBe(false)
    const r = ctx.repo.cancelCreated('nope')
    if (!r.changed) expect(r.reason).toBe('not-found')
  })
})
