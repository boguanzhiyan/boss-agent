import { canonicalHash, canonicalize } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import { WorkflowRepository, type StepInstance } from '@boss-agent/workflow'
import type { IntentRepository } from './intent-repository.js'
import type { IntentRow, MaterializationLease } from './types.js'
import type { WorkflowAuditRepository } from './workflow-audit-repository.js'
import type { PresetDefinition, PresetStep } from './presets.js'

/** 04 §4.1 关联标识格式守卫。 */
export const MARKER_PATTERN = /^[a-z0-9][a-z0-9-]*@[A-Za-z0-9][A-Za-z0-9.\-]*#[A-Za-z0-9_-]{8,}$/

export function buildMarker(defName: string, defVersion: string, intentId: string): string {
  return `${defName}@${defVersion}#${intentId}`
}

export type MaterializeOutcome =
  | { ok: true; engineWorkflowId: string }
  | { ok: false; failureCode: string; conflictDetail: string }

function stepArgumentsHash(step: PresetStep, inputArguments: unknown): string {
  return canonicalHash(resolveStepArguments(step, inputArguments))
}

/** 步骤实参：passInput 透传工作流入参，否则用预设静态参数。 */
function resolveStepArguments(step: PresetStep, inputArguments: unknown): unknown {
  return step.passInput ? (inputArguments ?? {}) : (step.arguments ?? null)
}

/**
 * 纯引擎物化：把一个已获得租约的意图物化为引擎实例 + 步骤。
 * 不触碰服务层 phase/审计（由 MaterializationReconciler 包 T3/T4）。
 *
 * 竞态边界（04 §3.2.1）：token CAS 不 fencing 引擎写；同 seq 重复由
 * UNIQUE(workflow_id, seq) 在 DB 层拦截，撞约束后重读比对：一致复用，
 * 不一致报结构冲突。绝不盲插、绝不删改引擎行。
 */
export class EngineMaterializer {
  constructor(
    private readonly storage: BossAgentStorage,
    private readonly engineWorkflows: WorkflowRepository,
  ) {}

  materialize(intent: IntentRow, preset: PresetDefinition): MaterializeOutcome {
    // 阶段 E：参数化步骤的实参来自意图 arguments_json（create 时持久化）
    let inputArguments: unknown = null
    if (intent.argumentsJson) {
      try {
        inputArguments = JSON.parse(intent.argumentsJson) as unknown
      } catch {
        return { ok: false, failureCode: 'arguments-invalid', conflictDetail: 'intent arguments_json is not valid JSON' }
      }
    }
    return this.materializeWithArgs(intent, preset, inputArguments)
  }

