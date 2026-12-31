/**
 * 阶段 1：定义层守门。
 *
 * 覆盖计划文档 §三.阶段1 的每条校验项：正例 + 反例 + 受控错误行为。
 * 核心不变量：
 *   - 校验是纯函数，不触碰引擎与库；
 *   - create 拒绝时不写意图行、不写 WORKFLOW_CREATED 审计、不建引擎实例；
 *   - 现有五个内置预设全部通过（防误伤既有业务流）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  BUILTIN_PRESETS,
  PresetRegistry,
  WorkflowService,
  WorkflowServiceError,
  compareVersions,
  validateDefinition,
  type PresetDefinition,
} from '@boss-agent/workflow-service'
import { validateExpressionReferences, validateReferenceTemplate } from '@boss-agent/workflow'

const caller: CallerContext = {
  subject: 'u1',
  tenant: 't1',
  dataScopes: [],
  permissions: ['workflow:start', 'workflow:read'],
  source: 'development-config',
}

function openStorage(dir: string): BossAgentStorage {
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  return storage
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** 基于补货预设的最小合法定义模板，按需覆盖字段构造反例。 */
function baseDef(overrides: Partial<PresetDefinition> = {}): PresetDefinition {
  const src = BUILTIN_PRESETS.find((p) => p.defName === 'stock-query')!
  return JSON.parse(JSON.stringify({ ...src, ...overrides })) as PresetDefinition
}

function codesOf(def: PresetDefinition, opts?: Parameters<typeof validateDefinition>[1]): string[] {
  return validateDefinition(def, opts).map((i) => i.code)
}

