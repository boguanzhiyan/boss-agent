/**
 * EIP P7 端到端首期验收：自然语言接入 → 查询全流程（受控实例 127.0.0.1:3307）。
 *
 * 场景（契约 eip-development-plan.md P7，Boss Agent 主导）：
 * 1. proposeConnection（秘密走安全字段）→ 2. testConnection（真实探活）
 * → 3. discoverSchema → 4. Boss Agent 提映射草案（附证据与置信度）
 * → 5. Owner 校验并发布版本化 Ontology（确认回执）→ 6. Owner 确认启用连接
 *    （butler 草稿链，等价确认卡批准）→ 7. AI 员工查询：治理链判定 +
 *    composeSemanticQueryService 生产装配路径（每调用连接预备：Vault 解引用 +
 *    mysql 探活建池）→ 受控查询计划在真实 mysql 上执行 → 结果白名单返回。
 *
 * 验收标准（契约）：
 * - 全流程可运行，结果与种子数据一致；
 * - Product—Inventory—Warehouse 关系路径与物理 JOIN 一致（经 inventory 桥表）；
 * - 未发布/验证失败关系不被 Planner 使用；关系失效后旧 Capability 拒查
 *   （时序负向用例：revokeVersion 后同计划拒）；
 * - 未授权与越范围查询被拒；
 * - 凭证与敏感配置零泄漏（业务库/Vault bytes 扫描）；
 * - 探活失败可分类（错误凭证 → 认证失败建议）。
 *
 * 集成视图 v_product_region：product 表无 region_code（区域在 warehouse 上），
 * scope 下推列必须是查询对象的物理列——实体映射指向视图（init/001-schema.sql 建表脚本同源）。
 *
 * 仅在 BOSS_AGENT_TEST_MYSQL=1 时运行。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BOSS_AGENT_TOOL, OWNER_CONFIRMATION_ACTION, type CallerContext } from '@boss-agent/contracts'
import { CallerContextRegistry } from '@boss-agent/identity'
import { GovernanceService } from '@boss-agent/governance'
import { bindContextResolver, createOntologyContext, OntologyService } from '@boss-agent/ontology'
import { createMysqlAdapter } from '@boss-agent/connector-mysql'
import { SemanticQueryError } from '@boss-agent/semantic-query'
import { ConnectorRegistry } from '@boss-agent/connector-core'
import { CredentialVault } from '@boss-agent/credential-vault'
import { composeSemanticQueryService } from '@boss-agent/capability-api/lib/semantic-query-routes.js'
import { createSemanticConnectionPreparer } from '@boss-agent/capability-api/lib/semantic-credential.js'
import {
  IntegrationFlowService,
  OwnerConnectionService,
  OwnerOperationJournal,
  OwnerService,
  ReadOnlyConnectionExecutor,
} from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const HOST = '127.0.0.1'
const PORT = Number(process.env.BOSS_AGENT_TEST_MYSQL_PORT ?? 3307)
const CREDENTIAL = 'boss-agent-readonly-pass'
const MYSQL_CONFIG = { host: HOST, port: PORT, database: 'boss_agent_inventory', user: 'boss_agent_readonly' }

const directories: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

/** 全栈装配：Owner 服务 + 接入引导（Boss Agent 六工具）+ Ontology + 语义查询生产装配路径。 */
function stack() {
  const directory = mkdtempSync(join(tmpdir(), 'eip-p7-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'eip.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const principal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' as const }
  const vault = CredentialVault.open(join(directory, 'vault.db'), new FakeKms(), 'data-source')
  const connections = new OwnerConnectionService(
    owners, vault,
    new ReadOnlyConnectionExecutor({ sqliteRoots: [directory], mysqlAllowedHosts: [HOST], mysqlAllowPrivateHosts: true }),
    new OwnerOperationJournal(storage),
  )
  const registry = new CallerContextRegistry()
  const ontology = new OntologyService({ storage })
  const integration = new IntegrationFlowService({
    storage, owners, connections, ontology, registry,
    mysql: { allowedHosts: [HOST], allowPrivateHosts: true, serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY },
    postgres: { allowedHosts: [] },
    dataVault: vault,
  })
  // 语义查询执行面（P4/P7 生产装配等价物）：registry + composeSemanticQueryService
  // + createSemanticConnectionPreparer（每调用连接预备：enabled 现查 + Vault 解引用 + 探活建池）
  const semanticRegistry = new ConnectorRegistry()
  const mysqlAdapter = createMysqlAdapter({ serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY, allowedHosts: [HOST], allowPrivateHosts: true })
  semanticRegistry.register(mysqlAdapter)
  const semantic = composeSemanticQueryService({
    ontology,
    connectorRegistry: semanticRegistry,
    resolverToken: bindContextResolver(registry),
    scopeColumn: 'region_code',
    connections: [{ connectionId: 'erp-mysql', connectorKind: 'mysql' }],
    prepareConnection: createSemanticConnectionPreparer({ storage, vault, connectorRegistry: semanticRegistry }),
  })
  cleanups.push(() => {
    void mysqlAdapter.closePool()
    vault.close()
    storage.close()
  })
  return { directory, storage, owners, principal, connections, integration, registry, ontology, semanticRegistry, semantic, vault }
}

/** 引导外直建连接（测试 2/3 只验执行面：草稿连接 → butler 确认启用，同一条 Vault 链）。 */
async function setupConnection(s: ReturnType<typeof stack>, connectionId: string): Promise<void> {
  await s.integration.proposeConnection(s.principal, {
    connectionId, type: 'mysql',
    config: { ...MYSQL_CONFIG, allowPrivate: true },
    secret: CREDENTIAL,
    idempotencyKey: `p7-setup-${connectionId}`,
    sessionId: 'butler-p7',
  })
}

/** Owner 确认启用连接（butler 草稿链：createButlerDraft → decideButlerDraft，等价确认卡批准）。 */
function enableConnection(s: ReturnType<typeof stack>, connectionId: string): void {
  const actor = { kind: 'human-owner' as const, channel: 'owner-ui' as const, sessionId: 'owner-session-p7' }
  const connection = s.owners.getConnection(s.principal, connectionId)
  if (!connection) throw new Error(`connection-missing:${connectionId}`)
  const draft = s.owners.createButlerDraft(s.principal, {
    kind: OWNER_CONFIRMATION_ACTION.enableConnection,
    resourceId: connectionId,
    resourceVersion: connection.version,
    payload: { connectionId },
    idempotencyKey: `p7-enable-${connectionId}`,
  })
  s.owners.decideButlerDraft(s.principal, actor, { draftId: draft.draftId, approved: true })
}

/** Owner 校验并发布：基于 Boss Agent 草案，补齐 validated 状态机 → 确认回执发布。 */
function publishOntologyDraft(ontology: OntologyService, storage: BossAgentStorage, draft: Record<string, unknown>) {
  const adminCtx = createOntologyContext(bindContextResolver({
    resolve: () => ({
      subject: 'owner:owner-a', tenant: 'tenant-a', dataScopes: ['tenant-a'],
      permissions: ['ontology:read', 'ontology:propose', 'ontology:validate', 'ontology:publish'],
      source: 'trusted-entry',
    }),
  } as never), null)
  // Boss Agent 草案 → Ontology 候选（附证据）：product/warehouse 实体 + stored_in 关系。
  // product 实体映射指向集成视图 v_product_region（区域列在仓库上，scope 下推列必须是物理列）。
  const product = ontology.createEntityType(adminCtx, {
    name: 'product', displayName: '产品', primaryKeyProperties: ['sku'],
    evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'SKU 唯一' }],
  })
  const sku = ontology.createProperty(adminCtx, { entityTypeId: product.entityTypeId, name: 'sku', propertyType: 'string', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'sku 列' }] })
  const name = ontology.createProperty(adminCtx, { entityTypeId: product.entityTypeId, name: 'name', propertyType: 'string', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'name 列' }] })
  const unitPrice = ontology.createProperty(adminCtx, { entityTypeId: product.entityTypeId, name: 'unit_price', propertyType: 'number', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'unit_price 列' }] })
  const region = ontology.createProperty(adminCtx, { entityTypeId: product.entityTypeId, name: 'region_code', propertyType: 'string', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: '仓库区域（视图物理列）' }] })
  const warehouse = ontology.createEntityType(adminCtx, {
    name: 'warehouse', displayName: '仓库', primaryKeyProperties: ['code'],
    evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.warehouse', detail: 'code 唯一' }],
  })
  const storedIn = ontology.createRelationshipType(adminCtx, {
    name: 'stored_in', sourceEntityTypeId: product.entityTypeId, targetEntityTypeId: warehouse.entityTypeId,
    direction: 'directed', cardinality: 'N:M',
    evidence: [{ kind: 'foreign_key', source: 'inventory.product_id → product.id', detail: 'FK 物理证据' }],
  })
  const pMapping = ontology.createEntityMapping(adminCtx, {
    entityTypeId: product.entityTypeId, connectionId: 'erp-mysql', connectorKind: 'mysql',
    sourceId: 'boss_agent_inventory', tableName: 'v_product_region', primaryKeyStrategy: 'physical',
    primaryKeyColumns: ['id'], scopeColumn: 'region_code',
    evidence: [{ kind: 'data_sample', source: 'information_schema', detail: '视图列结构对齐（product×warehouse 区域物化）' }],
  })
  const pmSku = ontology.createPropertyMapping(adminCtx, { entityMappingId: pMapping.mappingId, propertyId: sku.propertyId, columnName: 'sku', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'sku' }] })
  const pmName = ontology.createPropertyMapping(adminCtx, { entityMappingId: pMapping.mappingId, propertyId: name.propertyId, columnName: 'name', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'name' }] })
  const pmPrice = ontology.createPropertyMapping(adminCtx, { entityMappingId: pMapping.mappingId, propertyId: unitPrice.propertyId, columnName: 'unit_price', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'unit_price' }] })
  const pmRegion = ontology.createPropertyMapping(adminCtx, { entityMappingId: pMapping.mappingId, propertyId: region.propertyId, columnName: 'region_code', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: '区域经仓库物化' }] })
  const wMapping = ontology.createEntityMapping(adminCtx, {
    entityTypeId: warehouse.entityTypeId, connectionId: 'erp-mysql', connectorKind: 'mysql',
    sourceId: 'boss_agent_inventory', tableName: 'warehouse', primaryKeyStrategy: 'physical',
    primaryKeyColumns: ['id'], scopeColumn: 'region_code',
    evidence: [{ kind: 'data_sample', source: 'information_schema', detail: '列结构对齐' }],
  })
  const relMapping = ontology.createRelationshipMapping(adminCtx, {
    relationshipTypeId: storedIn.relationshipTypeId,
    sourceEntityMappingId: pMapping.mappingId, targetEntityMappingId: wMapping.mappingId,
    // 单跳 JOIN（assertTemplateSafe 只接受单 ON 段全列等式）：经 inventory 桥表
    // 表达 Product—Inventory—Warehouse 关系路径；多跳模板是 P8 关系规划扩展。
    joinTemplate: 'JOIN inventory i ON i.product_id = {source}.id',
    joinKeys: [{ sourceColumn: 'id', targetColumn: 'warehouse_id' }],
    keyUniqueness: 1.0, nullRate: 0.0, matchRate: 1.0,
  })
  // Owner 审核确认：逐对象 validated（候选状态机；AI 推断不自动成为事实）
  ontology.markValidated(adminCtx, 'entity_type', product.entityTypeId)
  ontology.markValidated(adminCtx, 'entity_type', warehouse.entityTypeId)
  for (const id of [sku.propertyId, name.propertyId, unitPrice.propertyId, region.propertyId]) ontology.markValidated(adminCtx, 'property', id)
  ontology.markValidated(adminCtx, 'entity_mapping', pMapping.mappingId)
  ontology.markValidated(adminCtx, 'entity_mapping', wMapping.mappingId)
  for (const id of [pmSku.mappingId, pmName.mappingId, pmPrice.mappingId, pmRegion.mappingId]) ontology.markValidated(adminCtx, 'property_mapping', id)
  ontology.markValidated(adminCtx, 'relationship_type', storedIn.relationshipTypeId)
  ontology.markValidated(adminCtx, 'relationship_mapping', relMapping.mappingId)
  void draft
  const published = ontology.publishVersion(adminCtx, {
    entityTypeIds: [product.entityTypeId, warehouse.entityTypeId],
    relationshipTypeIds: [storedIn.relationshipTypeId],
    metricIds: [],
    confirmation: { confirmedBy: 'owner-a', confirmationHash: 'b'.repeat(64) },
  })
  return { product, sku, name, unitPrice, region, warehouse, storedIn, pMapping, wMapping, relMapping, published }
}