  private materializeWithArgs(intent: IntentRow, preset: PresetDefinition, inputArguments: unknown): MaterializeOutcome {
    const marker = buildMarker(intent.defName, intent.defVersion, intent.intentId)
    if (!MARKER_PATTERN.test(marker)) {
      return { ok: false, failureCode: 'bad-marker', conflictDetail: `illegal workflowDef marker: ${marker}` }
    }

    const instances = this.storage
      .prepare<{ workflow_id: string }>('SELECT workflow_id FROM boss_agent_workflow_instances WHERE workflow_def=?')
      .all(marker)
    if (instances.length > 1) {
      return {
        ok: false,
        failureCode: 'ambiguous-engine-instance',
        conflictDetail: `marker ${marker} matched ${instances.length} engine instances`,
      }
    }

    let workflowId: string
    if (instances.length === 1) {
      workflowId = instances[0].workflow_id
    } else {
      const wf = this.engineWorkflows.createWorkflow({
        workflowDef: marker,
        defVersion: intent.defVersion,
        subject: intent.subject,
        tenant: intent.tenant,
        sessionId: intent.sessionId ?? undefined,
      })
      workflowId = wf.workflowId
    }

    // 阶段 D：工作流级入参写入引擎实例（input.<field> 引用来源）。
    // 引用解析在执行期进行，这里只存原始入参；重复物化时同一值幂等覆盖。
    if (inputArguments !== null && inputArguments !== undefined) {
      this.engineWorkflows.setWorkflowInput(workflowId, canonicalize(inputArguments))
    }

    const existing = this.engineWorkflows.listSteps(workflowId)
    const bySeq = new Map<number, StepInstance>(existing.map((s) => [s.seq, s]))
    // 已存在步骤的 step_id → seq（用于把引擎 depends_on 反解为 seq 做结构比对）
    const idToSeq = new Map<string, number>(existing.map((s) => [s.stepId, s.seq]))
    // seq → 引擎 step_id（定义依赖映射；含本轮新增与历史已有）
    const seqToEngineId = new Map<number, string>(existing.map((s) => [s.seq, s.stepId]))

    for (const step of [...preset.steps].sort((a, b) => a.seq - b.seq)) {
      const argsHash = stepArgumentsHash(step, inputArguments)
      const resolvedArgs = resolveStepArguments(step, inputArguments)
      const depSeqs = [...(step.dependsOnSeq ?? [])].sort((a, b) => a - b)
      const found = bySeq.get(step.seq)

      if (found) {
        const cmp = this.compareStep(found, step, argsHash, depSeqs, idToSeq)
        if (cmp) {
          return {
            ok: false,
            failureCode: 'structure-mismatch',
            conflictDetail: `seq=${step.seq} ${cmp} (definition vs engine)`,
          }
        }
        continue
      }

      // 防御路径：定义期守门已拒绝指向不存在/更大 seq 的依赖（dependency-missing/
      // dependency-order）。走到这里说明有自定义注册表绕过了构造期校验，
      // 按结构冲突收敛为 start_failed，而不是让 HTTP 500。
      let missingDep: number | null = null
      for (const depSeq of depSeqs) {
        if (!seqToEngineId.has(depSeq)) {
          missingDep = depSeq
          break
        }
      }
      if (missingDep !== null) {
        return {
          ok: false,
          failureCode: 'structure-mismatch',
          conflictDetail: `seq=${step.seq} dependency points to missing seq ${missingDep} (def ${intent.defName})`,
        }
      }
      const dependsOnEngineIds = depSeqs.map((depSeq) => seqToEngineId.get(depSeq)!)

      try {
        const created = this.engineWorkflows.addStep({
          workflowId,
          seq: step.seq,
          stepType: step.stepType,
          toolName: step.toolName,
          dependsOn: dependsOnEngineIds,
          argumentsSnapshot: canonicalize(resolvedArgs),
          argumentsHash: argsHash,
          failurePolicy: step.failurePolicy,
          conditionExpr: step.conditionExpr ?? null,
          compensationJson: step.compensation ? canonicalize(step.compensation) : null,
        })
        seqToEngineId.set(step.seq, created.stepId)
        idToSeq.set(created.stepId, step.seq)
        bySeq.set(step.seq, created)
      } catch (error) {
        // UNIQUE(workflow_id, seq)：并发交错下另一持有者先插入。重读比对。
        if (!isUniqueViolation(error)) throw error
        const refreshed = this.engineWorkflows.listSteps(workflowId).find((s) => s.seq === step.seq)
        if (!refreshed) throw error // 约束失败但查不到行：非预期，上抛
        const cmp = this.compareStep(refreshed, step, argsHash, depSeqs, new Map(this.engineWorkflows.listSteps(workflowId).map((s) => [s.stepId, s.seq])))
        if (cmp) {
          return {
            ok: false,
            failureCode: 'structure-mismatch',
            conflictDetail: `seq=${step.seq} ${cmp} after unique-collision (definition vs engine)`,
          }
        }
        seqToEngineId.set(step.seq, refreshed.stepId)
        bySeq.set(step.seq, refreshed)
      }
    }

    // 反向检查：引擎中存在定义里没有的步骤 → 结构冲突
    const defSeqs = new Set(preset.steps.map((s) => s.seq))
    for (const engineStep of this.engineWorkflows.listSteps(workflowId)) {
      if (!defSeqs.has(engineStep.seq)) {
        return {
          ok: false,
          failureCode: 'structure-mismatch',
          conflictDetail: `engine has undefined step seq=${engineStep.seq} tool=${engineStep.toolName}`,
        }
      }
    }

    return { ok: true, engineWorkflowId: workflowId }
  }

  /** 六字段比对；返回 null 表示一致，否则返回差异描述。 */
  private compareStep(
    engineStep: StepInstance,
    defStep: PresetStep,
    argsHash: string,
    depSeqs: number[],
    idToSeq: Map<string, number>,
  ): string | null {
    if (engineStep.stepType !== defStep.stepType) {
      return `stepType ${defStep.stepType}!=${engineStep.stepType}`
    }
    if ((engineStep.toolName ?? null) !== defStep.toolName) {
      return `toolName ${defStep.toolName}!=${engineStep.toolName ?? 'null'}`
    }
    if (engineStep.argumentsHash !== argsHash) {
      return `argumentsHash differs`
    }
    if (engineStep.failurePolicy !== defStep.failurePolicy) {
      return `failurePolicy ${defStep.failurePolicy}!=${engineStep.failurePolicy}`
    }
    if ((engineStep.conditionExpr ?? null) !== (defStep.conditionExpr ?? null)) {
      return `conditionExpr ${defStep.conditionExpr ?? 'null'}!=${engineStep.conditionExpr ?? 'null'}`
    }
    const engineComp = engineStep.compensation ? canonicalize(engineStep.compensation) : null
    const defComp = defStep.compensation ? canonicalize(defStep.compensation) : null
    if (engineComp !== defComp) {
      return `compensation ${defComp ?? 'null'}!=${engineComp ?? 'null'}`
    }
    const engineDepSeqs = engineStep.dependsOn.map((id) => idToSeq.get(id)).filter((v): v is number => v !== undefined).sort((a, b) => a - b)
    if (engineDepSeqs.join(',') !== depSeqs.join(',')) {
      return `dependsOn [${depSeqs.join(',')}]!=[${engineDepSeqs.join(',')}]`
    }
    return null
  }
}