describe('阶段 1：validateDefinition（纯函数）', () => {
  it('现有五个内置预设全部通过（防误伤）', () => {
    for (const def of BUILTIN_PRESETS) {
      expect(validateDefinition(def), def.defName).toEqual([])
    }
  })

  it('seq：必须正整数、唯一', () => {
    const d = baseDef({ steps: [{ ...baseDef().steps[0]!, seq: 0 }] })
    expect(codesOf(d)).toContain('seq-invalid')

    const dup = baseDef({
      steps: [
        { ...baseDef().steps[0]!, seq: 1 },
        { ...baseDef().steps[0]!, seq: 1, toolName: 'boss_agent_query_purchase_order' },
      ],
    })
    expect(codesOf(dup)).toContain('seq-duplicate')
  })

  it('依赖：缺失、自依赖、前向依赖、重复声明都被拒绝', () => {
    const missing = baseDef({
      steps: [{ ...baseDef().steps[0]!, seq: 1, dependsOnSeq: [9] }],
    })
    expect(codesOf(missing)).toContain('dependency-missing')

    const self = baseDef({
      steps: [{ ...baseDef().steps[0]!, seq: 1, dependsOnSeq: [1] }],
    })
    expect(codesOf(self)).toContain('dependency-self')

    const forward = baseDef({
      steps: [
        { ...baseDef().steps[0]!, seq: 1, dependsOnSeq: [2] },
        { ...baseDef().steps[0]!, seq: 2 },
      ],
    })
    expect(codesOf(forward)).toContain('dependency-order')

    const dupDep = baseDef({
      steps: [{ ...baseDef().steps[0]!, seq: 1, dependsOnSeq: [1, 1] }],
    })
    const codes = codesOf(dupDep)
    expect(codes).toContain('dependency-invalid')
  })

  it('环：三步互指成环被拒绝（此前唯一防线是注释约定）', () => {
    const step = (seq: number, deps: number[]) => ({
      seq,
      stepType: 'domain-tool' as const,
      toolName: 'mock.read-a',
      failurePolicy: 'abort' as const,
      dependsOnSeq: deps,
    })
    const cycle = baseDef({ steps: [step(1, [3]), step(2, [1]), step(3, [2])] })
    // 环必然包含前向依赖（dep > seq），因此 dependency-order 与 cycle 同时报
    expect(codesOf(cycle).sort()).toEqual(['dependency-cycle', 'dependency-order'])
  })

  it('G8 类型非法显式拒绝；compensate 必须带 compensation 声明（H3-2）', () => {
    const human = baseDef({ steps: [{ ...baseDef().steps[0]!, stepType: 'human-input' as never }] })
    expect(codesOf(human)).toContain('step-type-not-executable')

    // compensate 但无逆向声明：compensation-invalid（不允许静默等同 abort）
    const comp = baseDef({ steps: [{ ...baseDef().steps[0]!, failurePolicy: 'compensate' as never }] })
    const issues = validateDefinition(comp)
    expect(issues.map((i) => i.code)).toContain('compensation-invalid')
    expect(issues.find((i) => i.code === 'compensation-invalid')!.message).toContain('compensation 逆向动作')

    // 未知 policy 仍走 failure-policy-unsupported
    const weird = baseDef({ steps: [{ ...baseDef().steps[0]!, failurePolicy: 'bogus' as never }] })
    expect(codesOf(weird)).toContain('failure-policy-unsupported')
  })

  it('passInput 与 arguments 互斥；outputStepSeq 必须存在', () => {
    const conflict = baseDef({
      steps: [{ ...baseDef().steps[0]!, seq: 1, passInput: true, arguments: { a: 1 } }],
    })
    expect(codesOf(conflict)).toContain('passinput-arguments-conflict')

    const badOutput = baseDef({ outputStepSeq: 7 })
    expect(codesOf(badOutput)).toContain('output-step-missing')
  })

  it('条件守卫：语法错误与闭包外引用都在定义期被拦截', () => {
    const badSyntax = baseDef({
      steps: [{ ...baseDef().steps[0]!, conditionExpr: 'steps.1.output.available <' }],
    })
    expect(codesOf(badSyntax)).toContain('condition-syntax')

    // 单步定义引用 steps.2：语法合法但不在依赖闭包内
    const badRef = baseDef({
      steps: [{ ...baseDef().steps[0]!, conditionExpr: 'steps.2.output.x == 1' }],
    })
    expect(codesOf(badRef)).toContain('condition-reference')

    // 原型链逃逸被同一套语法拒绝
    const proto = baseDef({
      steps: [{ ...baseDef().steps[0]!, conditionExpr: 'input.__proto__ == 1' }],
    })
    expect(codesOf(proto)).toContain('condition-syntax')
  })

  it('参数模板：语法错误与闭包外引用都被拦截（正例不报）', () => {
    const step = baseDef().steps[0]!
    const bad = baseDef({ steps: [{ ...step, arguments: { plant: '${input.__proto__.x}' } }] })
    expect(codesOf(bad)).toContain('arguments-reference')

    const badSyntax = baseDef({ steps: [{ ...step, arguments: { plant: '${input.}' } }] })
    expect(codesOf(badSyntax)).toContain('arguments-reference')

    // 两步链：step2 引用 step1 输出 → 闭包内，不报（passInput 置 false 避免与 arguments 冲突）
    const ok = baseDef({
      steps: [
        { ...step, seq: 1 },
        {
          ...step,
          seq: 2,
          dependsOnSeq: [1],
          passInput: false,
          arguments: { prev: '${steps.1.output.anything}' },
        },
      ],
    })
    expect(codesOf(ok)).toEqual([])
  })

  it('工具白名单：仅创建期（传入 opts）检查，构造期不检查', () => {
    const d = baseDef()
    // 构造期（不传 opts）：白名单外工具不报——白名单属于装配
    expect(codesOf(d)).toEqual([])
    // 创建期（传 opts）：报 tool-not-referenceable
    expect(codesOf(d, { referenceableTools: new Set() })).toContain('tool-not-referenceable')
  })

  it('defName / defVersion 格式约束（与物化 marker 一致）', () => {
    expect(codesOf(baseDef({ defName: 'Bad_Name' }))).toContain('def-name-invalid')
    expect(codesOf(baseDef({ defVersion: 'v1' }))).toContain('def-version-invalid')
    expect(codesOf(baseDef({ defVersion: '' }))).toContain('def-version-invalid')
    expect(codesOf(baseDef({ steps: [] }))).toContain('no-steps')
  })
})

