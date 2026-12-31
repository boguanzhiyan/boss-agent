/**
 * ADR-0004 v2：pending 种子的服务端派生（SoD 策略、快照、有效期、摘要）。
 *
 * 所有派生依据都是**服务端持久事实**（流程定义/步骤表/实例输入），
 * 不接受定义提交方或决议调用方的任何输入（ADR §5.2 的 SoD 派生点）。
 * 三个调用方共用：gate 进入 waiting 的对账推导（reconcileApprovals）、
 * decide 的竞态自愈（approval-service.decide）、重新发起端点（reissue）。
 */
import { BOSS_AGENT_TOOL_KIND, canonicalHash } from '@boss-agent/contracts'
import { resolveReferences } from '@boss-agent/workflow'
import type { Tx } from '@boss-agent/audit'
import { ApprovalRepository, type PendingSeed, type SelfApprovePolicy } from './approval-repository.js'

/** 派生所需的最小意图事实（IntentRow 与对账 StepFact 都满足）。 */
export interface IntentFact {
  intentId: string
  engineWorkflowId: string
  tenant: string
  createdBy: string
}

/** object_type 默认 TTL（ADR §6 装配期登记表的代码缺省；gate 定义可覆盖）。 */
export const APPROVAL_TTL_DEFAULTS: Readonly<Record<string, number>> = {
  'workflow-step': 24 * 3600_000,
  'tool-call': 8 * 3600_000,
}
/** gate 定义可声明的覆盖上限（ADR §6：≤7 天）。 */
export const APPROVAL_TTL_MAX_MS = 7 * 24 * 3600_000

interface StepFactRow {
  step_id: string
  seq: number
  step_type: string
  depends_on: string | null
  tool_name: string | null
  arguments_snapshot: string | null
  status: string
  output_json: string | null
}

function parseSeqs(json: string | null): number[] {
  if (!json) return []
  try {
    const v = JSON.parse(json) as unknown
    return Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []
  } catch {
    return []
  }
}

function parseJsonColumn(json: string | null): unknown {
  if (!json) return {}
  try {
    return JSON.parse(json)
  } catch {
    return {}
  }
}

/** 该 gate 守护的写步骤（直接依赖本 gate 且工具 kind=write 的 domain-tool）。
 * 注意 depends_on 存的是**引擎 step_id**（materialization 写入），不是 seq。 */
function findGatedWriteSteps(tx: Tx, workflowId: string, gateStepId: string): StepFactRow[] {
  const steps = tx
    .prepare<StepFactRow>(
      `SELECT step_id, seq, step_type, depends_on, tool_name, arguments_snapshot, status, output_json
         FROM boss_agent_workflow_steps WHERE workflow_id=? AND step_type='domain-tool'`,
    )
    .all(workflowId)
  return steps.filter(
    (s) =>
      typeof s.tool_name === 'string'
      && BOSS_AGENT_TOOL_KIND[s.tool_name] === 'write'
      && parseStringArray(s.depends_on).includes(gateStepId),
  )
}

function parseStringArray(json: string | null): string[] {
  if (!json) return []
  try {
    const v = JSON.parse(json) as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/**
 * 快照：被守护写步骤的**运行期物化参数**（与调度器派发时同一套解析）。
 * 与 step-executor.evalContext 同构：input 取实例 input_json，stepOutputs
 * 只收**依赖闭包内**已完成且有产出的步骤；allowedStepSeqs 为写步骤的依赖闭包。
 * 解析失败即抛（调用方映射 wf-approval-snapshot-mismatch 或定义期拦截）——
 * 快照宁缺不造（§3.2：解析必然完全由 definition-validation 的新规则保证）。
 */
function computeSnapshot(
  tx: Tx,
  workflowId: string,
  writeStep: StepFactRow,
): string {
  // depends_on 存引擎 step_id——映射回 seq 闭包（与 executor 的 dependencySeqs 同语义）
  const depIds = parseStringArray(writeStep.depends_on)
  const allowed = new Set<number>()
  if (depIds.length > 0) {
    const rows = tx
      .prepare<{ seq: number; step_id: string }>('SELECT seq, step_id FROM boss_agent_workflow_steps WHERE workflow_id=?')
      .all(workflowId)
    const seqOf = new Map(rows.map((r) => [r.step_id, r.seq] as const))
    for (const id of depIds) {
      const seq = seqOf.get(id)
      if (seq !== undefined) allowed.add(seq)
    }
  }
  const outputs = new Map<number, unknown>()
  const all = tx
    .prepare<StepFactRow>('SELECT step_id, seq, step_type, depends_on, tool_name, arguments_snapshot, status, output_json FROM boss_agent_workflow_steps WHERE workflow_id=?')
    .all(workflowId)
  for (const s of all) {
    if (!allowed.has(s.seq) || s.status !== 'completed' || !s.output_json) continue
    try {
      outputs.set(s.seq, JSON.parse(s.output_json) as unknown)
    } catch {
      // 输出损坏：不纳入引用空间（与 executor 同口径，引用到它时报错而非给错值）
    }
  }
  const wf = tx.prepare<{ input_json: string | null }>('SELECT input_json FROM boss_agent_workflow_instances WHERE workflow_id=?').get(workflowId)
  const input = parseJsonColumn(wf?.input_json ?? null)
  const resolved = resolveReferences(parseJsonColumn(writeStep.arguments_snapshot), {
    input,
    stepOutputs: outputs,
    allowedStepSeqs: allowed,
  })
  if (!resolved.ok) {
    throw new Error(`approval snapshot resolve failed: ${resolved.error}`)
  }
  return canonicalHash(resolved.value ?? {})
}

/** gate 定义里声明的 TTL 覆盖（arguments.approvalTtlMs，正数且 ≤7 天）。 */
function gateTtlOverride(gateArgumentsSnapshot: string | null): number | null {
  const args = parseJsonColumn(gateArgumentsSnapshot)
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const v = (args as Record<string, unknown>).approvalTtlMs
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= APPROVAL_TTL_MAX_MS) {
      return Math.floor(v)
    }
  }
  return null
}