function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE'
}

/**
 * 物化对账器：把"获得租约 → 引擎物化 → T3/T4 + A 类审计"串成闭环。
 * start 显式物化与 recoverGlobal 滞留接管共用同一逻辑（04 §3.2）。
 */
export class MaterializationReconciler {
  constructor(
    private readonly storage: BossAgentStorage,
    private readonly intents: IntentRepository,
    private readonly audit: WorkflowAuditRepository,
    private readonly materializer: EngineMaterializer,
    private readonly resolvePreset: (defName: string, defVersion: string) => PresetDefinition | null,
  ) {}

  /** 已持有租约时完成物化（start 与接管共用）；返回更新后的意图。 */
  finishWithLease(intent: IntentRow, lease: MaterializationLease, now: Date = new Date()): IntentRow {
    const preset = this.resolvePreset(intent.defName, intent.defVersion)
    if (!preset) {
      return this.fail(intent, lease, 'definition-unknown', `preset ${intent.defName}@${intent.defVersion} not found`, now)
    }
    // 预设引用工具全部可引用（创建期已校验，物化时再守一道）
    const result = this.materializer.materialize(intent, preset)
    if (!result.ok) {
      return this.fail(intent, lease, result.failureCode, result.conflictDetail, now)
    }
    let finished: IntentRow | null = null
    this.storage.transaction((tx) => {
      const cas = this.intents.completeMaterializationTx(tx, intent.intentId, lease, result.engineWorkflowId, now)
      if (!cas.changed) {
        // 租约在物化期间丢失：不置 started，交回接管者；本持有者放弃
        throw new LeaseLostError(intent.intentId, cas.reason)
      }
      this.audit.appendEventTx(tx, {
        eventKey: `lifecycle:${intent.intentId}:started`,
        intentId: intent.intentId,
        workflowId: result.engineWorkflowId,
        tenant: intent.tenant,
        subject: intent.subject,
        kind: 'WORKFLOW_STARTED',
        occurredAt: now,
      })
      finished = cas.intent
    })
    return finished!
  }

  /** recoverGlobal：接管所有过期 materializing 并收敛；返回处理结果。 */
  reconcileStale(now: Date = new Date()): Array<{ intentId: string; phase: IntentRow['phase'] }> {
    const out: Array<{ intentId: string; phase: IntentRow['phase'] }> = []
    for (const stale of this.intents.listStaleMaterializing(now)) {
      const takeover = this.intents.takeOverStaleMaterialization(stale.intentId, now)
      if (!takeover.changed || !takeover.lease) continue
      const done = this.finishWithLease(stale, takeover.lease, now)
      out.push({ intentId: stale.intentId, phase: done.phase })
    }
    return out
  }

  private fail(intent: IntentRow, lease: MaterializationLease, code: string, detail: string, now: Date): IntentRow {
    let failed: IntentRow | null = null
    this.storage.transaction((tx) => {
      const cas = this.intents.failMaterializationTx(tx, intent.intentId, lease, code, detail, now)
      if (!cas.changed) throw new LeaseLostError(intent.intentId, cas.reason)
      this.audit.appendEventTx(tx, {
        eventKey: `lifecycle:${intent.intentId}:start-failed`,
        intentId: intent.intentId,
        tenant: intent.tenant,
        subject: intent.subject,
        kind: 'WORKFLOW_START_FAILED',
        occurredAt: now,
        denyCode: code,
        message: detail,
      })
      failed = cas.intent
    })
    return failed!
  }
}

export class LeaseLostError extends Error {
  constructor(
    readonly intentId: string,
    readonly reason: string,
  ) {
    super(`materialization lease lost for ${intentId}: ${reason}`)
    this.name = 'LeaseLostError'
  }
}