describe('阶段 1：表达式/引用校验导出（与执行期同一套判定）', () => {
  it('validateExpressionReferences：语法与闭包', () => {
    const allowed = new Set([1, 2])
    expect(validateExpressionReferences('steps.1.output.a < input.b', allowed)).toEqual([])
    expect(validateExpressionReferences('steps.1.output.a <', allowed)).toHaveLength(1)
    expect(validateExpressionReferences('steps.9.output.a == 1', allowed)).toHaveLength(1)
    expect(validateExpressionReferences('input.__proto__.x == 1', allowed)).toHaveLength(1)
  })

  it('validateReferenceTemplate：整串引用、内嵌插值、嵌套对象全部覆盖', () => {
    const allowed = new Set([1])
    expect(validateReferenceTemplate({ a: '${steps.1.output.x}', b: ['${input.y}'] }, allowed)).toEqual([])
    expect(validateReferenceTemplate({ a: 'text ${steps.3.output.x} tail' }, allowed)).toHaveLength(1)
    expect(validateReferenceTemplate('${steps.1.output.x', allowed)).toEqual([]) // 无闭合 → 不是引用，原样字符串
  })
})

describe('阶段 1：compareVersions（latest 的点分数字比较）', () => {
  it('修复字符串比较的 10 < 9 缺陷', () => {
    expect(compareVersions('10', '9')).toBe(1)
    expect(compareVersions('9', '10')).toBe(-1)
    expect(compareVersions('1.2', '1.10')).toBe(-1)
    expect(compareVersions('1', '1.0')).toBe(0)
    expect(compareVersions('2', '1.9.9')).toBe(1)
  })
})

describe('阶段 1：PresetRegistry 构造期守门', () => {
  it('内置预设构造成功', () => {
    // 11 = 原有 8 个 + H1 的 order-approval@2（approval-gate 版本）
    //      + H4 的 purchase-request@1（采购订单处理）
    //      + H5 的 delivery-tracking@1（到货跟踪与跟催）
    expect(new PresetRegistry().list()).toHaveLength(11)
  })

  it('非法定义 fail-fast，报出全部问题', () => {
    const bad = baseDef({
      defName: 'bad-def',
      steps: [{ ...baseDef().steps[0]!, seq: 1, dependsOnSeq: [9] }],
    })
    expect(() => new PresetRegistry([bad])).toThrowError(/dependency-missing/)
  })

  it('同 defName@defVersion 重复注册直接拒绝（版本不可覆盖）', () => {
    expect(() => new PresetRegistry([baseDef(), baseDef()])).toThrowError(/重复注册/)
  })

  it('同 defName 不同版本可共存；latest 取数值最大', () => {
    const v1 = baseDef()
    const v2 = baseDef({ defVersion: '2' })
    const v10 = baseDef({ defVersion: '10' })
    const reg = new PresetRegistry([v1, v2, v10])
    expect(reg.latest(v1.defName)!.defVersion).toBe('10')
  })
})

