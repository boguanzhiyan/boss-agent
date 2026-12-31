import { randomUUID } from 'node:crypto'
import {
  BOSS_AGENT_ACTION,
  BOSS_AGENT_TOOL,
  PLANT_PATTERN,
  type AuthorizationDecision,
  type AuthorizationDenyCode,
  type AuthorizationRequest,
  type CallerSource,
} from '@boss-agent/contracts'

/**
 * 治理选项。
 * allowedSources：身份来源白名单；undefined = 不限制（兼容开发 profile），
 * 生产/骨架验收装配传 ['trusted-entry']，development-config 身份一律拒绝。
 * 强制点①（capability-api）与②（pre-execute）共用同一选项与判定。
 */
export interface GovernanceOptions {
  readonly allowedSources?: readonly CallerSource[]
  /**
   * 策略版本标识（development-plan 2.1，审计重放关联键）。
   * 缺省为内置规则集版本 {@link GOVERNANCE_BUILTIN_POLICY_VERSION}；
   * 未来策略外置（文件/服务下发）时由装配层注入真实版本。
   */
  readonly policyVersion?: string
}

/**
 * 内置规则集的策略版本。规则集目前是硬编码 switch——版本随代码变更，
 * 该常量必须在**规则语义发生变化**时同步升版（改名即升版），
 * 否则审计重放无法区分"按旧策略拒绝"与"按新策略拒绝"。
 * v3：EIP P4 新增 boss_agent_semantic_query 分支（语义查询：Capability 授权 + 数据范围现判）。
 * v4：K2 新增知识空间管理两分支——采用注册式规则表（KNOWLEDGE_SPACE_PERMISSION_RULES），
 *     不再为纯 permission 判定继续膨胀 switch（治理包债务偿还，v0.2 §七）。
 * v5：W4 阶段 2 注册式规则表新增 boss_agent_list_knowledge_spaces（空间列表只读，
 *     gate 在 knowledge:search——列表可见范围由 SQL 成员谓词强制）。
 * v6：阶段 2 结构化数据查询 boss_agent_owner_data_query，gate 在 owner:data:analyze。
 */
export const GOVERNANCE_BUILTIN_POLICY_VERSION = 'boss-agent-governance-builtin:v6'

/**
 * K2 知识空间管理的注册式权限规则（v0.2 §七：新增 knowledge 分支表驱动，
 * 既有硬编码分支不动）。工具名 → 所需 permission 的纯映射；带 args 语义的
 * 分支仍走 switch（如 ownerQuery 的 connectionId/scope 判定），注册表只收
 * "纯 permission 判定"的分支，避免表驱动承载不了的结构被硬塞。
 */
export const KNOWLEDGE_SPACE_PERMISSION_RULES: Readonly<Record<string, string>> = Object.freeze({
  [BOSS_AGENT_TOOL.createKnowledgeSpace]: BOSS_AGENT_ACTION.knowledgeSpaceCreate,
  [BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers]: BOSS_AGENT_ACTION.knowledgeSpaceAdmin,
  // 2026-11-22 卡片「删除空间」：与成员管理同 gate（knowledge:space:admin），
  // 空间角色不参与；文档不物理删除（归入租户公共文档库），审计事务内 fail-closed。
  [BOSS_AGENT_TOOL.deleteKnowledgeSpace]: BOSS_AGENT_ACTION.knowledgeSpaceDelete,
  // W4 阶段 2：空间列表只读分支——按成员资格过滤在 SpaceService.listSpaces SQL 内
  // 强制（与检索同口径），本 permission 只 gate "能调列表端点"这一层。
  [BOSS_AGENT_TOOL.listKnowledgeSpaces]: BOSS_AGENT_ACTION.knowledgeSearch,
})

