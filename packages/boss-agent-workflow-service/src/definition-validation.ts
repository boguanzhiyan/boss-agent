/**
 * 流程定义守门（阶段 1）。
 *
 * 纯函数：只读定义、只做静态判定，不触碰引擎、不写库、不改变任何执行语义。
 * 同一套规则在两处使用：
 *   - PresetRegistry 构造期（fail-fast，结构性规则，不含工具白名单）；
 *   - WorkflowService.create（在创建意图行之前，含工具白名单）。
 *
 * 一次报全所有问题（不在第一条就返回），便于定义作者一轮改完。
 *
 * 边界：本模块不判断"compute handler 是否已注册"。handler 属于运行时装配，
 * 不属于定义本身；在生产装配尚未注册 handler 时拒绝创建，会把"装配未完成"
 * 伪装成"定义非法"（见阶段 1 验证报告）。
 */
import {
  validateExpressionReferences,
  validateReferenceTemplate,
} from '@boss-agent/workflow'
import { BOSS_AGENT_TOOL_KIND } from '@boss-agent/contracts'
import type { PresetDefinition, PresetStep } from './presets.js'

export type DefinitionIssueCode =
  | 'def-name-invalid'
  | 'def-version-invalid'
  | 'no-steps'
  | 'seq-invalid'
  | 'seq-duplicate'
  | 'step-type-not-executable'
  | 'tool-name-missing'
  | 'tool-name-unexpected'
  | 'tool-not-referenceable'
  | 'dependency-invalid'
  | 'dependency-missing'
  | 'dependency-self'
  | 'dependency-order'
  | 'dependency-cycle'
  | 'condition-syntax'
  | 'condition-reference'
  | 'arguments-reference'
  | 'passinput-arguments-conflict'
  | 'failure-policy-unsupported'
  | 'compensation-invalid'
  | 'compensation-tool-not-bound'
  | 'write-step-approval-missing'
  | 'output-step-missing'

export interface DefinitionIssue {
  code: DefinitionIssueCode
  message: string
  /** 出问题的步骤 seq（定义级问题为空）。 */
  seq?: number
}

export interface ValidateDefinitionOptions {
  /**
   * 可引用工具白名单。缺省表示"不检查引用资格"（构造期不知道装配注入了什么）。
   * 传入后 domain-tool 必须全部命中。
   */
  referenceableTools?: ReadonlySet<string>
  /**
   * H3-2：已绑定逆向工具白名单（补偿绑定注册表）。传入后声明 compensation.tool
   * 必须命中；生产装配本期不提供（空集），任何补偿声明都在创建期被拒绝。
   */
  compensationTools?: ReadonlySet<string>
}

/** defName 与物化 marker 的约束一致（MARKER_PATTERN 前半段）。 */
const DEF_NAME_RE = /^[a-z0-9][a-z0-9-]*$/
/** 版本只允许点分数字（`1`、`1.2`、`1.10`），保证 latest 可比较且不歧义。 */
const DEF_VERSION_RE = /^\d+(\.\d+)*$/

/** 定义层可执行的步骤类型。human-input/subflow（G8）仍显式拒绝。 */
const EXECUTABLE_STEP_TYPES = new Set(['domain-tool', 'compute', 'approval-gate'])
const REJECTED_STEP_TYPES = new Set(['human-input', 'subflow'])

