import { describe, expect, it } from 'vitest'
import { BOSS_AGENT_TOOL, BOSS_AGENT_TOOL_KIND, type CallerContext } from '@boss-agent/contracts'
import { GovernanceService, GOVERNANCE_BUILTIN_POLICY_VERSION, KNOWLEDGE_SPACE_PERMISSION_RULES } from '@boss-agent/governance'

describe('决策元数据（development-plan 2.1）与租户不匹配判定（2.3）', () => {
  const caller: CallerContext = {
    subject: 'u-meta',
    tenant: 't-meta',
    dataScopes: [],
    permissions: ['region:read'],
    source: 'trusted-entry',
  }

  it('每次判定产出 authzDecisionId（UUID 形态、两次判定不同）与 policyVersion（缺省内置版本）', () => {
    const governance = new GovernanceService()
    const d1 = governance.authorize({ caller, toolName: BOSS_AGENT_TOOL.listReadableRegions, arguments: {} })
    const d2 = governance.authorize({ caller, toolName: BOSS_AGENT_TOOL.listReadableRegions, arguments: {} })
    expect(d1.authzDecisionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(d1.policyVersion).toBe(GOVERNANCE_BUILTIN_POLICY_VERSION)
    // 同一输入重判：permit/deny 结论确定，但判定行为 id 不同（审计可区分"哪一次判定"）
    expect(d2.authzDecisionId).not.toBe(d1.authzDecisionId)
    expect(d2.permitted).toBe(d1.permitted)
  })

  it('拒绝判定同样携带元数据；policyVersion 可经装配选项注入（未来策略外置的接缝）', () => {
    const governance = new GovernanceService({ policyVersion: 'boss-agent-governance-file:v2026-11' })
    const d = governance.authorize({ caller: { ...caller, permissions: [] }, toolName: BOSS_AGENT_TOOL.listReadableRegions, arguments: {} })
    expect(d).toMatchObject({
      permitted: false,
      code: 'unauthorized-tool',
      policyVersion: 'boss-agent-governance-file:v2026-11',
    })
    expect(d.authzDecisionId).toBeTruthy()
  })

  it('2.3：参数声明不同 tenant → tenant-mismatch 拒绝（对所有受治理工具一致，先于工具分支）', () => {
    const governance = new GovernanceService()
    const foreign = { ...caller, tenant: 't-other' as const }
    void foreign
    // caller.tenant=t-meta，参数声明 t-other
    for (const toolName of [BOSS_AGENT_TOOL.listReadableRegions, BOSS_AGENT_TOOL.queryStock, BOSS_AGENT_TOOL.queryPurchaseOrder]) {
      const d = governance.authorize({ caller, toolName, arguments: { tenant: 't-other' } })
      expect(d, toolName).toMatchObject({ permitted: false, code: 'tenant-mismatch' })
      if (!d.permitted) expect(d.reason).toContain('t-other')
    }
  })

  it('2.3：声明与主体一致的冗余 tenant 容忍；空串 tenant 参数视为不匹配（空≠主体租户）', () => {
    const governance = new GovernanceService()
    expect(
      governance.authorize({ caller, toolName: BOSS_AGENT_TOOL.listReadableRegions, arguments: { tenant: 't-meta' } }).permitted,
    ).toBe(true)
    // 空串也是"声明了不同的租户"——拒绝而非当未声明处理
    expect(
      governance.authorize({ caller, toolName: BOSS_AGENT_TOOL.listReadableRegions, arguments: { tenant: '' } }),
    ).toMatchObject({ permitted: false, code: 'tenant-mismatch' })
  })
})

const baseCaller: CallerContext = {
  subject: 'u1',
  tenant: 't-dev',
  dataScopes: ['CN-NORTH', 'CN-EAST'],
  permissions: ['region:read'],
  source: 'trusted-entry',
}

describe('GovernanceService 授权矩阵', () => {
  const governance = new GovernanceService()

  it('身份缺失即拒绝（missing-identity）', () => {
    const decision = governance.authorize({ caller: undefined, toolName: BOSS_AGENT_TOOL.listReadableRegions, arguments: {} })
    expect(decision).toMatchObject({ permitted: false, code: 'missing-identity' })
  })

  it('无权限的主体被拒绝', () => {
    const decision = governance.authorize({
      caller: { ...baseCaller, permissions: [] },
      toolName: BOSS_AGENT_TOOL.listReadableRegions,
      arguments: {},
    })
    expect(decision).toMatchObject({ permitted: false, code: 'unauthorized-tool' })
  })

  it('列表工具：有权限即放行', () => {
    const decision = governance.authorize({ caller: baseCaller, toolName: BOSS_AGENT_TOOL.listReadableRegions, arguments: {} })
    expect(decision.permitted).toBe(true)
  })

  it('区域详情：范围内放行，范围外拒绝（不只检查工具名）', () => {
    const allowed = governance.authorize({
      caller: baseCaller,
      toolName: BOSS_AGENT_TOOL.describeRegion,
      arguments: { code: 'CN-NORTH' },
    })
    const denied = governance.authorize({
      caller: baseCaller,
      toolName: BOSS_AGENT_TOOL.describeRegion,
      arguments: { code: 'CN-SOUTH' },
    })
    expect(allowed.permitted).toBe(true)
    expect(denied).toMatchObject({ permitted: false, code: 'out-of-scope' })
  })

  it('策略表外的工具一律拒绝', () => {
    const decision = governance.authorize({ caller: baseCaller, toolName: 'rm_rf', arguments: {} })
    expect(decision).toMatchObject({ permitted: false, code: 'unauthorized-tool' })
  })

  it('development-config 身份不享有特权：判定规则与可信身份一致', () => {
    const decision = governance.authorize({
      caller: { ...baseCaller, source: 'development-config' },
      toolName: BOSS_AGENT_TOOL.describeRegion,
      arguments: { code: 'CN-SOUTH' },
    })
    expect(decision).toMatchObject({ permitted: false, code: 'out-of-scope' })
  })


  describe('库存查询（阶段四）', () => {
    const stockCaller: CallerContext = {
      subject: 'stock-user', tenant: 'te',
      dataScopes: ['F01', 'F02'], permissions: ['stock:read'], source: 'trusted-entry',
    }

    it('有权限且工厂在范围内放行', () => {
      expect(governance.authorize({ caller: stockCaller, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant: 'F01' } })).toMatchObject({ permitted: true })
    })

    it('无 stock:read 拒绝', () => {
      expect(governance.authorize({ caller: { ...stockCaller, permissions: [] }, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant: 'F01' } }))
        .toMatchObject({ permitted: false, code: 'unauthorized-tool' })
    })

    it('工厂缺失/空/非法格式拒绝', () => {
      for (const plant of [undefined, '', 'bad plant!', 'a/b']) {
        expect(governance.authorize({ caller: stockCaller, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant } }))
          .toMatchObject({ permitted: false, code: 'out-of-scope' })
      }
    })

    it('dataScopes 含非法路径片段时，该片段仍被格式校验拦截（删除 PLANT_PATTERN 此用例变红）', () => {
      const malicious: CallerContext = { ...stockCaller, dataScopes: ['F01', 'F01/../etc'] }
      // 若删除格式正则，'F01/../etc' 会命中 dataScopes.includes 而错误放行
      expect(governance.authorize({ caller: malicious, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant: 'F01/../etc' } }))
        .toMatchObject({ permitted: false, code: 'out-of-scope' })
    })

    it('工厂不在范围拒绝；空 dataScopes 默认拒绝', () => {
      expect(governance.authorize({ caller: stockCaller, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant: 'F99' } }))
        .toMatchObject({ permitted: false, code: 'out-of-scope' })
      expect(governance.authorize({ caller: { ...stockCaller, dataScopes: [] }, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant: 'F01' } }))
        .toMatchObject({ permitted: false, code: 'out-of-scope' })
    })

    it('采购单需 purchase:read；声明不同 tenant → tenant-mismatch 拒绝（development-plan 2.3）', () => {
      const withPurchase: CallerContext = { ...stockCaller, permissions: ['purchase:read'] }
      // 2.3 落地：参数声明与主体不同的 tenant 是越权尝试，拒绝而非静默忽略
      // （旧断言"tenant 参数不影响判定"与被冻结计划文档冲突，按铁律 2 以文档为准修正）。
      const mismatch = governance.authorize({ caller: withPurchase, toolName: BOSS_AGENT_TOOL.queryPurchaseOrder, arguments: { orderNo: 'PO-1', tenant: 'other' } })
      expect(mismatch).toMatchObject({ permitted: false, code: 'tenant-mismatch' })
      // 声明与主体一致的冗余 tenant：容忍（不提升权限）
      expect(governance.authorize({ caller: withPurchase, toolName: BOSS_AGENT_TOOL.queryPurchaseOrder, arguments: { orderNo: 'PO-1', tenant: stockCaller.tenant } }))
        .toMatchObject({ permitted: true })
      // 不声明 tenant：行为不变
      expect(governance.authorize({ caller: withPurchase, toolName: BOSS_AGENT_TOOL.queryPurchaseOrder, arguments: { orderNo: 'PO-1' } }))
        .toMatchObject({ permitted: true })
      expect(governance.authorize({ caller: stockCaller, toolName: BOSS_AGENT_TOOL.queryPurchaseOrder, arguments: { orderNo: 'PO-1' } }))
        .toMatchObject({ permitted: false, code: 'unauthorized-tool' })
    })

    it('权限每次现判：撤权后立即拒绝', () => {
      expect(governance.authorize({ caller: stockCaller, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant: 'F01' } }))
        .toMatchObject({ permitted: true })
      expect(governance.authorize({ caller: { ...stockCaller, permissions: [] }, toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant: 'F01' } }))
        .toMatchObject({ permitted: false })
    })
  })

  describe('Agent 工作流工具（boss_agent_start/get_workflow）', () => {
    const wfCaller: CallerContext = {
      ...baseCaller,
      permissions: ['workflow:start', 'workflow:read'],
    }

    it('两个工具均属受治理工具（白名单自动覆盖）', () => {
      expect(GovernanceService.isGovernedTool(BOSS_AGENT_TOOL.startWorkflow)).toBe(true)
      expect(GovernanceService.isGovernedTool(BOSS_AGENT_TOOL.getWorkflow)).toBe(true)
    })

    it('boss_agent_start_workflow 需 workflow:start；有则放行、无则拒绝', () => {
      expect(governance.authorize({ caller: wfCaller, toolName: BOSS_AGENT_TOOL.startWorkflow, arguments: {} }))
        .toMatchObject({ permitted: true })
      expect(governance.authorize({ caller: { ...wfCaller, permissions: ['workflow:read'] }, toolName: BOSS_AGENT_TOOL.startWorkflow, arguments: {} }))
        .toMatchObject({ permitted: false, code: 'unauthorized-tool' })
    })

    it('boss_agent_get_workflow 需 workflow:read；start 权限不代读', () => {
      expect(governance.authorize({ caller: wfCaller, toolName: BOSS_AGENT_TOOL.getWorkflow, arguments: {} }))
        .toMatchObject({ permitted: true })
      expect(governance.authorize({ caller: { ...wfCaller, permissions: ['workflow:start'] }, toolName: BOSS_AGENT_TOOL.getWorkflow, arguments: {} }))
        .toMatchObject({ permitted: false, code: 'unauthorized-tool' })
    })

    it('不做工厂数据范围判定（租户级对象，参数中的 plant 不影响授权）', () => {
      expect(governance.authorize({ caller: { ...wfCaller, dataScopes: [] }, toolName: BOSS_AGENT_TOOL.startWorkflow, arguments: { plant: 'HB03' } }))
        .toMatchObject({ permitted: true })
    })
  })
})

