import type { CallerContext } from '@boss-agent/contracts'
import type { CompensationCaller, ExternalCaller, OutcomeLookup, StepAuthorizer } from '@boss-agent/workflow'
import {
  ExecutionEntry,
  RecoveryService,
  WorkflowService,
  type BusinessPreconditionValidator,
  type MaterializationReconciler,
} from '@boss-agent/workflow-service'
import type { BossAgentStorage } from '@boss-agent/storage'
import type { ErpInventoryConnector } from '@boss-agent/domain-supply-chain'
import { SupplyChainCaller } from './supply-chain-caller.js'
import { ErpCompensationCaller, ErpOutcomeLookup } from './erp-compensation-caller.js'
import { GovernanceStepAuthorizer } from './governance-authorizer.js'
import { validateCompensationBindings } from './compensation-binding-registry.js'

/**
 * 调试工作流运行时（仅 BOSS_AGENT_DEBUG_WORKFLOWS=on 的 development 装配）。
 *
 * 阶段 E 起，调用方为复合路由：
 *  - boss_agent_query_stock / boss_agent_query_purchase_order：经 ErpInventoryConnector 真实 HTTP
 *    调用独立（模拟）ERP，租户来自引擎实例；
 *  - mock.read-*：确定性只读桩（linear/diamond 预设）。
 * 授权器为按调用方现构造的工厂：业务工具走 GovernanceStepAuthorizer（逐步现判
 * 权限与工厂范围），mock 工具显式放行（仅调试装配可达）。
 */
export interface DebugWorkflowRuntime {
  executionEntry: ExecutionEntry
  recovery: RecoveryService
  workflowService: WorkflowService
  /** dev-token 端点签发参数（仅调试装配）。 */
  devSigning: {
    issuer: string
    audience: string
    secret: string
    kid: string
  }
  /**
   * H3-3 段 6：补偿撤销 caller（仅当装配显式声明 compensation 时非空）。
   * null = 无绑定（生产同款缺省：Supervisor 无执行器，零外呼）。
   * 与 compensationTools 成对（caller 非空则注册表必非空）。
   */
  compensationCaller: CompensationCaller | null
  /** 与 compensationCaller 成对的绑定注册表（已过第七道门校验）。 */
  compensationTools: ReadonlySet<string> | null
}

export interface DebugRuntimeConnector {
  erp: ErpInventoryConnector
  /** mock 只读桩（无外部系统）。 */
  stub: ExternalCaller
  /** 业务工具的 OutcomeLookup（阶段 E 无查询契约时为 null → uncertain+对账）。 */
  lookup?: OutcomeLookup | null
  /**
   * H3-3 段 6：补偿撤销绑定（代码显式声明，无环境变量）。
   * 缺省 = 无绑定（补偿通道零外呼，与生产装配同款缺省）。
   * 提供时必须同时给出绑定注册表，且每个工具过第七道门
   * （登记表契约实证校验，缺失 → 构造抛错，进程拒启）。
   */
  compensation?: {
    registry: ReadonlySet<string>
    /** 缺省 = ErpCompensationCaller（真实撤销连接器）；测试可注入替身。 */
    caller?: CompensationCaller
  }
  /**
   * compute 注册表：正式装配持有（阶段 4 提升），经此传入唯一执行入口。
   * 缺省为空（纯调试桩场景）。
   */
  computes?: ReadonlyMap<string, (input: {
    args: unknown
    stepOutputs: ReadonlyMap<number, unknown>
    workflowInput: unknown
  }) => unknown>
  /**
   * D-4：业务前提校验登记表（toolName → validator）。缺省空表——进入派发路径的
   * 写步骤缺登记即拒派发（fail-closed），读步骤不受影响。生产/调试同一装配。
   */
  businessPreconditions?: ReadonlyMap<string, BusinessPreconditionValidator>
}

const BUSINESS_TOOLS = new Set([
  'boss_agent_query_stock',
  'boss_agent_query_purchase_order',
  'boss_agent_query_open_purchase_orders',
  'boss_agent_create_purchase_order',
])

export function buildDebugWorkflowRuntime(
  storage: BossAgentStorage,
  workflowService: WorkflowService,
  reconciler: MaterializationReconciler,
  devSigning: DebugWorkflowRuntime['devSigning'],
  connector: DebugRuntimeConnector,
): DebugWorkflowRuntime {
  const repos = workflowService.repositories
  const supplyCaller = new SupplyChainCaller(connector.erp, repos.engineWorkflows)

  const compositeCaller: ExternalCaller = {
    async call(input) {
      // ExternalCaller 入参不含工具名：从引擎步骤解析后路由
      const step = repos.engineWorkflows.getStep(input.stepId)
      if (step && BUSINESS_TOOLS.has(step.toolName ?? '')) return supplyCaller.call(input)
      return connector.stub.call(input)
    },
  }

  const executionEntry = new ExecutionEntry({
    storage,
    externalCaller: compositeCaller,
    // 阶段 D：compute 节点（纯函数，无外呼）；阶段 4 起注册表由正式装配持有并传入
    computes: connector.computes ?? new Map(),
    // D-4：业务前提校验登记表（缺省空表=写步骤缺登记拒派发）
    businessPreconditions: connector.businessPreconditions,
    // H3-3 段 6：补偿绑定注册表（缺省空集=零外呼；提供时过第七道门）
    compensationTools: connector.compensation
      ? validateCompensationBindings(connector.compensation.registry)
      : undefined,
    // 工厂：每次 tick 用该次 JWT 身份构造治理授权器；mock 工具显式放行
    authorizer: (caller: CallerContext): StepAuthorizer => {
      const gov = new GovernanceStepAuthorizer(caller)
      return {
        async authorize(input) {
          if (BUSINESS_TOOLS.has(input.step.toolName ?? '')) return gov.authorize(input)
          return { allowed: true }
        },
      }
    },
  })

  const recovery = new RecoveryService({
    storage,
    // H3-3 段 5：缺省 mock 契约 lookup（仍可显式传 null 回到 uncertain+对账）
    lookup: connector.lookup !== undefined ? connector.lookup : new ErpOutcomeLookup(connector.erp),
    externalSystem: 'mock-erp',
    reconciler,
  })

  return {
    executionEntry,
    recovery,
    workflowService,
    devSigning,
    // H3-3 段 6：补偿 caller + 注册表成对交给 Worker（经 buildWorkflowWorker
    // 注入 Supervisor）；无声明时两者皆 null（零外呼缺省）。
    ...(connector.compensation
      ? {
          compensationCaller: connector.compensation.caller
            ?? new ErpCompensationCaller(connector.erp, repos.engineWorkflows),
          compensationTools: validateCompensationBindings(connector.compensation.registry) as ReadonlySet<string>,
        }
      : { compensationCaller: null, compensationTools: null }),
  }
}