export function validateDefinition(
  def: PresetDefinition,
  opts: ValidateDefinitionOptions = {},
): DefinitionIssue[] {
  const issues: DefinitionIssue[] = []

  if (!DEF_NAME_RE.test(def.defName)) {
    issues.push({
      code: 'def-name-invalid',
      message: `defName "${def.defName}" 非法：只允许小写字母、数字与连字符，且以字母或数字开头`,
    })
  }
  if (!DEF_VERSION_RE.test(def.defVersion)) {
    issues.push({
      code: 'def-version-invalid',
      message: `defVersion "${def.defVersion}" 非法：只允许点分数字（如 1 / 1.2 / 1.10）`,
    })
  }
  if (!Array.isArray(def.steps) || def.steps.length === 0) {
    issues.push({ code: 'no-steps', message: '定义没有任何步骤' })
    return issues
  }

  const bySeq = new Map<number, PresetStep>()
  for (const step of def.steps) {
    if (!Number.isInteger(step.seq) || step.seq <= 0) {
      issues.push({ code: 'seq-invalid', message: `seq 必须是正整数，实际为 ${String(step.seq)}` })
      continue
    }
    if (bySeq.has(step.seq)) {
      issues.push({ code: 'seq-duplicate', seq: step.seq, message: `seq ${step.seq} 重复` })
      continue
    }
    bySeq.set(step.seq, step)
  }

  for (const step of bySeq.values()) validateStep(step, bySeq, opts, issues)

  // H3-3 §7：写工具步骤必须有人工审批门把关。声明 kind=write 工具的
  // domain-tool 步骤，必须直接依赖一个上游 approval-gate 步骤——
  // 写副作用进入执行图之前必须先经过人工决议等待点（H1）。
  // 注意：依赖 approval-gate 并非保证"批准才执行"（gate 被 skip/条件不进时
  // 依赖不会阻断），但 gate 存在是定义面上的人工把关最低要求；运行期的
  // 审批等待语义由 H1 approval-gate 状态机保证。
  for (const step of bySeq.values()) {
    if (step.stepType !== 'domain-tool' || typeof step.toolName !== 'string') continue
    if (BOSS_AGENT_TOOL_KIND[step.toolName] !== 'write') continue
    const gated = (step.dependsOnSeq ?? []).some((dep) => bySeq.get(dep)?.stepType === 'approval-gate')
    if (!gated) {
      issues.push({
        code: 'write-step-approval-missing',
        seq: step.seq,
        message: `写工具 ${step.toolName} 的步骤必须直接依赖一个 approval-gate 人工审批门（写副作用前必须经人工决议）`,
      })
      continue
    }
    // ADR-0004 §3.2（快照可解析性约束）：被守护写步骤的实参模板只允许引用
    // `${input.*}` 与依赖序上**严格先于其守护 gate** 的步骤输出——否则 gate
    // 进入 waiting 时存在不可解析引用，审批快照无法计算（v2 架构阻断 2 的修复）。
    const gateSeqs = (step.dependsOnSeq ?? []).filter((dep) => bySeq.get(dep)?.stepType === 'approval-gate')
    const beforeGate = new Set<number>()
    const collectAncestors = (seq: number): void => {
      for (const dep of bySeq.get(seq)?.dependsOnSeq ?? []) {
        if (beforeGate.has(dep)) continue
        beforeGate.add(dep)
        collectAncestors(dep)
      }
    }
    for (const g of gateSeqs) collectAncestors(g)
    for (const refSeq of referencedStepSeqs(step.arguments)) {
      if (beforeGate.has(refSeq)) continue
      issues.push({
        code: 'write-step-approval-missing',
        seq: step.seq,
        message: `写工具 ${step.toolName} 的实参引用了 steps.${refSeq}（不在守护审批门 seq=${gateSeqs.join('/')} 的上游闭包内）——被守护写步骤只允许引用 input.* 与 gate 之前的步骤输出（ADR-0004 §3.2 快照可解析性约束）`,
      })
    }
  }

  // 环检测放在所有依赖存在性检查之后：缺失依赖已单独报，不必再报环。
  for (const cycle of findCycles(bySeq)) {
    issues.push({
      code: 'dependency-cycle',
      seq: cycle[0],
      message: `依赖成环：${cycle.join(' → ')}`,
    })
  }

  if (def.outputStepSeq !== undefined && !bySeq.has(def.outputStepSeq)) {
    issues.push({
      code: 'output-step-missing',
      message: `outputStepSeq=${def.outputStepSeq} 不存在于定义中`,
    })
  }

  return issues
}