describe('阶段 1：create 期守门（受控 422，零痕迹）', () => {
  function setupWithRegistry(presets: PresetDefinition[]) {
    const dir = mkdtempSync(join(tmpdir(), 'def-guard-'))
    dirs.push(dir)
    const storage = openStorage(dir)
    const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
    const registry = new PresetRegistry(presets)
    const service = new WorkflowService({ storage, referenceableTools: allTools, presets: registry })
    return { storage, service }
  }

  it('绕过构造期的非法定义在 create 被拒：wf-definition-invalid，detail.issues 一次报全', () => {
    const { storage, service } = setupWithRegistry([baseDef({ defName: 'ok-def' })])
    try {
      // 模拟"注入绕过构造期校验的定义"：直接改写私有注册表条目
      const sneaky = baseDef({
        defName: 'ok-def',
        steps: [{ ...baseDef().steps[0]!, seq: 1, dependsOnSeq: [9] }],
      })
      const byKey = (service as unknown as { presets: { byKey: Map<string, unknown> } }).presets.byKey
      byKey.set('ok-def@1', sneaky)

      try {
        service.create({ defName: 'ok-def' }, caller)
        throw new Error('expected wf-definition-invalid')
      } catch (e) {
        expect(e).toBeInstanceOf(WorkflowServiceError)
        const err = e as WorkflowServiceError
        expect(err.code).toBe('wf-definition-invalid')
        expect((err.detail as { issues: Array<{ code: string }> }).issues.map((i) => i.code))
          .toContain('dependency-missing')
      }
      // 零痕迹：意图行、审计、引擎实例都没有
      expect(storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_intents').get()).toEqual({ c: 0 })
      expect(
        storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='WORKFLOW_CREATED'").get(),
      ).toEqual({ c: 0 })
      expect(storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_instances').get()).toEqual({ c: 0 })
    } finally {
      storage.close()
    }
  })

  it('非白名单工具：create 拒绝且不写意图行、不写 WORKFLOW_CREATED、不建引擎实例', () => {
    const { storage, service } = setupWithRegistry([baseDef({ defName: 'needs-tool' })])
    try {
      const restricted = new WorkflowService({
        storage,
        presets: new PresetRegistry([baseDef({ defName: 'needs-tool' })]),
        referenceableTools: new Set(['boss_agent_query_stock']),
      })
      // 'needs-tool' 引用 boss_agent_query_purchase_order（不在 restricted 白名单）
      const def = baseDef({
        defName: 'needs-tool',
        steps: [{ ...baseDef().steps[0]!, toolName: 'boss_agent_query_purchase_order' }],
      })
      const reg2 = new PresetRegistry([def])
      const svc2 = new WorkflowService({ storage, presets: reg2, referenceableTools: new Set(['boss_agent_query_stock']) })
      try {
        svc2.create({ defName: 'needs-tool' }, caller)
        throw new Error('expected wf-tool-not-referenceable')
      } catch (e) {
        expect(e).toBeInstanceOf(WorkflowServiceError)
        expect((e as WorkflowServiceError).code).toBe('wf-tool-not-referenceable')
      }
      // 白名单通过后正常创建（正例）
      const ok = restricted.create({ defName: 'needs-tool' }, caller)
      expect(ok.phase).toBe('created')

      expect(storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_intents').get()).toEqual({ c: 1 })
    } finally {
      storage.close()
    }
  })

  it('create 正常路径仍写一条 WORKFLOW_CREATED（守门不误伤合法定义）', () => {
    const { storage, service } = setupWithRegistry(BUILTIN_PRESETS)
    try {
      const r = service.create({ defName: 'inventory-replenishment-advice' }, caller)
      expect(r.phase).toBe('created')
      const audit = storage
        .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='WORKFLOW_CREATED'")
        .get() as { c: number }
      expect(audit.c).toBe(1)
    } finally {
      storage.close()
    }
  })
})

// ── H3-3 段 4：写步骤必须依赖人工审批门（P44 前提：定义面把守）──────────────
describe('H3-3 段 4：写工具步骤必须依赖 approval-gate', () => {
  const writeStep = (seq: number, dependsOnSeq: number[]) => ({
    seq,
    stepType: 'domain-tool' as const,
    toolName: 'boss_agent_create_purchase_order',
    passInput: true,
    dependsOnSeq,
    failurePolicy: 'compensate' as const,
    compensation: { tool: 'boss_agent_revoke_purchase_order', arguments: { orderNo: 'test' } },
  })
  const gateStep = (seq: number, dependsOnSeq: number[] = []) => ({
    seq,
    stepType: 'approval-gate' as const,
    dependsOnSeq,
    failurePolicy: 'abort' as const,
  })

  it('写步骤无 approval-gate 依赖 → write-step-approval-missing', () => {
    const def = baseDef({
      steps: [{ ...baseDef().steps[0]!, seq: 1 }, writeStep(2, [1])],
    })
    expect(codesOf(def)).toContain('write-step-approval-missing')
  })

  it('写步骤直接依赖 approval-gate → 通过（本规则不再报）', () => {
    const def = baseDef({
      steps: [{ ...baseDef().steps[0]!, seq: 1 }, gateStep(2, [1]), writeStep(3, [2])],
    })
    expect(codesOf(def)).not.toContain('write-step-approval-missing')
  })

  it('间接依赖（经 compute 中转）不算把关 → 仍拒绝', () => {
    const def = baseDef({
      steps: [
        { ...baseDef().steps[0]!, seq: 1 },
        gateStep(2, [1]),
        { seq: 3, stepType: 'compute' as const, toolName: 'approval.auto', arguments: {}, failurePolicy: 'abort' as const, dependsOnSeq: [2] },
        writeStep(4, [3]),
      ],
    })
    expect(codesOf(def)).toContain('write-step-approval-missing')
  })

  it('读工具步骤不受影响（防误伤）', () => {
    const def = baseDef({
      steps: [{ ...baseDef().steps[0]!, seq: 1, toolName: 'boss_agent_query_stock' }],
    })
    expect(codesOf(def)).not.toContain('write-step-approval-missing')
  })
})
