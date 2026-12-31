/**
 * H3-3 段 6：补偿绑定登记表（设计 §9，第七道门）。
 *
 * 每个可绑定的逆向写工具必须有契约实证条目；Supervisor 构造时校验绑定集
 * 内每个工具在登记表有实证条目，缺失 → 启动抛错（fail-closed，比运行期
 * blocked 更早暴露登记表失效）。
 *
 * 本表与装配代码同仓维护、同提交变更（H3-2 §341 冻结约束：无"配个 URL
 * 就开"的环境变量）；每行必须可回溯到具体测试。
 */
import type { ToolKind } from '@boss-agent/contracts'

/** 登记表条目（§9 v2）。 */
export interface BindingRegistryEntry {
  tool: string
  kind: ToolKind
  /** 连接器方法名（代码回溯用）。 */
  connectorMethod: string
  /** 幂等键转发方式：engine-forwarded = 引擎键原样出站（类型必填）。 */
  idempotencyKey: 'engine-forwarded'
  /**
   * 服务端去重实证等级：
   * - mock-verified：mock ERP 契约实证通过（P38）
   * - erp-contract：真实 ERP 实证（须 P48 三项人工核验通过后登记）
   * - none：无实证（绑定被第七道门拒绝）
   */
  serverDedupVerified: 'mock-verified' | 'erp-contract' | 'none'
  /** 实证测试引用（文件路径，登记表可回溯要求）。 */
  evidence: string[]
  /** lookup 声明：none 时该工具的 uncertain 一律人工对账（§9 校验规则）。 */
  lookup: 'mock-verified' | 'erp-contract' | 'none'
}

/**
 * 登记表（代码化常量；与装配同提交变更）。
 *
 * 本阶段（H3-3）末的登记状态：
 * - boss_agent_revoke_purchase_order：mock 契约实证 + mock lookup 实证；
 *   绑定仅存在于测试/调试装配，生产装配不提供绑定集。
 * - 真实 ERP 条目（erp-contract 级）在 P48 人工核验前不得出现。
 */
export const COMPENSATION_BINDING_REGISTRY: ReadonlyMap<string, BindingRegistryEntry> = new Map([
  ['boss_agent_revoke_purchase_order', {
    tool: 'boss_agent_revoke_purchase_order',
    kind: 'write',
    connectorMethod: 'ErpInventoryConnector.revokePurchaseOrder',
    idempotencyKey: 'engine-forwarded',
    serverDedupVerified: 'mock-verified',
    evidence: [
      'tests/integration/mock-erp-revoke-endpoints.test.ts', // P38 契约实证（同键重放/无键 400/响应丢失）
      'tests/supply-chain/connector-write.test.ts', // 段 2 连接器层
      'tests/capability-api/erp-write-caller.test.ts', // 段 5 调用器矩阵
    ],
    lookup: 'mock-verified',
  }],
])

/** 登记表校验错误（第七道门拒绝的原因，启动时抛出）。 */
export class BindingRegistryError extends Error {
  constructor(readonly missingTools: readonly string[]) {
    super(`绑定登记表缺少契约实证条目：${missingTools.join(', ')}（H3-3 §8 第七道门，fail-closed）`)
    this.name = 'BindingRegistryError'
  }
}

/**
 * 第七道门：校验绑定集内每个工具在登记表有 serverDedupVerified != 'none'
 * 的实证条目。通过返回原集合；否则抛 BindingRegistryError（进程拒启）。
 */
export function validateCompensationBindings(bindings: ReadonlySet<string>): ReadonlySet<string> {
  const missing: string[] = []
  for (const tool of bindings) {
    const entry = COMPENSATION_BINDING_REGISTRY.get(tool)
    if (!entry || entry.serverDedupVerified === 'none') missing.push(tool)
  }
  if (missing.length > 0) throw new BindingRegistryError(missing)
  return bindings
}