function validateStep(
  step: PresetStep,
  bySeq: Map<number, PresetStep>,
  opts: ValidateDefinitionOptions,
  issues: DefinitionIssue[],
): void {
  const seq = step.seq

  const stepType: string = step.stepType
  if (REJECTED_STEP_TYPES.has(stepType)) {
    issues.push({
      code: 'step-type-not-executable',
      seq,
      message: `步骤类型 ${stepType} 尚未实现执行语义（G8），不得出现在流程定义中`,
    })
  } else if (!EXECUTABLE_STEP_TYPES.has(stepType)) {
    issues.push({
      code: 'step-type-not-executable',
      seq,
      message: `未知步骤类型 ${String(step.stepType)}`,
    })
  }

  // approval-gate 是纯人工等待节点：无 toolName、不引用工具、不占幂等键。
  if (stepType === 'approval-gate') {
    if (typeof step.toolName === 'string' && step.toolName.trim() !== '') {
      issues.push({ code: 'tool-name-unexpected', seq, message: 'approval-gate 不接受 toolName（人工等待节点不派发工具）' })
    }
  } else if (typeof step.toolName !== 'string' || step.toolName.trim() === '') {
    issues.push({ code: 'tool-name-missing', seq, message: 'toolName 不能为空' })
  } else if (step.stepType === 'domain-tool' && opts.referenceableTools && !opts.referenceableTools.has(step.toolName)) {
    issues.push({
      code: 'tool-not-referenceable',
      seq,
      message: `工具 ${step.toolName} 不在可引用白名单内`,
    })
  }

  // 依赖：数组、正整数、存在、不自依赖、必须指向更小 seq（物化按 seq 升序建行，
  // 前向依赖在物化期必然找不到引擎 step_id）。
  const deps = step.dependsOnSeq ?? []
  if (!Array.isArray(deps)) {
    issues.push({ code: 'dependency-invalid', seq, message: 'dependsOnSeq 必须是数组' })
  } else {
    const seen = new Set<number>()
    for (const dep of deps) {
      if (!Number.isInteger(dep) || dep <= 0) {
        issues.push({ code: 'dependency-invalid', seq, message: `依赖 seq ${String(dep)} 不是正整数` })
        continue
      }
      if (seen.has(dep)) {
        issues.push({ code: 'dependency-invalid', seq, message: `依赖 seq ${dep} 重复声明` })
        continue
      }
      seen.add(dep)
      if (dep === seq) {
        issues.push({ code: 'dependency-self', seq, message: `seq ${seq} 依赖自身` })
      } else if (!bySeq.has(dep)) {
        issues.push({ code: 'dependency-missing', seq, message: `依赖的 seq ${dep} 不存在` })
      } else if (dep > seq) {
        issues.push({
          code: 'dependency-order',
          seq,
          message: `依赖 seq ${dep} 大于本步骤 seq ${seq}；依赖只能指向更小 seq`,
        })
      }
    }
  }

  if (step.passInput === true && step.arguments !== undefined) {
    issues.push({
      code: 'passinput-arguments-conflict',
      seq,
      message: 'passInput 与 arguments 互斥：透传工作流入参时不能再写静态参数',
    })
  }

  if (step.failurePolicy === 'compensate' && step.compensation === undefined) {
    // H3-2 §4.1：compensate 必须带补偿动作声明；不允许静默等同 abort。
    issues.push({
      code: 'compensation-invalid',
      seq,
      message: 'failurePolicy=compensate 的步骤必须同时声明 compensation 逆向动作（否则请改用 retry/abort）',
    })
  } else if (step.failurePolicy !== 'retry' && step.failurePolicy !== 'abort' && step.failurePolicy !== 'compensate') {
    issues.push({
      code: 'failure-policy-unsupported',
      seq,
      message: `未知 failurePolicy ${String(step.failurePolicy)}（仅支持 retry/abort/compensate）`,
    })
  }

  // 条件守卫与参数模板：语法 + 引用闭包（与执行期同一套判定）。
  const allowed = dependencyClosure(seq, bySeq)
  if (step.conditionExpr !== undefined) {
    for (const msg of validateExpressionReferences(step.conditionExpr, allowed)) {
      // 语法与引用问题分开报码，便于工作台/调用方区分"写错了"与"引用了不该引用的"
      issues.push({
        code: msg.startsWith('表达式语法错误') || msg === '表达式为空' ? 'condition-syntax' : 'condition-reference',
        seq,
        message: `conditionExpr ${msg}`,
      })
    }
  }
  if (step.arguments !== undefined) {
    for (const msg of validateReferenceTemplate(step.arguments, allowed)) {
      issues.push({ code: 'arguments-reference', seq, message: `arguments ${msg}` })
    }
  }

  // H3-2 §4.1：补偿声明校验（形状/步骤类型/互斥/逆向工具绑定/模板引用闭包）。
  const comp = step.compensation
  if (comp !== undefined) {
    if (stepType !== 'domain-tool') {
      issues.push({ code: 'compensation-invalid', seq, message: '只有 domain-tool 步骤可以声明 compensation 逆向动作' })
    } else if (typeof comp !== 'object' || comp === null || typeof comp.tool !== 'string' || comp.tool.trim() === '') {
      issues.push({ code: 'compensation-invalid', seq, message: 'compensation.tool 必须是非空字符串' })
    } else {
      if (comp.arguments !== undefined && comp.argumentsFromInput === true) {
        issues.push({ code: 'compensation-invalid', seq, message: 'compensation.arguments 与 argumentsFromInput 互斥' })
      }
      if (comp.arguments !== undefined) {
        for (const msg of validateReferenceTemplate(comp.arguments, allowed)) {
          issues.push({ code: 'compensation-invalid', seq, message: `compensation.arguments ${msg}` })
        }
      }
      if (opts.compensationTools && !opts.compensationTools.has(comp.tool)) {
        issues.push({ code: 'compensation-tool-not-bound', seq, message: `逆向工具 ${comp.tool} 未在补偿绑定注册表中（生产装配本期无绑定）` })
      }
    }
  }

}

