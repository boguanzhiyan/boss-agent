import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkflowRepository } from '@boss-agent/workflow'

/**
 * 迁移 0008（阶段 D）：boss_agent_workflow_steps 表重建，扩展 step_type/status 取值域，
 * 新增条件守卫列与实例级 input_json。
 *
 * 重建是 SQLite 唯一可行的约束扩展方式（CHECK 不可 ALTER），且必须关闭外键
 * ——因此重点验证：既有数据与引用完整保留、新取值可用、迁移幂等。
 */

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const MIGRATIONS = loadMigrations(migrationsDir)

describe('迁移 0008：步骤类型 compute / 状态 skipped / 条件守卫列', () => {
  let dir: string
  let storage: BossAgentStorage

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mig-0008-'))
    storage = BossAgentStorage.open(join(dir, 'wf.db'))
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('0008 声明为重建迁移（加载器识别 -- boss-agent:rebuild-table 指令）', () => {
    const m = MIGRATIONS.find((x) => x.version === 8)
    expect(m).toBeDefined()
    expect(m!.rebuild).toBe(true)
    // 其它迁移不受影响（0037 知识空间重建 documents 表以扩 status CHECK，K2；
    // 0042 jobs 表重建放宽 file_id 可空——W4 阶段 0 L1 reembed job 形态；
    // 0046 确认表重建扩 action CHECK——连接级本体数据量门槛；
    // 0049 确认表重建扩 action CHECK——技能导入确认卡 skill.import；
    // 0051 确认表重建扩 action CHECK——Owner 行级范围发布与撤销确认卡；
    // 0053/0054 为既有确认卡迁移，0056 为插件确认卡动作扩展。
    // 这里只固定已知重建迁移集合，新增迁移不应让 0008 的历史契约断言失败。
    expect(MIGRATIONS.filter((x) => x.rebuild).map((x) => x.version)).toEqual(
      expect.arrayContaining([8, 12, 27, 28, 30, 31, 32, 37, 42, 46, 49, 51, 53, 54, 56]),
    )
  })

  it('从 0007 旧库升级：既有步骤/尝试/对账行与外键全部保留', () => {
    storage.runMigrations(MIGRATIONS.filter((m) => m.version <= 7))
    // 0007 库还没有 0008 的列：用原始 SQL 造旧数据（应用层仓储已按新 schema 读写）
    const wf = new WorkflowRepository(storage)
    const workflow = wf.createWorkflow({
      workflowDef: 'legacy@1#abcdefgh',
      defVersion: '1',
      subject: 'u1',
      tenant: 't1',
    })
    storage
      .prepare(
        `INSERT INTO boss_agent_workflow_steps
          (step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_hash,status,created_at,updated_at)
         VALUES ('legacy-step',?,1,'domain-tool','[]','boss_agent_query_stock','h','completed','x','x')`,
      )
      .run(workflow.workflowId)
    storage
      .prepare(
        `INSERT INTO boss_agent_workflow_attempts
          (attempt_id,workflow_id,step_id,call_id,attempt_no,dispatch_state,created_at,updated_at)
         VALUES ('a1',?,'legacy-step','c1',1,'confirmed_succeeded','2026-10-19T00:00:00Z','2026-10-19T00:00:00Z')`,
      )
      .run(workflow.workflowId)

    expect(storage.runMigrations(MIGRATIONS)).toBe(MIGRATIONS.filter((m) => m.version > 7).length)

    // 行与外键关系保留
    expect(wf.listSteps(workflow.workflowId).map((s) => s.stepId)).toEqual(['legacy-step'])
    const attempts = storage
      .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts WHERE step_id=?")
      .get('legacy-step')
    expect(attempts?.c).toBe(1)
    // 外键仍然生效（0008 重建没有丢掉 FK）
    expect(() =>
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_attempts
            (attempt_id,workflow_id,step_id,call_id,attempt_no,dispatch_state,created_at,updated_at)
           VALUES ('a2',?,'no-such-step','c2',1,'dispatched','x','x')`,
        )
        .run(workflow.workflowId),
    ).toThrow()
    expect(storage.runMigrations(MIGRATIONS)).toBe(0) // 幂等
  })

  it('新取值域生效：compute 步骤与 skipped 状态可写入，非法值仍被 CHECK 拒绝', () => {
    storage.runMigrations(MIGRATIONS)
    const wf = new WorkflowRepository(storage)
    const workflow = wf.createWorkflow({
      workflowDef: 'd@1#abcdefgh',
      defVersion: '1',
      subject: 'u1',
      tenant: 't1',
    })
    const compute = wf.addStep({
      workflowId: workflow.workflowId,
      seq: 1,
      stepType: 'compute',
      toolName: 'replenishment.evaluate',
      argumentsHash: 'h',
      conditionExpr: 'input.safetyStock > 0',
    })
    expect(compute.stepType).toBe('compute')
    expect(compute.conditionExpr).toBe('input.safetyStock > 0')

    const pending = wf.addStep({
      workflowId: workflow.workflowId,
      seq: 2,
      stepType: 'domain-tool',
      toolName: 't',
      argumentsHash: 'h2',
    })
    expect(wf.skipStep(pending.stepId)?.status).toBe('skipped')

    expect(() =>
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_steps
            (step_id,workflow_id,seq,step_type,arguments_hash,status,created_at,updated_at)
           VALUES ('bad',?,3,'not-a-type','h','pending','x','x')`,
        )
        .run(workflow.workflowId),
    ).toThrow()
    expect(() =>
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_steps
            (step_id,workflow_id,seq,step_type,arguments_hash,status,created_at,updated_at)
           VALUES ('bad2',?,4,'domain-tool','h','not-a-status','x','x')`,
        )
        .run(workflow.workflowId),
    ).toThrow()
  })

  it('skipped 计入"已终结"：全部 completed/skipped 时工作流 succeeded（非 waiting）', () => {
    storage.runMigrations(MIGRATIONS)
    const wf = new WorkflowRepository(storage)
    const workflow = wf.createWorkflow({
      workflowDef: 'd@1#abcdefgh',
      defVersion: '1',
      subject: 'u1',
      tenant: 't1',
    })
    const a = wf.addStep({ workflowId: workflow.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h' })
    const b = wf.addStep({
      workflowId: workflow.workflowId,
      seq: 2,
      stepType: 'domain-tool',
      argumentsHash: 'h2',
      dependsOn: [a.stepId],
    })
    // 真实调度路径：pending → ready →（认领后）running → completed
    wf.markReady(a.stepId)
    wf.claimStep(a.stepId, 'test-owner')
    wf.settleSucceeded(a.stepId)
    wf.markReady(b.stepId)
    wf.skipStep(b.stepId)
    expect(wf.getWorkflow(workflow.workflowId)?.status).toBe('succeeded')
  })

  it('实例级 input_json：物化写入后可读（input.* 引用来源）', () => {
    storage.runMigrations(MIGRATIONS)
    const wf = new WorkflowRepository(storage)
    const workflow = wf.createWorkflow({
      workflowDef: 'd@1#abcdefgh',
      defVersion: '1',
      subject: 'u1',
      tenant: 't1',
    })
    wf.setWorkflowInput(workflow.workflowId, '{"plant":"HB01"}')
    expect(wf.getWorkflow(workflow.workflowId)?.inputJson).toBe('{"plant":"HB01"}')
  })
})