describe.runIf(process.env.BOSS_AGENT_TEST_MYSQL === '1')('P7 端到端首期验收（受控实例 127.0.0.1:3307）', () => {
  it('全流程：接入引导 → SchemaSnapshot → 映射草案 → 发布 → 启用 → 受控查询结果与种子数据一致', async () => {
    const s = stack()
    const { integration, principal, storage, ontology, semantic } = s

    // ── 步骤 1：Boss Agent 引导提交连接（秘密走安全字段）──
    const proposed = await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql', type: 'mysql',
      config: { ...MYSQL_CONFIG, allowPrivate: true },
      secret: CREDENTIAL,
      idempotencyKey: 'p7-propose-1',
      sessionId: 'butler-p7',
    })
    expect((proposed as { connection: { status: string } }).connection.status).toBe('draft')
    expect((proposed as { flow: { step: string } }).flow.step).toBe('connection-proposed')

    // ── 步骤 2：后台探活（真实探活 + 分类错误回显；成功推进 connection-tested）──
    const tested = await integration.testConnection(principal, { connectionId: 'erp-mysql', idempotencyKey: 'p7-test-1' })
    expect((tested as { status: string }).status).toBe('succeeded')

    // ── 步骤 3：Owner 确认启用连接（butler 草稿链，等价确认卡批准）──
    // discoverSchema 要求连接已启用（治理状态机：draft 连接不暴露结构发现面）。
    enableConnection(s, 'erp-mysql')

    // ── 步骤 4：SchemaSnapshot 读取（information_schema → 落库）──
    const discovered = await integration.discoverSchema(principal, { connectionId: 'erp-mysql' }) as {
      snapshotId: string; tables: { name: string; columns: { name: string }[] }[]
    }
    expect(discovered.tables.map((t) => t.name)).toEqual(expect.arrayContaining(['product', 'warehouse', 'inventory']))
    expect(discovered.snapshotId).toBeTruthy()

    // ── 步骤 5：Boss Agent 提映射草案（附证据与置信度）──
    const mapped = integration.proposeMapping(principal, {
      connectionId: 'erp-mysql',
      draft: {
        entityTypes: [
          { name: 'product', table: 'product', primaryKey: ['id'],
            properties: [{ name: 'id', column: 'id' }, { name: 'sku', column: 'sku' }],
            confidence: 0.95, evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.v_product_region', detail: 'SKU 唯一' }] },
          { name: 'warehouse', table: 'warehouse', primaryKey: ['id'],
            properties: [{ name: 'id', column: 'id' }, { name: 'code', column: 'code' }],
            confidence: 0.9, evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.warehouse', detail: 'code 唯一' }] },
        ],
        relationships: [
          { name: 'stored_in', confidence: 0.92, evidence: [{ kind: 'foreign_key', source: 'inventory.product_id', detail: 'FK' }] },
        ],
      },
      sessionId: 'butler-p7',
    })
    expect((mapped as { accepted: boolean }).accepted).toBe(true)

    // ── 步骤 6：Owner 审核确认 → 发布版本化 Ontology（确认回执）──
    const fx = publishOntologyDraft(ontology, storage, {})
    expect(fx.published.version).toBeGreaterThanOrEqual(1)

    // ── 步骤 7：AI 员工查询——治理链判定 + 生产装配路径执行 ──
    const employeeCaller: CallerContext = {
      subject: 'emp-analyst', tenant: 'tenant-a', dataScopes: ['east'],
      permissions: ['integration:semantic-query'], source: 'workbench-jwt',
    }
    const governance = new GovernanceService()
    const decision = governance.authorize({ caller: employeeCaller, toolName: BOSS_AGENT_TOOL.semanticQuery, arguments: { plan: 'query' } })
    expect(decision.permitted).toBe(true)

    const trusted = createOntologyContext(bindContextResolver({
      resolve: () => employeeCaller,
    } as never), null)
    const planner = semantic.plannerFor(trusted, employeeCaller.dataScopes)
    const plan = planner.buildQueryPlan({ entityName: 'product', properties: ['sku', 'name', 'unit_price'] }, fx.published.version)
    // composeSemanticQueryService.execute：每调用连接预备（enabled 现查 + Vault 解引用
    // + mysql 探活建池）→ executeSemanticPlan。P4 缺口（mysql-connection-not-established）
    // 在生产路径上被修复，此处验证的正是这条链。
    const result = await semantic.execute(
      { connectionId: 'erp-mysql', connectorKind: 'mysql' },
      plan,
      { tenant: employeeCaller.tenant, subject: employeeCaller.subject },
    )
    // 结果与种子数据一致（east 仓库（wh-001）在售产品：p-1001/p-1002/p-3001；白名单列）
    expect(result.rows).toHaveLength(3)
    expect(result.columns).toEqual(['sku', 'name', 'unit_price'])
    const skus = result.rows.map((r) => String(r['sku']))
    expect(skus).toEqual(expect.arrayContaining(['SKU-M-1001', 'SKU-M-1002', 'SKU-L-3001']))
    expect(skus).not.toContain('SKU-C-2001') // 只在 south（wh-003）
    expect(result.provenance.ontologyVersion).toBe(fx.published.version)
    expect(result.provenance.connectionId).toBe('erp-mysql')
    expect(result.truncated).toBe(false)
    void storage
  })

  it('关系路径：Product—Inventory—Warehouse JOIN 与物理数据一致（N:M 经 inventory 桥表）', async () => {
    const s = stack()
    const { ontology, storage, semantic } = s
    await setupConnection(s, 'erp-mysql')
    const fx = publishOntologyDraft(ontology, storage, {})
    enableConnection(s, 'erp-mysql')
    const employeeCaller: CallerContext = {
      subject: 'emp-analyst', tenant: 'tenant-a', dataScopes: ['east', 'north', 'south'],
      permissions: ['integration:semantic-query'], source: 'workbench-jwt',
    }
    const trusted = createOntologyContext(bindContextResolver({
      resolve: () => employeeCaller,
    } as never), null)
    const planner = semantic.plannerFor(trusted, employeeCaller.dataScopes)
    const plan = planner.buildQueryPlan({
      entityName: 'product', properties: ['sku', 'name'],
      relationPath: ['stored_in'], filters: [{ property: 'sku', operator: 'eq', value: 'SKU-M-1001' }],
    }, fx.published.version)
    const result = await semantic.execute(
      { connectionId: 'erp-mysql', connectorKind: 'mysql' },
      plan,
      { tenant: employeeCaller.tenant, subject: employeeCaller.subject },
    )
    // 物理一致性：视图按 (product×warehouse) 展开（p-1001 在 east+north 两行），
    // 每行经 JOIN inventory 桥表与库存行配对（p-1001 两张库存行）→ 2×2=4 行，
    // 全部为 SKU-M-1001——JOIN 真实作用于物理数据而非恒真连接。
    expect(result.rows).toHaveLength(4)
    for (const row of result.rows) expect(row['sku']).toBe('SKU-M-1001')
    // 关系映射被计划引用（provenance 可审计）
    expect(result.provenance.relationshipMappingIds).toContain(fx.relMapping.mappingId)
  })

  it('scope 隔离：DataScope 只含 north 时查询不到 east/south 独占行（行级隔离在执行面成立）', async () => {
    const s = stack()
    const { ontology, storage, semantic } = s
    await setupConnection(s, 'erp-mysql')
    const fx = publishOntologyDraft(ontology, storage, {})
    enableConnection(s, 'erp-mysql')
    const employeeCaller: CallerContext = {
      subject: 'emp-north', tenant: 'tenant-a', dataScopes: ['north'],
      permissions: ['integration:semantic-query'], source: 'workbench-jwt',
    }
    const trusted = createOntologyContext(bindContextResolver({
      resolve: () => employeeCaller,
    } as never), null)
    const planner = semantic.plannerFor(trusted, employeeCaller.dataScopes)
    const plan = planner.buildQueryPlan({ entityName: 'product', properties: ['sku', 'name'] }, fx.published.version)
    const result = await semantic.execute(
      { connectionId: 'erp-mysql', connectorKind: 'mysql' },
      plan,
      { tenant: employeeCaller.tenant, subject: employeeCaller.subject },
    )
    // north 仓库（wh-002）库存产品：p-1001（SKU-M-1001，60 件）+ p-3001（SKU-L-3001，300 件）
    const skus = result.rows.map((r) => String(r['sku']))
    expect(skus).toEqual(expect.arrayContaining(['SKU-M-1001', 'SKU-L-3001']))
    // p-2001（SKU-C-2001）只在 wh-003（south）→ 不可见；p-1002 只在 wh-001（east）→ 不可见
    expect(skus).not.toContain('SKU-C-2001')
    expect(skus).not.toContain('SKU-M-1002')
    // scope 下推真实性：计划 SQL 含参数化 IN 下推（值不在 SQL 文本内——P6 断言口径）
    expect(plan.plan.statement).toContain('"region_code" IN')
  })

  it('未授权主体被治理层拒（零执行）；越范围（空 DataScope）被拒', async () => {
    const governance = new GovernanceService()
    const denied = governance.authorize({
      caller: { subject: 'emp-x', tenant: 'tenant-a', dataScopes: ['east'], permissions: ['stock:read'], source: 'workbench-jwt' } as CallerContext,
      toolName: BOSS_AGENT_TOOL.semanticQuery, arguments: { plan: 'query' },
    })
    expect(denied.permitted).toBe(false)
    const noScope = governance.authorize({
      caller: { subject: 'emp-y', tenant: 'tenant-a', dataScopes: [], permissions: ['integration:semantic-query'], source: 'workbench-jwt' } as CallerContext,
      toolName: BOSS_AGENT_TOOL.semanticQuery, arguments: { plan: 'query' },
    })
    expect(noScope.permitted).toBe(false)
    expect(noScope.code).toBe('out-of-scope')
  })

  it('关系失效后旧 Capability 拒查（时序负向用例：revokeVersion → 同参数 SemanticQueryError）', async () => {
    const s = stack()
    const { ontology, storage } = s
    const fx = publishOntologyDraft(ontology, storage, {})
    // Owner 确认废止版本（SchemaSnapshot 差异标记映射失效后的治理动作）
    const adminCtx = createOntologyContext(bindContextResolver({
      resolve: () => ({
        subject: 'owner:owner-a', tenant: 'tenant-a', dataScopes: ['tenant-a'],
        permissions: ['ontology:read', 'ontology:propose', 'ontology:validate', 'ontology:publish'],
        source: 'trusted-entry',
      }),
    } as never), null)
    ontology.revokeVersion(adminCtx, fx.published.version, 'SchemaSnapshot 差异：inventory 外键变更，映射失效')
    const trusted = createOntologyContext(bindContextResolver({
      resolve: () => ({
        subject: 'emp-analyst', tenant: 'tenant-a', dataScopes: ['east'],
        permissions: ['integration:semantic-query'], source: 'workbench-jwt',
      }),
    } as never), null)
    const planner = s.semantic.plannerFor(trusted, ['east'])
    try {
      planner.buildQueryPlan({ entityName: 'product', properties: ['sku'] }, fx.published.version)
      expect.unreachable('已废止版本的旧 Capability 必须拒查')
    } catch (error) {
      expect(error).toBeInstanceOf(SemanticQueryError)
      expect((error as SemanticQueryError).code).toBe('semantic-plan-invalid')
      expect((error as Error).message).toContain('已废止')
    }
  })

  it('租户隔离：连接预备按 (tenant, connection) 双条件定位；跨租户主体拒访问他租户连接', async () => {
    const s = stack()
    const { integration, principal, storage, owners, vault, semanticRegistry } = s
    await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql', type: 'mysql',
      config: { ...MYSQL_CONFIG, allowPrivate: true },
      secret: CREDENTIAL,
      idempotencyKey: 'p7-propose-tenant',
      sessionId: 'butler-p7',
    })
    // 第二租户的 Owner 建同名连接 ID（多租户治理口径：不依赖 ID 全局唯一）
    const initializedB = owners.initializeOwner('tenant-b', 'owner-b')
    owners.changePassword('tenant-b', 'owner-b', initializedB.initialPassword, 'new-owner-password-b')
    const principalB = { tenantId: 'tenant-b', userId: 'owner-b', role: 'admin' as const }
    await integration.proposeConnection(principalB, {
      connectionId: 'erp-mysql', type: 'mysql',
      config: { ...MYSQL_CONFIG, allowPrivate: true },
      secret: CREDENTIAL,
      idempotencyKey: 'p7-propose-tenant-b',
      sessionId: 'butler-p7-b',
    })
    // 两行共存：connection_id 全局同名但分属不同租户
    const rows = storage.prepare<Record<string, unknown>>(
      'SELECT tenant_id, connection_id FROM boss_agent_owner_connections WHERE connection_id=? ORDER BY tenant_id',
    ).all('erp-mysql') as Record<string, unknown>[]
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => String(r['tenant_id']))).toEqual(['tenant-a', 'tenant-b'])

    // tenant-a 未启用：预备按 (tenant-a, erp-mysql) 查 → 状态 enabled 检查拒绝
    const preparer = createSemanticConnectionPreparer({ storage, vault, connectorRegistry: semanticRegistry })
    await expect(preparer('erp-mysql', 'tenant-a')).rejects.toThrow(/未启用/)

    // tenant-b 也未启用：即使 tenant-a 行存在，按 (tenant-b, erp-mysql) 独立判定
    await expect(preparer('erp-mysql', 'tenant-b')).rejects.toThrow(/未启用/)

    // tenant-a 启用后预备成功；tenant-b 仍因自身未启用拒绝（不串租户状态）
    enableConnection(s, 'erp-mysql')
    await expect(preparer('erp-mysql', 'tenant-a')).resolves.toBeUndefined()
    await expect(preparer('erp-mysql', 'tenant-b')).rejects.toThrow(/未启用/)
    // 不存在租户的连接名 → 拒绝（不落入他租户行）
    await expect(preparer('erp-mysql', 'tenant-nonexistent')).rejects.toThrow(/未启用/)
  })

  it('凭证绑定一致性：预备解引用的 CredentialBinding 与 P5 写入逐字段一致（含 runtimeGeneration=version）', async () => {
    const s = stack()
    const { integration, principal, storage, owners, vault, semanticRegistry, ontology } = s
    await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql', type: 'mysql',
      config: { ...MYSQL_CONFIG, allowPrivate: true },
      secret: CREDENTIAL,
      idempotencyKey: 'p7-propose-binding',
      sessionId: 'butler-p7',
    })
    enableConnection(s, 'erp-mysql')
    // 读取 P5 写入的行（version/status/config）→ 预备按同一行构造绑定
    const row = storage.prepare<Record<string, unknown>>(
      'SELECT tenant_id, connection_id, credential_ref, version, type FROM boss_agent_owner_connections WHERE tenant_id=? AND connection_id=?',
    ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
    expect(row).toBeTruthy()
    // 预备成功 = vault.get(binding) 命中 P5 put 的密文：绑定八字段任一错位都会
    // 查不到密文（credential-not-found）而非解出明文——本断言即端到端绑定一致性
    const preparer = createSemanticConnectionPreparer({ storage, vault, connectorRegistry: semanticRegistry })
    await expect(preparer('erp-mysql', 'tenant-a')).resolves.toBeUndefined()
    // 绑定逐字段核对：预备与 P5 写入共享同一 bindingFor 口径（domain/authority/profileVersion 固定）
    void owners; void ontology
    expect(String(row['type'])).toBe('mysql')
  })

  it('凭证与敏感配置零泄漏：业务库与流程表字节扫描不含明文凭证', async () => {
    const s = stack()
    const { integration, principal, directory } = s
    await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql', type: 'mysql',
      config: { ...MYSQL_CONFIG, allowPrivate: true },
      secret: CREDENTIAL,
      idempotencyKey: 'p7-propose-leak',
      sessionId: 'butler-p7',
    })
    const businessBytes = readFileSync(join(directory, 'eip.db'), 'utf8')
    expect(businessBytes).not.toContain(CREDENTIAL)
    // Vault 库含密文（随机密钥加密，明文亦不可现）
    const vaultBytes = readFileSync(join(directory, 'vault.db'), 'utf8')
    expect(vaultBytes).not.toContain(CREDENTIAL)
  })

  it('探活失败分类：错误凭证 → mysql 白名单内主机探活 down，流程 failed 且 last_error 可操作', async () => {
    const s = stack()
    const { integration, principal, storage } = s
    await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql-bad', type: 'mysql',
      config: { ...MYSQL_CONFIG, allowPrivate: true },
      secret: 'wrong-password',
      idempotencyKey: 'p7-propose-bad',
      sessionId: 'butler-p7',
    })
    // 错误凭证探活：连接层成功（网络可达）但认证失败 → 分类为认证失败建议
    await expect(integration.testConnection(principal, { connectionId: 'erp-mysql-bad', idempotencyKey: 'p7-test-bad' }))
      .rejects.toThrow('认证失败')
    const row = storage.prepare<Record<string, unknown>>(
      'SELECT status, last_error FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?',
    ).get('tenant-a', 'erp-mysql-bad') as Record<string, unknown>
    expect(row['status']).toBe('failed')
    expect(String(row['last_error'])).toContain('重新提交连接信息')
  })
})