/**
 * 依赖传递闭包（不含自身）。与执行器 dependencySeqs 的语义一致：
 * `${steps.N.output.x}` 可引用整个上游闭包，不只是直接依赖。
 */
function dependencyClosure(seq: number, bySeq: Map<number, PresetStep>): Set<number> {
  const out = new Set<number>()
  const stack = [...(bySeq.get(seq)?.dependsOnSeq ?? [])]
  while (stack.length > 0) {
    const dep = stack.pop()!
    if (out.has(dep)) continue
    out.add(dep)
    stack.push(...(bySeq.get(dep)?.dependsOnSeq ?? []))
  }
  return out
}

/** DFS 找环，返回每条环的 seq 路径（含回到起点）。 */
function findCycles(bySeq: Map<number, PresetStep>): number[][] {
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<number, number>()
  for (const seq of bySeq.keys()) color.set(seq, WHITE)
  const cycles: number[][] = []
  const path: number[] = []

  const visit = (seq: number): void => {
    color.set(seq, GRAY)
    path.push(seq)
    for (const dep of bySeq.get(seq)?.dependsOnSeq ?? []) {
      if (!bySeq.has(dep)) continue
      const c = color.get(dep)
      if (c === GRAY) {
        const start = path.indexOf(dep)
        cycles.push([...path.slice(start), dep])
      } else if (c === WHITE) {
        visit(dep)
      }
    }
    path.pop()
    color.set(seq, BLACK)
  }

  for (const seq of bySeq.keys()) {
    if (color.get(seq) === WHITE) visit(seq)
  }
  return cycles
}

/**
 * 版本比较（点分数字逐段比较）。定义校验已保证格式合法；
 * 若仍有非法版本进入（自定义注册表绕过校验），按 0 段处理而不是抛错。
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((s) => Number(s) || 0)
  const pb = b.split('.').map((s) => Number(s) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * 提取实参模板中所有 `steps.N.` 引用的步骤序号（ADR-0004 §3.2 约束用）。
 * 只关心引用序号本身（引用是否可求值由既有 validateStep 的引用检查负责）。
 */
function referencedStepSeqs(args: unknown): number[] {
  const found = new Set<number>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      const re = /\$\{[^}]*?steps\.(\d+)\./g
      let m: RegExpExecArray | null
      while ((m = re.exec(v))) found.add(Number(m[1]))
      return
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item)
      return
    }
    if (v !== null && typeof v === 'object') {
      for (const item of Object.values(v as Record<string, unknown>)) walk(item)
    }
  }
  walk(args)
  return [...found]
}