/**
 * Boss Agent 确定性授权服务。
 *
 * 规则：subject × tenant × permissions × dataScopes 的纯判定，无 I/O、无提示词。
 * 本服务只负责"该调用是否允许发起"；返回数据的范围过滤由业务服务执行，
 * 使直接调用业务服务的入口同样受控。权限每次调用现判，不缓存。
 *
 * 每次判定产出决策元数据（authzDecisionId/policyVersion）：authzDecisionId
 * 标识"这一次判定行为"（供审计事件关联），不影响 permit/deny 结论的确定性。
 */
export class GovernanceService {
  private readonly policyVersion: string

  constructor(private readonly options: GovernanceOptions = {}) {
    this.policyVersion = options.policyVersion ?? GOVERNANCE_BUILTIN_POLICY_VERSION
  }

  /** 判定工具是否属于本治理策略（供装配期白名单校验复用）。 */
  static isGovernedTool(toolName: string): boolean {
    return (Object.values(BOSS_AGENT_TOOL) as string[]).includes(toolName)
  }

  authorize(request: AuthorizationRequest): AuthorizationDecision {
    const { caller, toolName, arguments: args } = request
    const meta: DecisionMeta = { authzDecisionId: randomUUID(), policyVersion: this.policyVersion }

    if (caller === undefined) {
      return this.deny('missing-identity', '缺少可信调用主体上下文，拒绝执行', meta)
    }

    if (this.options.allowedSources && !this.options.allowedSources.includes(caller.source)) {
      return this.deny('untrusted-source', `身份来源 ${caller.source} 不被本装配信任，拒绝执行`, meta)
    }

    // 租户不匹配判定（development-plan 2.3）：tenant 只能来自可信调用上下文，
    // 参数中显式声明一个**不同** tenant 是越权尝试（或客户端错误），拒绝而非
    // 静默忽略——静默忽略会让调用方误以为"已按声明租户执行"。声明与主体一致
    // 的冗余 tenant 容忍（不提升权限，等同未声明）。
    const argTenant = typeof args.tenant === 'string' ? args.tenant : undefined
    if (argTenant !== undefined && argTenant !== caller.tenant) {
      return this.deny(
        'tenant-mismatch',
        `租户不匹配：参数声明 tenant=${argTenant} 与主体租户 ${caller.tenant} 不符`,
        meta,
      )
    }

    switch (toolName) {
      case BOSS_AGENT_TOOL.listReadableRegions:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.regionList, meta)
      case BOSS_AGENT_TOOL.describeRegion: {
        const base = this.requirePermission(caller, BOSS_AGENT_ACTION.regionDescribe, meta)
        if (!base.permitted) return base
        const code = typeof args.code === 'string' ? args.code : undefined
        if (code === undefined) {
          return this.deny('out-of-scope', '缺少区域代码参数', meta)
        }
        if (!caller.dataScopes.includes(code)) {
          return this.deny('out-of-scope', `主体 ${caller.subject} 无权访问区域 ${code}`, meta)
        }
        return this.permit(meta)
      }
      case BOSS_AGENT_TOOL.queryStock: {
        const base = this.requirePermission(caller, BOSS_AGENT_ACTION.stockQuery, meta)
        if (!base.permitted) return base
        const plant = typeof args.plant === 'string' ? args.plant : undefined
        if (plant === undefined || !PLANT_PATTERN.test(plant)) {
          return this.deny('out-of-scope', '工厂参数缺失或格式非法', meta)
        }
        if (caller.dataScopes.length === 0 || !caller.dataScopes.includes(plant)) {
          return this.deny('out-of-scope', `主体 ${caller.subject} 无权访问工厂 ${plant}`, meta)
        }
        return this.permit(meta)
      }
      case BOSS_AGENT_TOOL.queryPurchaseOrder: {
        // 采购单不按工厂而按租户；tenant 由可信上下文确定，模型参数不接受 tenant。
        return this.requirePermission(caller, BOSS_AGENT_ACTION.purchaseQuery, meta)
      }
      case BOSS_AGENT_TOOL.queryOpenPurchaseOrders: {
        // 阶段 D：按工厂+物料查未结采购单。工厂与库存查询同一数据范围规则，
        // 避免"能查库存却查不到该厂在途"的越权组合。
        const base = this.requirePermission(caller, BOSS_AGENT_ACTION.purchaseQuery, meta)
        if (!base.permitted) return base
        const plant = typeof args.plant === 'string' ? args.plant : undefined
        if (plant === undefined || !PLANT_PATTERN.test(plant)) {
          return this.deny('out-of-scope', '工厂参数缺失或格式非法', meta)
        }
        if (caller.dataScopes.length === 0 || !caller.dataScopes.includes(plant)) {
          return this.deny('out-of-scope', `主体 ${caller.subject} 无权访问工厂 ${plant}`, meta)
        }
        return this.permit(meta)
      }
      case BOSS_AGENT_TOOL.ownerConnectionQuery:
      case BOSS_AGENT_TOOL.ownerDataAnalyze:
      case BOSS_AGENT_TOOL.ownerDataQuery: {
        const permission = toolName === BOSS_AGENT_TOOL.ownerConnectionQuery
          ? BOSS_AGENT_ACTION.ownerConnectionQuery
          : BOSS_AGENT_ACTION.ownerDataAnalyze
        const base = this.requirePermission(caller, permission, meta)
        if (!base.permitted) return base
        const connectionId = typeof args.connectionId === 'string' ? args.connectionId : undefined
        const scope = typeof args.scope === 'string' ? args.scope : undefined
        if (!connectionId || !scope || !caller.dataScopes.includes(scope)) {
          return this.deny('out-of-scope', 'Owner 查询缺少连接、数据范围或范围越权', meta)
        }
        return this.permit(meta)
      }
      case BOSS_AGENT_TOOL.searchKnowledge:
        // K1 知识库检索：租户过滤在检索 SQL 内强制（检索时过滤），工具级权限现判。
        return this.requirePermission(caller, BOSS_AGENT_ACTION.knowledgeSearch, meta)
      case BOSS_AGENT_TOOL.getKnowledgeDocument:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.knowledgeRead, meta)
      case BOSS_AGENT_TOOL.ingestKnowledgeDocument:
        // HTTP 管理路径的导入（multipart 上传）；解析失败也不产生半成品
        return this.requirePermission(caller, BOSS_AGENT_ACTION.knowledgeIngest, meta)
      case BOSS_AGENT_TOOL.removeKnowledgeDocument:
      case BOSS_AGENT_TOOL.retryKnowledgeJob:
        // K2 重试（v0.2 §八）：与导入同 permission（knowledge:ingest）；
        // 目标空间 writer 由领域服务二次判定（与入口授权同口径）。
        return this.requirePermission(caller, BOSS_AGENT_ACTION.knowledgeIngest, meta)
      case BOSS_AGENT_TOOL.createKnowledgeSpace:
      case BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers:
      case BOSS_AGENT_TOOL.deleteKnowledgeSpace:
      case BOSS_AGENT_TOOL.listKnowledgeSpaces:
        // K2 知识空间管理（v0.2 §七）：注册式分支（KNOWLEDGE_SPACE_PERMISSION_RULES），
        // 不再膨胀硬编码 switch。授权 gate 在工具级 permission（space:create /
        // space:admin；列表分支 knowledge:search），空间角色不参与判定——writer
        // 只表达"能写知识"，不表达"能管人"。
        return this.requirePermission(caller, KNOWLEDGE_SPACE_PERMISSION_RULES[toolName]!, meta)
      case BOSS_AGENT_TOOL.startWorkflow:
        // Agent 经薄 HTTP 插件创建/启动工作流：本地 pre-execute 这道关只验权限；
        // 租户隔离、生命周期权限门与逐步授权由 capability-api 凭票据独立再判。
        return this.requirePermission(caller, BOSS_AGENT_ACTION.workflowStart, meta)
      case BOSS_AGENT_TOOL.getWorkflow:
        // 只读查询；数据范围对工作流无意义（租户级对象），不做工厂范围判定。
        return this.requirePermission(caller, BOSS_AGENT_ACTION.workflowRead, meta)
      case BOSS_AGENT_TOOL.createPurchaseOrder: {
        // H3-3 段 4（C-4：契约与治理就绪，本阶段不进入 referenceableTools）。
        // 写分支：purchase:write + 工厂 ∈ dataScopes（与 stock:read 同强度）；
        // 无 default-allow、无"仅审计放行"路径。
        const base = this.requirePermission(caller, BOSS_AGENT_ACTION.purchaseWrite, meta)
        if (!base.permitted) return base
        const plant = typeof args.plant === 'string' ? args.plant : undefined
        if (plant === undefined || !PLANT_PATTERN.test(plant)) {
          return this.deny('out-of-scope', '工厂参数缺失或格式非法', meta)
        }
        if (caller.dataScopes.length === 0 || !caller.dataScopes.includes(plant)) {
          return this.deny('out-of-scope', `主体 ${caller.subject} 无权向工厂 ${plant} 写入`, meta)
        }
        return this.permit(meta)
      }
      case BOSS_AGENT_TOOL.revokePurchaseOrder: {
        // H3-3 段 4：补偿逆向写。D4 人工确认为唯一执行出口（workflow:compensate
        // 另有人工操作门）；此处治理判定记录在每步授权审计中。
        const base = this.requirePermission(caller, BOSS_AGENT_ACTION.purchaseWrite, meta)
        if (!base.permitted) return base
        return this.permit(meta)
      }
      case BOSS_AGENT_TOOL.semanticQuery: {
        // EIP P4：语义查询（Ontology 驱动受控查询计划，只读）。
        // 本关：integration:semantic-query 权限 + 数据范围（DataScope）现判——
        // 主体必须至少持有一个数据范围（范围级过滤由 Planner 在计划内强制；
        // 语义授权不替代底层行/字段授权，字段级 sensitivity 在 Planner/脱敏双处生效）。
        const base = this.requirePermission(caller, BOSS_AGENT_ACTION.semanticQuery, meta)
        if (!base.permitted) return base
        if (caller.dataScopes.length === 0) {
          return this.deny('out-of-scope', `主体 ${caller.subject} 无任何数据范围，拒绝语义查询`, meta)
        }
        return this.permit(meta)
      }
      // ── 阶段六：管理面逐方法授权（独立 admin 命名空间，default-deny 兜底）──
      case BOSS_AGENT_TOOL.adminHealth:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.adminHealthRead, meta)
      case BOSS_AGENT_TOOL.adminAuditRead:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.adminAuditRead, meta)
      case BOSS_AGENT_TOOL.adminTasksRead:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.adminTasksRead, meta)
      case BOSS_AGENT_TOOL.adminWorkflowsRead:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.adminWorkflowsRead, meta)
      case BOSS_AGENT_TOOL.adminTraceRead:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.adminTraceRead, meta)
      case BOSS_AGENT_TOOL.adminCapabilitiesRead:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.adminCapabilitiesRead, meta)
      case BOSS_AGENT_TOOL.adminAlertsRead:
        return this.requirePermission(caller, BOSS_AGENT_ACTION.adminAlertsRead, meta)
      default:
        return this.deny('unauthorized-tool', `工具 ${toolName} 不在 Boss Agent 治理策略内`, meta)
    }
  }

  private requirePermission(
    caller: { permissions: readonly string[]; subject: string },
    permission: string,
    meta: DecisionMeta,
  ): AuthorizationDecision {
    if (!caller.permissions.includes(permission)) {
      return this.deny('unauthorized-tool', `主体 ${caller.subject} 缺少权限 ${permission}`, meta)
    }
    return this.permit(meta)
  }

  private permit(meta: DecisionMeta): AuthorizationDecision {
    return { permitted: true, ...meta }
  }

  private deny(code: AuthorizationDenyCode, reason: string, meta: DecisionMeta): AuthorizationDecision {
    return { permitted: false, code, reason, ...meta }
  }
}

/** 决策元数据（authzDecisionId/policyVersion 的传递形态）。 */
interface DecisionMeta {
  authzDecisionId: string
  policyVersion: string
}