/**
 * 派生 pending 种子（服务端唯一来源）。
 * gateStep 需要 step_id/seq/arguments_snapshot/updated_at 四个字段。
 */
export function derivePendingSeed(
  tx: Tx,
  ref: {
    intent: IntentFact
    gateStepId: string
    requestedAt: string
    now: Date
  },
): PendingSeed {
  const gate = tx
    .prepare<StepFactRow>(
      `SELECT step_id, seq, step_type, depends_on, tool_name, arguments_snapshot, status, output_json
         FROM boss_agent_workflow_steps WHERE step_id=?`,
    )
    .get(ref.gateStepId)
  if (!gate) throw new Error(`approval gate step not found: ${ref.gateStepId}`)
  const writeSteps = findGatedWriteSteps(tx, ref.intent.engineWorkflowId!, ref.gateStepId)
  const selfApprovePolicy: SelfApprovePolicy = writeSteps.length > 0 ? 'forbid' : 'record'
  // 快照绑第一个被守护写步骤（多写步骤共 gate 的场景逐一定义见 ADR §3.2 的
  // 定义期约束——当前定义校验只要求"直接依赖一个 gate"，多写步骤时快照覆盖
  // 第一个（按 seq），其余写步骤的 D7 校验各自重算，不受快照列约束）。
  const snapshotHash = writeSteps.length > 0 ? computeSnapshot(tx, ref.intent.engineWorkflowId!, writeSteps[0]!) : null
  const ttlMs = gateTtlOverride(gate.arguments_snapshot) ?? APPROVAL_TTL_DEFAULTS['workflow-step']!
  const expiresAt = new Date(ref.now.getTime() + ttlMs).toISOString()
  const summary = writeSteps.length > 0
    ? `写操作 ${writeSteps[0]!.tool_name}（gate seq=${gate.seq} 守护）`
    : `人工审批（gate seq=${gate.seq}）`
  return {
    intentId: ref.intent.intentId,
    workflowId: ref.intent.engineWorkflowId!,
    stepId: ref.gateStepId,
    tenant: ref.intent.tenant,
    applicantSubject: ref.intent.createdBy,
    requestedAt: ref.requestedAt,
    summary: summary.slice(0, 200),
    snapshotHash,
    expiresAt,
    requiredPermission: 'workflow:approve',
    selfApprovePolicy,
  }
}

/**
 * re-confirmation 的 pending 种子（ADR-0004 v9/D-3）：以被 D7 拦截的**写步骤本身**
 * 为对象。与 gate 种子的差异：
 * - 快照 = 该写步骤**当前**物化参数重算（"新参数必须对应新的审批证据"）；
 * - SoD 恒 forbid（re-confirmation 只服务 kind=write 步骤）；
 * - TTL 用 workflow-step 缺省（re-confirmation 脱离 gate 定义，无 approvalTtlMs 覆盖）；
 * - approvalIdBase=`appr:reconf:<writeStepId>`（与 gate 系列命名空间隔离，
 *   attempt 序号由 upsertPendingTx 按 (object_type, object_id=写步骤) 独立派生）。
 * 派生依据同样是服务端持久事实，不接受客户端输入。
 */
export function deriveReconfirmationSeed(
  tx: Tx,
  ref: {
    intent: IntentFact
    writeStepId: string
    requestedAt: string
    now: Date
  },
): PendingSeed {
  const step = tx
    .prepare<StepFactRow>(
      `SELECT step_id, seq, step_type, depends_on, tool_name, arguments_snapshot, status, output_json
         FROM boss_agent_workflow_steps WHERE step_id=?`,
    )
    .get(ref.writeStepId)
  if (!step) throw new Error(`re-confirmation write step not found: ${ref.writeStepId}`)
  if (step.step_type !== 'domain-tool' || typeof step.tool_name !== 'string'
      || BOSS_AGENT_TOOL_KIND[step.tool_name] !== 'write') {
    throw new Error(`re-confirmation target is not a write step: ${ref.writeStepId}`)
  }
  const snapshotHash = computeSnapshot(tx, ref.intent.engineWorkflowId!, step)
  const expiresAt = new Date(ref.now.getTime() + APPROVAL_TTL_DEFAULTS['workflow-step']!).toISOString()
  return {
    intentId: ref.intent.intentId,
    workflowId: ref.intent.engineWorkflowId!,
    stepId: ref.writeStepId,
    tenant: ref.intent.tenant,
    applicantSubject: ref.intent.createdBy,
    requestedAt: ref.requestedAt,
    summary: `写操作 ${step.tool_name} 原地重验（写步骤 seq=${step.seq}）`.slice(0, 200),
    snapshotHash,
    expiresAt,
    requiredPermission: 'workflow:approve',
    selfApprovePolicy: 'forbid',
    approvalIdBase: ApprovalRepository.reconfirmationApprovalBase(ref.writeStepId),
  }
}