// ── H3-3 段 4：写工具治理分支（P44 第二道门的一半：治理拒绝 → 零外呼前提）──
describe('写工具治理分支（H3-3 段 4）', () => {
  const governance = new GovernanceService()
  const writer: CallerContext = {
    subject: 'u-writer',
    tenant: 't-huabei',
    dataScopes: ['HB01', 'HB03'],
    permissions: ['purchase:write'],
    source: 'trusted-entry',
  }

  it('boss_agent_create_purchase_order：purchase:write + 工厂在范围内放行', () => {
    expect(governance.authorize({
      caller: writer, toolName: BOSS_AGENT_TOOL.createPurchaseOrder, arguments: { plant: 'HB01' },
    })).toMatchObject({ permitted: true })
  })

  it('boss_agent_create_purchase_order：无 purchase:write 拒绝（purchase:read 不代写）', () => {
    expect(governance.authorize({
      caller: { ...writer, permissions: ['purchase:read'] },
      toolName: BOSS_AGENT_TOOL.createPurchaseOrder, arguments: { plant: 'HB01' },
    })).toMatchObject({ permitted: false, code: 'unauthorized-tool' })
  })

  it('boss_agent_create_purchase_order：工厂越权/缺失/非法格式拒绝', () => {
    expect(governance.authorize({
      caller: writer, toolName: BOSS_AGENT_TOOL.createPurchaseOrder, arguments: { plant: 'F11' },
    })).toMatchObject({ permitted: false, code: 'out-of-scope' })
    expect(governance.authorize({
      caller: writer, toolName: BOSS_AGENT_TOOL.createPurchaseOrder, arguments: {},
    })).toMatchObject({ permitted: false, code: 'out-of-scope' })
    expect(governance.authorize({
      caller: writer, toolName: BOSS_AGENT_TOOL.createPurchaseOrder, arguments: { plant: 'HB01; drop' },
    })).toMatchObject({ permitted: false, code: 'out-of-scope' })
  })

  it('boss_agent_revoke_purchase_order：purchase:write 放行（补偿执行出口由 D4 人工确认另控）', () => {
    expect(governance.authorize({
      caller: writer, toolName: BOSS_AGENT_TOOL.revokePurchaseOrder, arguments: {},
    })).toMatchObject({ permitted: true })
    expect(governance.authorize({
      caller: { ...writer, permissions: [] }, toolName: BOSS_AGENT_TOOL.revokePurchaseOrder, arguments: {},
    })).toMatchObject({ permitted: false, code: 'unauthorized-tool' })
  })

  it('kind 分级表：两个写工具为 write，既有读工具为 read，未知工具不在表内', async () => {
    const { BOSS_AGENT_TOOL_KIND } = await import('@boss-agent/contracts')
    expect(BOSS_AGENT_TOOL_KIND[BOSS_AGENT_TOOL.createPurchaseOrder]).toBe('write')
    expect(BOSS_AGENT_TOOL_KIND[BOSS_AGENT_TOOL.revokePurchaseOrder]).toBe('write')
    expect(BOSS_AGENT_TOOL_KIND[BOSS_AGENT_TOOL.queryStock]).toBe('read')
    expect(BOSS_AGENT_TOOL_KIND['boss_agent_not_a_tool']).toBeUndefined()
  })
})

describe('管理面逐方法授权（阶段六）', () => {
  const governance = new GovernanceService()
  const admin: CallerContext = {
    subject: 'u-ops',
    tenant: 't-huabei',
    dataScopes: [],
    permissions: [
      'admin:health:read', 'admin:audit:read', 'admin:tasks:read',
      'admin:workflows:read', 'admin:trace:read',
      'admin:capabilities:read', 'admin:alerts:read',
    ],
    source: 'trusted-entry',
  }
  const businessOnly: CallerContext = { ...admin, subject: 'u-biz', permissions: ['workflow:read', 'stock:read'] }

  it.each([
    [BOSS_AGENT_TOOL.adminHealth, 'admin:health:read'],
    [BOSS_AGENT_TOOL.adminAuditRead, 'admin:audit:read'],
    [BOSS_AGENT_TOOL.adminTasksRead, 'admin:tasks:read'],
    [BOSS_AGENT_TOOL.adminWorkflowsRead, 'admin:workflows:read'],
    [BOSS_AGENT_TOOL.adminTraceRead, 'admin:trace:read'],
    [BOSS_AGENT_TOOL.adminCapabilitiesRead, 'admin:capabilities:read'],
    [BOSS_AGENT_TOOL.adminAlertsRead, 'admin:alerts:read'],
  ] as const)('%s：持对应 admin 权限放行（%s）', (tool, permission) => {
    expect(governance.authorize({ caller: admin, toolName: tool, arguments: {} })).toMatchObject({ permitted: true })
    void permission
  })

  it.each([
    BOSS_AGENT_TOOL.adminHealth, BOSS_AGENT_TOOL.adminAuditRead, BOSS_AGENT_TOOL.adminTasksRead,
    BOSS_AGENT_TOOL.adminWorkflowsRead, BOSS_AGENT_TOOL.adminTraceRead,
    BOSS_AGENT_TOOL.adminCapabilitiesRead, BOSS_AGENT_TOOL.adminAlertsRead,
  ])('%s：仅业务权限拒绝（workflow:read 等不构成管理授权）', (tool) => {
    expect(governance.authorize({ caller: businessOnly, toolName: tool, arguments: {} }))
      .toMatchObject({ permitted: false, code: 'unauthorized-tool' })
  })

  it('admin:cross-tenant:read 不映射任何工具：持有也不产生放行通道', () => {
    const cross = { ...admin, permissions: ['admin:cross-tenant:read'] }
    expect(governance.authorize({ caller: cross, toolName: BOSS_AGENT_TOOL.adminAuditRead, arguments: {} }))
      .toMatchObject({ permitted: false })
  })

  it('管理工具全部为 read kind', async () => {
    const { BOSS_AGENT_TOOL_KIND } = await import('@boss-agent/contracts')
    for (const t of [
      BOSS_AGENT_TOOL.adminHealth, BOSS_AGENT_TOOL.adminAuditRead, BOSS_AGENT_TOOL.adminTasksRead,
      BOSS_AGENT_TOOL.adminWorkflowsRead, BOSS_AGENT_TOOL.adminTraceRead,
      BOSS_AGENT_TOOL.adminCapabilitiesRead, BOSS_AGENT_TOOL.adminAlertsRead,
    ]) {
      expect(BOSS_AGENT_TOOL_KIND[t]).toBe('read')
    }
  })
})

describe('K2 知识空间管理授权（v0.2 §七：注册式规则表）', () => {
  const governance = new GovernanceService()
  const spaceAdmin: CallerContext = {
    subject: 'u-space',
    tenant: 't-kb',
    dataScopes: [],
    permissions: ['knowledge:space:create', 'knowledge:space:admin'],
    source: 'trusted-entry',
  }
  // writer 语义组合：能写知识（ingest）但不能管人——角色不参与授权判定的裁决面
  const writerOnly: CallerContext = { ...spaceAdmin, subject: 'u-writer', permissions: ['knowledge:ingest', 'knowledge:search'] }

  it.each([
    [BOSS_AGENT_TOOL.createKnowledgeSpace, 'knowledge:space:create'],
    [BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers, 'knowledge:space:admin'],
  ] as const)('%s：持对应 permission 放行（%s）', (tool, permission) => {
    expect(governance.authorize({ caller: spaceAdmin, toolName: tool, arguments: {} })).toMatchObject({ permitted: true })
    void permission
  })

  it.each([
    BOSS_AGENT_TOOL.createKnowledgeSpace,
    BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers,
  ])('%s：仅 ingest/search 权限拒绝（writer 无授权入口）', (tool) => {
    expect(governance.authorize({ caller: writerOnly, toolName: tool, arguments: {} }))
      .toMatchObject({ permitted: false, code: 'unauthorized-tool' })
  })

  it('注册式规则表与 switch 判定同源（KNOWLEDGE_SPACE_PERMISSION_RULES 供装配校验复用）', async () => {
    const { KNOWLEDGE_SPACE_PERMISSION_RULES } = await import('@boss-agent/governance')
    expect(KNOWLEDGE_SPACE_PERMISSION_RULES[BOSS_AGENT_TOOL.createKnowledgeSpace]).toBe('knowledge:space:create')
    expect(KNOWLEDGE_SPACE_PERMISSION_RULES[BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers]).toBe('knowledge:space:admin')
    // 两工具均为 write kind（治理/登记表共用分级）
    const { BOSS_AGENT_TOOL_KIND } = await import('@boss-agent/contracts')
    expect(BOSS_AGENT_TOOL_KIND[BOSS_AGENT_TOOL.createKnowledgeSpace]).toBe('write')
    expect(BOSS_AGENT_TOOL_KIND[BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers]).toBe('write')
  })

  it('policyVersion 随规则表变更升版（当前 v6，审计重放可区分）', () => {
    expect(GOVERNANCE_BUILTIN_POLICY_VERSION).toBe('boss-agent-governance-builtin:v6')
  })

  it('boss_agent_list_knowledge_spaces：只读分支入注册表，gate 在 knowledge:search（W4 阶段 2）', () => {
    expect(KNOWLEDGE_SPACE_PERMISSION_RULES[BOSS_AGENT_TOOL.listKnowledgeSpaces]).toBe('knowledge:search')
    // 持 search 权限放行（列表可见范围由 SQL 成员谓词强制，不是 permission 面）
    expect(governance.authorize({ caller: { ...spaceAdmin, permissions: ['knowledge:search'] }, toolName: BOSS_AGENT_TOOL.listKnowledgeSpaces, arguments: {} }))
      .toMatchObject({ permitted: true })
    // 无 search 权限拒绝
    expect(governance.authorize({ caller: { ...spaceAdmin, permissions: ['knowledge:ingest'] }, toolName: BOSS_AGENT_TOOL.listKnowledgeSpaces, arguments: {} }))
      .toMatchObject({ permitted: false, code: 'unauthorized-tool' })
    // kind 分级：只读
    expect(BOSS_AGENT_TOOL_KIND[BOSS_AGENT_TOOL.listKnowledgeSpaces]).toBe('read')
  })
})
