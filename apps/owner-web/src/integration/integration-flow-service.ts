/**
 * EIP P5：Boss Agent 接入引导（契约 docs/integration/eip-development-plan.md P5、
 * eip-architecture-design.md §6）。
 *
 * 职责边界（安全关键）：
 * - 六个管理工具【只产草案/提案/后台验证结果】，不改治理状态：
 *   治理状态推进（connection.enable / ontology publish / capability 授权）全部
 *   走既有 confirmation 卡（nonce + parameterHash）与 butler draft 审批链；
 * - 凭证明文只经 secret 通道进 Vault 一次（`secret` 输入字段）；`assertNoSecrets`
 *   保证 config/草案载荷不含 secret 形态字段（butler-secret-channel-denied）；
 * - 流程状态持久化在 boss_agent_integration_flows（0026，后台存储非对话记忆）：
 *   中断恢复（activeFlow）+ 幂等（同一连接同一时刻至多一个活跃流程）；
 * - AI 生成内容（ontology_draft_json）与后台验证结果（verification_json）分列，
 *   展示层不得混排（提案必须携带证据与置信度，标注 AI 来源）。
 */
import {
  createMysqlAdapter,
} from '@boss-agent/connector-mysql'
import {
  createPostgresAdapter,
  type PostgresAdapterOptions,
} from '@boss-agent/connector-postgres'
import type { CallerContext, HumanOwnerActor, OwnerConnection, OwnerPrincipal } from '@boss-agent/contracts'
import type { ConnectorAdapter, ControlledQueryPlan, ConnectorCaller, SchemaCoverage, SchemaSnapshot } from '@boss-agent/connector-core'
import type { CredentialVault } from '@boss-agent/credential-vault'
import { fillPrimaryKeys, normalizeOntologyDraft } from './draft-normalize.js'
import {
  assessOntologyIntegrity,
  inspectEntityForPublish,
  snakeCase,
  type EntityPublishReadiness,
  type IntegrityTableFacts,
} from './ontology-integrity.js'
import {
  bindContextResolver,
  createOntologyContext,
  type EntityMappingInput,
  type EvidenceEntry,
  type EntityTypeInput,
  type MetricInput,
  type OntologyService,
  type PropertyInput,
  type PropertyMappingInput,
  type RelationshipMappingInput,
  type RelationshipTypeInput,
  type TrustedOntologyContext,
} from '@boss-agent/ontology'
import type { OwnerConnectionService } from '../connections/connection-service.js'
import {
  DEFAULT_SPARSE_REFERENCE_POLICY,
  DRAFT_THRESHOLDS,
  buildRateStatements,
  classifyRelationship,
  computeRateMetrics,
  resolveRateThresholds,
  type RateMetrics,
  type RateThresholds,
} from './rate-metrics.js'
import { bindingFor } from '../connections/connection-service.js'
import { randomUUID } from 'node:crypto'
import type { OwnerService } from '../domain/owner-service.js'
import type { BossAgentStorage } from '@boss-agent/storage'

export type IntegrationFlowStatus = 'proposed' | 'testing' | 'mapped' | 'published' | 'failed'
export type IntegrationFlowStep =
  | 'connection-proposed'
  | 'connection-tested'
  | 'schema-discovered'
  | 'mapping-proposed'
  | 'ontology-published'
  | 'capabilities-published'

/**
 * 步骤序（ADR-0010 D6 / W1-P0）：只用于判定「是否回退」，不改变六步本身。
 * `capabilities-published` 之后普通流程不得回退——它随本体发布一次到达终态；
 * 已发布本体只能经修订流程（ontology.revise）变更，修订流程尚未实现。
 */
const FLOW_STEP_ORDER: Readonly<Record<IntegrationFlowStep, number>> = Object.freeze({
  'connection-proposed': 0,
  'connection-tested': 1,
  'schema-discovered': 2,
  'mapping-proposed': 3,
  'ontology-published': 4,
  'capabilities-published': 5,
})

/** 已发布边界：到达即冻结普通流程的状态推进。 */
const PUBLISHED_FLOW_STEPS: ReadonlySet<IntegrationFlowStep> = new Set<IntegrationFlowStep>([
  'ontology-published',
  'capabilities-published',
])

export interface IntegrationFlowRow {
  readonly flowId: string
  readonly tenantId: string
  readonly connectionId: string
  readonly status: IntegrationFlowStatus
  readonly step: IntegrationFlowStep
  readonly ontologyDraft: Record<string, unknown> | null
  readonly verification: Record<string, unknown> | null
  readonly connectionDraftId: string | null
  readonly ontologyDraftId: string | null
  readonly lastError: string | null
  readonly createdBy: string
  readonly createdAt: string
  readonly updatedAt: string
  /** mapping-proposed 草案是否可进入发布确认；旧流程没有该字段时按可发布处理。 */
  readonly publishReady?: boolean
  /** 阻止发布的结构或实体同名原因；publishReady=true 时为空数组。 */
  readonly publishIssues?: readonly string[]
  /** 关系/指标可能在通过数据校验后撞名的提前提醒，不单独禁用发布按钮。 */
  readonly publishWarnings?: readonly string[]
}

export interface IntegrationFlowServiceDeps {
  storage: BossAgentStorage
  owners: OwnerService
  connections: OwnerConnectionService
  ontology: OntologyService
  /**
   * Ontology 可信上下文通道：本服务在 Owner 已通过 assertAdmin 之后调用——
   * Owner 即其租户的可信入口（bootstrap/Owner UI 同源）。内部经独立
   * CallerContextRegistry ALS 绑定构造，不经任何外部可伪造通道。
   */
  registry: { withCaller<T>(caller: CallerContext, fn: () => Promise<T>): Promise<T> }
  /** mysql adapter 探活/发现配置（与 ReadOnlyConnectionExecutor 同源装配）。 */
  mysql: { allowedHosts: readonly string[]; allowPrivateHosts?: boolean; serverPublicKey?: string }
  /** E1：postgres adapter 探活/发现配置（同 mysql 口径；不配即拒 postgres——fail-closed）。 */
  postgres: { allowedHosts: readonly string[]; allowPrivateHosts?: boolean }
  /** 数据面 Vault（凭证解引用；探活/发现用）。 */
  dataVault: CredentialVault
  /**
   * 仅测试可见的 adapter 注入点：默认按上面两条白名单配置构造真实 adapter。
   * 生产装配不得传入——它绕开白名单纪律，只为在单测里对「发布路径做了几次
   * 连接校验/对每条语句发了什么探针」做确定性断言（R16）。
   */
  sqlAdapterFactory?: (connection: OwnerConnection) => ConnectorAdapter & { closePool(): Promise<void> }
  now?: () => Date
}

/** 连接类型 → 探针 SQL 方言（只映射方言，不引入任何表名特例）。 */
const dialectOfConnection = (type: OwnerConnection['type']): 'postgres' | 'mysql' | 'sqlite' =>
  type === 'mysql' ? 'mysql' : type === 'sqlite' ? 'sqlite' : 'postgres'

export class IntegrationFlowService {
  private readonly now: () => Date
  private readonly ontologyToken: ReturnType<typeof bindContextResolver>

  constructor(private readonly deps: IntegrationFlowServiceDeps) {
    this.now = deps.now ?? (() => new Date())
    this.ontologyToken = bindContextResolver(deps.registry as never)
    this.owners = deps.owners
  }

  private readonly owners: OwnerService

  /** Ontology 读写在 ALS 内执行：主体来自已验证的 Owner principal（ontology:publish/propose 现判）。 */
  private withOntology<T>(principal: OwnerPrincipal, fn: (ctx: TrustedOntologyContext) => T): T | Promise<T> {
    const caller: CallerContext = {
      subject: `owner:${principal.userId}`,
      tenant: principal.tenantId,
      dataScopes: [principal.tenantId],
      permissions: ['ontology:read', 'ontology:propose', 'ontology:validate', 'ontology:publish'],
      source: 'trusted-entry',
    }
    return this.deps.registry.withCaller(caller, async () => fn(createOntologyContext(this.ontologyToken, null)))
  }

  // ---------------------------------------------------------------------------
  // 1. integration/propose-connection：连接草稿（秘密走 secret 字段，不进对话上下文）
  // ---------------------------------------------------------------------------

  async proposeConnection(principal: OwnerPrincipal, input: {
    connectionId: string
    type: string
    config: Record<string, unknown>
    secret?: string
    idempotencyKey: string
    sessionId: string
  }): Promise<unknown> {
    this.owners.assertAdmin(principal)
    assertNoSecrets(input.config)
    const type = requireIntegrationType(input.type)
    const flow = this.createFlow(principal, input.connectionId, 'connection-proposed', input.sessionId)
    let connection: OwnerConnection
    try {
      connection = await this.deps.connections.createConnection(principal, {
        connectionId: input.connectionId,
        type,
        config: input.config,
        secret: input.secret,
        idempotencyKey: input.idempotencyKey,
      })
    } catch (error) {
      // 接入面的报错必须是人话（P5 验收口径）：分类器能翻译的就翻译，
      // 翻译不了的原样透传（gateway 会把 message 带给 Boss Agent）。
      const mapped = classifyConnectionError(error instanceof Error ? error.message : String(error))
      throw new Error(mapped ?? (error instanceof Error ? error.message : String(error)))
    }
    // 老路径（butler 原生 propose）建完连接会同步建启用审批草案；接入流程此前漏了
    // 这一步——proposeConnection 返回 approvalRequired:true 却没有可批准的卡，
    // Owner 在工作台无从批准，流程卡死在 draft（2026-11-17 线上实例复现）。
    // 对齐老路径：连接草案落库后立即建（或复用）connection.enable 审批草案。
    const approvalDraft = this.ensureEnableDraft(principal, connection)
    return { flow, connection, approvalDraft, approvalRequired: true }
  }

  /** 幂等建启用审批草案：同连接已有未决草案就复用，避免重提产生重复卡。 */
  private ensureEnableDraft(principal: OwnerPrincipal, connection: OwnerConnection): unknown {
    const existing = this.deps.storage
      .prepare<Record<string, unknown>>(
        "SELECT * FROM boss_agent_owner_butler_drafts WHERE tenant_id=? AND kind='connection.enable' AND resource_id=? AND status='draft' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(principal.tenantId, connection.connectionId)
    if (existing) {
      return {
        draftId: String(existing['draft_id']),
        kind: existing['kind'],
        resourceId: existing['resource_id'],
        resourceVersion: existing['resource_version'],
        status: existing['status'],
      }
    }
    return this.owners.createButlerDraft(principal, {
      kind: 'connection.enable',
      resourceId: connection.connectionId,
      resourceVersion: connection.version,
      payload: { connectionId: connection.connectionId },
      // key 带 version：同一连接重提（覆写后 version 不变，但被拒后重提案走新卡）
      // 时既有未决草案会被上面复用；无未决草案（已决/首次）用新 key 建新卡。
      idempotencyKey: `integration-propose:${principal.tenantId}:${connection.connectionId}:v${connection.version}:${this.now().getTime()}`,
    })
  }

  // ---------------------------------------------------------------------------
  // 2. integration/test-connection：后台探活（分类错误回显；幂等键防重复提交）
  // ---------------------------------------------------------------------------

  async testConnection(principal: OwnerPrincipal, input: {
    connectionId: string
    idempotencyKey: string
  }): Promise<unknown> {
    this.owners.assertAdmin(principal)
    this.advanceFlow(principal, input.connectionId, 'connection-proposed', 'testing', 'connection-tested')
    // fail-closed 预检：SQL 白名单未配置即拒（错误分类前置，不进 journal）
    const connection = this.deps.owners.getConnection(principal, input.connectionId)
    if (connection?.type === 'mysql' && this.deps.mysql.allowedHosts.length === 0) {
      const message = classifiedMessage('mysql-allowlist-empty')
      this.failFlow(principal, input.connectionId, message)
      throw new Error(message)
    }
    if (connection?.type === 'postgres' && this.deps.postgres.allowedHosts.length === 0) {
      const message = classifiedMessage('postgres-allowlist-empty')
      this.failFlow(principal, input.connectionId, message)
      throw new Error(message)
    }
    try {
      // 真实探针先行（journal 会把副作用异常归并为 unknown，无法分类）：
      // mysql 走 adapter 探活拿分类错误；探活 up 后再落 journal（幂等 + 审计）。
      await this.probe(principal, connection)
      const result = await this.deps.connections.testConnection(principal, {
        connectionId: input.connectionId,
        idempotencyKey: input.idempotencyKey,
      })
      // journal 吞异常转 unknown：非 succeeded 一律视为探活失败（流程 failed）
      if (result.status !== 'succeeded') {
        const message = classifiedMessage(result.reason ?? 'unknown')
        this.failFlow(principal, input.connectionId, message)
        throw new Error(message)
      }
      this.setVerification(principal, input.connectionId, { testConnection: result })
      return result
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('连接')) throw error
      const message = error instanceof Error ? error.message : String(error)
      this.failFlow(principal, input.connectionId, classifiedMessage(message))
      throw new Error(classifiedMessage(message))
    }
  }

  // ---------------------------------------------------------------------------
  // 3. integration/discover-schema：SchemaSnapshot 读取 + 落库（后台验证面）
  // ---------------------------------------------------------------------------

  /** SQL 直探（真实错误分类；探针失败抛 classifiedMessage 文案，流程层据此 fail）。 */
  private async probe(principal: OwnerPrincipal, connection: OwnerConnection | null): Promise<void> {
    if (!connection || (connection.type !== 'mysql' && connection.type !== 'postgres')) return
    const secret = await this.secretFor(connection)
    const adapter = this.sqlAdapterFor(connection)
    try {
      const health = await adapter.testConnection(connection.config, secret ?? null)
      if (health.status !== 'up') {
        // reasonCode 是细粒度码（私网拒绝/白名单拒绝），classifiedMessage 有对应
        // 修复文案；只有 kind 时退化为分类文案。
        throw new Error(health.reasonCode ?? health.reason ?? 'unknown')
      }
    } finally {
      await adapter.closePool()
    }
    void principal
  }

  /** mysql/postgres adapter 统一构造（E1：同白名单纪律，仅 kind 与白名单源不同）。 */
  private sqlAdapterFor(connection: OwnerConnection): ReturnType<typeof createMysqlAdapter> | ReturnType<typeof createPostgresAdapter> {
    if (this.deps.sqlAdapterFactory) return this.deps.sqlAdapterFactory(connection) as ReturnType<typeof createMysqlAdapter>
    if (connection.type === 'mysql') {
      return createMysqlAdapter({
        allowedHosts: [...this.deps.mysql.allowedHosts],
        ...(this.deps.mysql.serverPublicKey ? { serverPublicKey: this.deps.mysql.serverPublicKey } : {}),
        // 私网放行是部署级开关（BOSS_AGENT_OWNER_*_ALLOW_PRIVATE）——接入侧不要求
        // 用户在 config 里再写 allowPrivate:true（Boss Agent 无从得知该约定，
        // 会把 127.0.0.1 这类本机库全部错杀成 private-host-denied）。
        allowPrivateHosts: this.deps.mysql.allowPrivateHosts === true,
      })
    }
    if (connection.type === 'postgres') {
      return createPostgresAdapter({
        allowedHosts: [...this.deps.postgres.allowedHosts],
        allowPrivateHosts: this.deps.postgres.allowPrivateHosts === true,
      } satisfies PostgresAdapterOptions)
    }
    throw new Error('schema-discovery-mysql-only')
  }

  /**
   * 该连接最近一次结构快照的数据覆盖（R14）：从已落库的 snapshotJson 读 coverage。
   * 没有快照时返回 null——发布结果据此标注「数据覆盖未知」，绝不假设完整。
   */
  private async latestSchemaCoverage(principal: OwnerPrincipal, connectionId: string): Promise<SchemaCoverage | null> {
    return (await this.latestSnapshotFacts(principal, connectionId)).coverage
  }

  /**
   * 最近一次结构快照的覆盖与主键事实：发布物化按快照主键列解析实体主键，
   * 不靠「列名叫 id」的单一启发式（AI 草案把物理主键映射成业务名属性时，
   * 只有快照能证明哪一列才是主键）。
   */
  private async latestSnapshotFacts(
    principal: OwnerPrincipal,
    connectionId: string,
  ): Promise<{ coverage: SchemaCoverage | null; tables: IntegrityTableFacts[] }> {
    const row = await this.withOntology(principal, (ctx) => this.deps.ontology.latestSchemaSnapshot(ctx, connectionId))
    if (!row) return { coverage: null, tables: [] }
    try {
      const parsed = JSON.parse(String(row['snapshot_json'])) as {
        coverage?: SchemaCoverage
        tables?: Array<{ name?: unknown; primaryKey?: unknown; columns?: unknown }>
      }
      const tables = (parsed.tables ?? []).map(table => ({
        name: String(table.name ?? ''),
        primaryKey: Array.isArray(table.primaryKey) ? table.primaryKey.map(column => String(column)) : [],
        columns: Array.isArray(table.columns)
          ? (table.columns as Array<{ name?: unknown }>).map(column => String(column?.name ?? ''))
          : [],
      }))
      return { coverage: parsed.coverage ?? null, tables }
    } catch {
      return { coverage: null, tables: [] }
    }
  }

  /**
   * 同步版快照主键查询（面板读路径用）：返回「物理表 → 主键列」。
   * 与 latestSnapshotFacts 读同一张表；这里走 storage 直读是为了留在同步的
   * activeFlow/proposeMapping 里（bindContextResolver 是异步的）。
   */
  private snapshotTableFacts(
    principal: OwnerPrincipal,
    connectionId: string,
  ): Array<{ name: string; primaryKey: string[] }> {
    try {
      const row = this.deps.storage
        .prepare<{ snapshot_json: string }>(
          'SELECT snapshot_json FROM boss_agent_ontology_schema_snapshots WHERE tenant=? AND connection_id=? ORDER BY captured_at DESC LIMIT 1',
        )
        .get(principal.tenantId, connectionId)
      if (!row) return []
      const parsed = JSON.parse(row.snapshot_json) as {
        tables?: Array<{ name?: unknown; primaryKey?: unknown }>
      }
      return (parsed.tables ?? []).map(table => ({
        name: String(table.name ?? ''),
        primaryKey: Array.isArray(table.primaryKey) ? table.primaryKey.map(String) : [],
      }))
    } catch {
      // 旧库可能还没有快照表；没有快照时由草案主键和 id 启发式继续判定。
      return []
    }
  }

  private snapshotPrimaryKeyColumns(
    principal: OwnerPrincipal,
    connectionId: string,
  ): (table: string) => readonly string[] | undefined {
    const tables = this.snapshotTableFacts(principal, connectionId)
    return (table: string) => tables.find(item =>
      item.name === table || item.name.toLowerCase() === table.toLowerCase())?.primaryKey
  }

  async discoverSchema(principal: OwnerPrincipal, input: { connectionId: string }): Promise<unknown> {
    this.owners.assertAdmin(principal)
    const connection = this.requireEnabledConnection(principal, input.connectionId)
    if (connection.type !== 'mysql' && connection.type !== 'postgres') throw new Error('schema-discovery-sql-only')
    const secret = await this.secretFor(connection)
    const adapter = this.sqlAdapterFor(connection)
    let snapshot: SchemaSnapshot
    try {
      snapshot = await adapter.discoverSchema!(connection.config, secret ?? null)
    } finally {
      await adapter.closePool()
    }
    const snapshotId = (await this.withOntology(principal, (ctx) => this.deps.ontology.saveSchemaSnapshot(
      ctx,
      {
        connectionId: connection.connectionId,
        connectorKind: connection.type,
        sourceId: snapshot.sourceId,
        snapshotJson: JSON.stringify(snapshot),
        tableCount: snapshot.tables.length,
        capturedAt: this.now().toISOString(),
      },
    ))).snapshotId
    const coverage = snapshot.coverage ?? null
    this.advanceFlow(principal, input.connectionId, 'connection-tested', 'testing', 'schema-discovered')
    this.setVerification(principal, input.connectionId, {
      schemaSnapshot: { snapshotId, sourceId: snapshot.sourceId, tableCount: snapshot.tables.length, tables: snapshot.tables.map((t: { name: string }) => t.name), coverage },
    })
    // 摘要回显：表/字段/外键候选（给 Boss Agent 提映射草案用），不含数据行。
    // R14：覆盖不完整时同时回显警告——「只看到 N 张表」不得被读成「库里只有 N 张表」。
    return {
      snapshotId,
      sourceId: snapshot.sourceId,
      tables: snapshot.tables,
      coverage,
      ...(coverage && !coverage.complete ? { coverageWarning: `数据覆盖不完整：${coverage.detail}` } : {}),
      aiNote: '以上为后台验证结果。实体/属性/关系候选请由 Boss Agent 基于快照另行提出（integration/propose-mapping），附证据与置信度。',
    }
  }

  // ---------------------------------------------------------------------------
  // 4. integration/propose-mapping：Ontology 候选草案（AI 产出，不改治理状态）
  // ---------------------------------------------------------------------------

  proposeMapping(principal: OwnerPrincipal, input: {
    connectionId: string
    /** 完整候选草案：entityTypes / properties / relationships / mappings（parse*Input 校验在发布前）。 */
    draft: Record<string, unknown>
    sessionId: string
  }): unknown {
    this.owners.assertAdmin(principal)
    this.assertDraftHygiene(input.draft)
    // 落库即面板形态：后续面板审阅、save-draft 回写、发布物化都只认一种形态。
    const draft = normalizeOntologyDraft(input.draft, {
      primaryKeyColumns: this.snapshotPrimaryKeyColumns(principal, input.connectionId),
    })
    const tableFacts = this.snapshotTableFacts(principal, input.connectionId)
    this.deps.storage.transaction(() => {
      // 先让已发布流程的 revision 硬边界生效；整个推进+检查+落库同事务，
      // 不合格草案不会把流程留在 mapping-proposed。
      this.advanceFlow(principal, input.connectionId, 'schema-discovered', 'mapped', 'mapping-proposed')
      this.assertDraftPublishable(draft, tableFacts)
      this.setOntologyDraft(principal, input.connectionId, draft)
    })
    // 面向 Boss Agent 的收尾口径：草案的下一步是「主用户在面板里审阅」，
    // 不是「主用户把执行参数贴回聊天」。低置信项单独列出，供对话里只报结论。
    const lowConfidence = (input.draft['entityTypes'] as Record<string, unknown>[])
      .map((entity) => ({
        entityTypeId: String(entity['entityTypeId'] ?? entity['name'] ?? ''),
        confidence: typeof entity['confidence'] === 'number' ? entity['confidence'] : null,
      }))
      .filter((entity) => entity.confidence !== null && entity.confidence < 0.7)
    return {
      accepted: true,
      aiGenerated: true,
      lowConfidence,
      reviewHint:
        '草案已保存并通过可发布性检查，但本体尚未生效。发布卡已直接显示在输入框上方，聊天中不要重复“请点击发布”的操作说明。'
        + '如有真正需要业务判断的低置信项，只列≤3 条并说明建议；没有必须先决定的问题就只用一句事实结论结束本轮。'
        + '不要用 ask_user_question 询问是否已批准或是否确认发布，也不要再发一条审批确认消息；聊天回复不能代替审批卡。'
        + 'Owner 需要排除实体、确认保留关系或修正关系目标时，请主用户直接回复确认保留、排除或如何修正；'
        + '随后调整并重新提交完整草案（覆盖式，安全）。'
        + '不要引导到「管理连接」等页面，不要调用 publish_ontology，不要索要 confirmationHash、entityTypeId 或置信度小数。',
      note: '候选草案已记录（AI 生成，未生效）。后台校验与发布由 Owner 经确认卡完成（integration/publish-ontology）。',
    }
  }

  /**
   * 草案内容卫生检查（AI 通道与 Owner 面板共用同一套判据——面板的修改不能
   * 比 AI 的草案更松，否则「在界面上改一下」就成了绕过校验的后门）。
   */
  private assertDraftHygiene(draft: Record<string, unknown>): void {
    assertNoSecrets(draft)
    if (!Array.isArray(draft['entityTypes']) || (draft['entityTypes'] as unknown[]).length === 0) {
      throw new Error('mapping-draft-entity-types-required')
    }
    // AI 内容最小卫生检查：每条候选必须附证据与置信度（0..1）。
    // evidence 接受两种等价形态：非空字符串数组，或非空结构化对象（如
    // {table, snapshotId, columns, note}——AI 对 schema 快照的结构化引用更严谨）。
    // confidence：实体级数字，缺省时回落到属性级置信度的平均值（实体结论由
    // 其属性支撑），全无数字置信度才拒绝。
    for (const entity of draft['entityTypes'] as Record<string, unknown>[]) {
      const evidence = entity['evidence']
      const evidenceOk = (Array.isArray(evidence) && evidence.length > 0)
        || (evidence !== null && typeof evidence === 'object' && Object.keys(evidence).length > 0)
      if (!evidenceOk) throw new Error('mapping-draft-evidence-required')
      const confidence = entity['confidence']
      if (typeof confidence !== 'number' || confidence < 0 || confidence > 1) {
        const properties = Array.isArray(entity['properties']) ? entity['properties'] as Record<string, unknown>[] : []
        const scores = properties
          .map((property) => property['confidence'])
          .filter((value): value is number => typeof value === 'number' && value >= 0 && value <= 1)
        if (scores.length === 0) throw new Error('mapping-draft-confidence-invalid')
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 4b. integration/save-draft：Owner 在草案审阅面板里改过（排除实体/改业务名/
  //     换关系目标）后回写。只覆盖草案 JSON，不推进也不回退流程状态——发布
  //     仍然是同一张确认卡（integration/publish-ontology），从而不需要为
  //     「草案编辑」新增任何状态。
  // ---------------------------------------------------------------------------

  saveDraftFromPanel(principal: OwnerPrincipal, input: {
    connectionId: string
    draft: Record<string, unknown>
  }): { saved: true; entityTypes: number; relationshipTypes: number; skipped: number } {
    this.owners.assertAdmin(principal)
    this.assertDraftHygiene(input.draft)
    // 与发布同口径：只有已启用的 SQL 连接才有草案可改；已发布流程由
    // setOntologyDraft 的第二道防线拒绝（revision-required），不静默吞写。
    const connection = this.requireEnabledConnection(principal, input.connectionId)
    if (connection.type !== 'mysql' && connection.type !== 'postgres') throw new Error('schema-discovery-sql-only')
    this.requireFlow(principal, input.connectionId, 'mapping-proposed')
    // 面板读到的是归一后的草案；保存时再走一次同一规则，避免旧页面把未识别
    // 的 AI 形态原样写回。已是面板形态则幂等返回。
    const draft = normalizeOntologyDraft(input.draft, {
      primaryKeyColumns: this.snapshotPrimaryKeyColumns(principal, input.connectionId),
    })
    this.setOntologyDraft(principal, input.connectionId, draft)
    const count = (key: string): number =>
      Array.isArray(draft[key]) ? (draft[key] as unknown[]).length : 0
    return {
      saved: true,
      entityTypes: count('entityTypes'),
      relationshipTypes: count('relationshipTypes'),
      skipped: count('skipped'),
    }
  }

  // ---------------------------------------------------------------------------
  /** Owner 面板的「重新识别表和字段」：保留当前正文与 Owner 已确认的决定，
   *  按结构快照重建物理表/属性/主键/关系的面板形态。只改草案 JSON，不推进
   *  流程、不发布、不触达数据面。 */
  reintegrateDraft(principal: OwnerPrincipal, connectionId: string): {
    reidentified: true
    changed: boolean
    entityTypes: number
    relationshipTypes: number
  } {
    this.owners.assertAdmin(principal)
    const connection = this.requireEnabledConnection(principal, connectionId)
    if (connection.type !== 'mysql' && connection.type !== 'postgres') throw new Error('schema-discovery-sql-only')
    this.requireFlow(principal, connectionId, 'mapping-proposed')
    // 必须读原始草案：requireFlow 返回的 ontologyDraft 已为面板做过读取侧归一，
    // 拿它再归一只会幂等，修不了真正落库的旧形态。
    const row = this.deps.storage
      .prepare<{ ontology_draft_json: string }>(
        'SELECT ontology_draft_json FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND status NOT IN (?,?) LIMIT 1',
      )
      .get(principal.tenantId, connectionId, 'published', 'failed')
    if (!row?.['ontology_draft_json']) throw new Error('ontology-draft-missing')
    const rawJson = String(row['ontology_draft_json'])
    const rawDraft = JSON.parse(rawJson) as Record<string, unknown>
    this.assertDraftHygiene(rawDraft)
    const draft = normalizeOntologyDraft(rawDraft, {
      primaryKeyColumns: this.snapshotPrimaryKeyColumns(principal, connectionId),
      repairSkipped: true,
    })
    const changed = JSON.stringify(draft) !== rawJson
    if (changed) this.setOntologyDraft(principal, connectionId, draft)
    return {
      reidentified: true,
      changed,
      entityTypes: Array.isArray(draft['entityTypes']) ? (draft['entityTypes'] as unknown[]).length : 0,
      relationshipTypes: Array.isArray(draft['relationshipTypes']) ? (draft['relationshipTypes'] as unknown[]).length : 0,
    }
  }

  /** 确认卡请求前的同步预检：空草案和必然失败的实体重名都不进入 Owner 确认环节。 */
  assertOntologyPublishReady(principal: OwnerPrincipal, connectionId: string): void {
    this.owners.assertAdmin(principal)
    const flow = this.requireFlow(principal, connectionId, 'mapping-proposed')
    if (!flow.ontologyDraft) throw new Error('ontology-draft-missing')
    const readiness = this.draftReadiness(principal, flow)
    if (!readiness.hasPublishableEntity) throw mappingDraftNotPublishableError(readiness)
    if (readiness.issues.length > 0) {
      throw new Error(
        `ontology-conflict：${readiness.issues.slice(0, 5).join('；')}`
        + '请让 Boss Agent 改用本租户内唯一的名称后重新提交，或从草案中排除冲突对象；已有本体不会被覆盖或复用。',
      )
    }
  }

  private assertDraftPublishable(
    draft: Record<string, unknown>,
    tables: ReadonlyArray<{ name: string; primaryKey: readonly string[] }>,
  ): void {
    assertDraftHasPublishableEntity(draft, tables)
  }

  // 4b. 发布预演：和发布同一套只读探针与判定，但什么也不写、不消费确认卡。
  //     面板据此逐条标出「可发布 / 待你确认 / 被拒 / 未验证」，把发布结果
  //     提前到 Owner 面前——此前页面按草案计数预告 21 条关系，发布实际 0 条。
  // ---------------------------------------------------------------------------

  async previewOntologyFromDraft(principal: OwnerPrincipal, input: {
    connectionId: string
  }): Promise<{
    connectionId: string
    dataPlane: 'up' | 'down'
    thresholds: RateThresholds
    notes: string[]
    entities: DraftDecision[]
    relationships: DraftDecision[]
    skipped: { item: string; reason: string }[]
    publishable: { entityTypes: number; relationshipTypes: number; metrics: number }
    suggestion: { minSampleRows: number; wouldAccept: number; note: string } | null
    probe: ProbeStats
  }> {
    this.owners.assertAdmin(principal)
    const connection = this.requireEnabledConnection(principal, input.connectionId)
    if (connection.type !== 'mysql' && connection.type !== 'postgres') throw new Error('schema-discovery-sql-only')
    const flow = this.requireFlow(principal, input.connectionId, 'mapping-proposed')
    if (!flow.ontologyDraft) throw new Error('ontology-draft-missing')

    const secret = await this.secretFor(connection)
    const adapter = this.sqlAdapterFor(connection)
    const health = await adapter.testConnection(connection.config, secret ?? null)
    const dataPlaneDown = health.status === 'up'
      ? null
      : (health.reasonCode ?? health.reason ?? 'unknown')
    // 与发布完全同口径：未执行 / 失败 / 权限拒绝三类分开记，权限拒绝直接抛出。
    const probe: RateProbe = async (statement) => {
      if (dataPlaneDown) return { status: 'skipped', reason: `data-plane-down:${dataPlaneDown}` }
      try {
        const result = await adapter.executeQuery(
          { statement, params: [], maxRows: 1, timeoutMs: PROBE_TIMEOUT_MS },
          { tenant: principal.tenantId, subject: `owner:${principal.userId}` },
        )
        return { status: 'ok', row: result.rows[0] ?? null }
      } catch (error) {
        const kind = typeof (error as { kind?: unknown })?.kind === 'string' ? (error as { kind: string }).kind : 'unknown'
        const code = typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code
          : error instanceof Error ? error.name : 'unknown'
        if (isPermissionDeniedConnectorError(code)) {
          throw new Error(
            `数据面权限不足（${code}）：无法读取草案涉及的表，预演未执行。` +
            '请让 DBA 为该只读账号授予所涉表的 SELECT 权限后重试。',
          )
        }
        return { status: 'failed', kind, code }
      }
    }
    const snapshotFacts = await this.latestSnapshotFacts(principal, input.connectionId)
    let materialized: MaterializedDraft
    try {
      materialized = await materializeDraft(flow.ontologyDraft, connection, probe, snapshotFacts.coverage, snapshotFacts.tables)
    } finally {
      await adapter.closePool().catch(() => undefined)
    }

    // 样本量不足时的可操作建议：把连接级门槛降到「卡住的关系里目标表最小的行数」，
    // 并复算一次能放出多少条（只用于解释，不写任何东西）。
    const sampleBlocked = materialized.relationshipDecisions.filter(decision =>
      decision.status === 'needs_review' && /样本量不足/u.test(decision.reason))
    let suggestion: { minSampleRows: number; wouldAccept: number; note: string } | null = null
    if (sampleBlocked.length > 0) {
      const rows = sampleBlocked
        .map(decision => (decision.detail?.['metrics'] as RateMetrics | undefined)?.targetRows ?? 0)
        .filter(rowsCount => rowsCount > 0)
      if (rows.length > 0) {
        const suggested = Math.max(1, Math.min(...rows))
        const lowered = { ...materialized.thresholds, minSampleRows: suggested }
        const wouldAccept = sampleBlocked.filter(decision => {
          const metrics = decision.detail?.['metrics'] as RateMetrics | undefined
          return metrics !== undefined && classifyRelationship(metrics, lowered, DEFAULT_SPARSE_REFERENCE_POLICY).status === 'accepted'
        }).length
        suggestion = {
          minSampleRows: suggested,
          wouldAccept,
          note: `目标表样本量太小（最小的只有 ${suggested} 行），当前门槛是 ${materialized.thresholds.minSampleRows} 行。`
            + `把这个连接的数据量门槛调到 ${suggested}，这 ${sampleBlocked.length} 条里有 ${wouldAccept} 条可以自动发布；`
            + '匹配率、唯一性、空值率三项判定不变，调低的只是「样本够不够下结论」这一项。',
        }
      }
    }

    return {
      connectionId: input.connectionId,
      dataPlane: dataPlaneDown === null ? 'up' : 'down',
      thresholds: materialized.thresholds,
      notes: materialized.notes,
      entities: materialized.entityDecisions,
      relationships: materialized.relationshipDecisions,
      skipped: materialized.skipped,
      publishable: {
        entityTypes: materialized.entityTypeIds.length,
        relationshipTypes: materialized.relationshipTypeIds.length,
        metrics: materialized.metricIds.length,
      },
      suggestion,
      probe: materialized.probe,
    }
  }

  // ---------------------------------------------------------------------------
  // 5. integration/publish-ontology：发布请求 → Owner 确认卡 → 后台发布事务
  //    （治理状态推进只经 OntologyService.publishVersion，必须携带确认回执）
  // ---------------------------------------------------------------------------

  async publishOntology(principal: OwnerPrincipal, input: {
    connectionId: string
    /** 发布载荷：已 validated 的对象集合 + 确认回执（confirmationHash 来自确认卡）。 */
    entityTypeIds: readonly string[]
    relationshipTypeIds: readonly string[]
    metricIds: readonly string[]
    confirmation: { confirmedBy: string; confirmationHash: string }
  }): Promise<unknown> {
    this.owners.assertAdmin(principal)
    // 流程锚点：mapped 之后才允许发起发布
    this.requireFlow(principal, input.connectionId, 'mapping-proposed')
    const version = await this.withOntology(principal, (ctx) => this.deps.ontology.publishVersion(
      ctx,
      {
        entityTypeIds: input.entityTypeIds,
        relationshipTypeIds: input.relationshipTypeIds,
        metricIds: input.metricIds,
        confirmation: input.confirmation,
        sourceConnectionId: input.connectionId,
      },
    ))
    const bossAccess = this.deps.storage.transaction(() => {
      const access = this.owners.provisionBossReadAccess(principal, input.connectionId)
      this.advanceFlow(principal, input.connectionId, 'mapping-proposed', 'mapped', 'ontology-published')
      return access
    })
    return { version: version.version, versionId: version.versionId, bossAccess }
  }

  // ---------------------------------------------------------------------------
  // 5b. Owner 面板发布（EIP P5 面板链）：草案 JSON → 候选对象 → 逐对象 validated
  //     → 消费确认卡 → publishVersion。Boss Agent 草案是 AI 形态（camelCase 命名、
  //     物理 PG 类型、自由公式），物化时做一次保守转换：非法命名转 snake_case、
  //     物理类型映射到本体类型、公式只接受受控白名单形态（不合法的指标跳过并
  //     说明原因，不静默改语义）、悬空引用关系跳过。跳过项在返回值里如实列出。
  // ---------------------------------------------------------------------------

  async publishOntologyFromDraft(principal: OwnerPrincipal, input: {
    connectionId: string
    /** Owner 确认卡回执（面板 confirmation/request+approve 拿到）。 */
    actor: HumanOwnerActor
    confirmationId: string
    nonce: string
    confirmedBy: string
  }): Promise<unknown> {
    this.owners.assertAdmin(principal)
    const connection = this.requireEnabledConnection(principal, input.connectionId)
    if (connection.type !== 'mysql' && connection.type !== 'postgres') throw new Error('schema-discovery-sql-only')
    const flow = this.requireFlow(principal, input.connectionId, 'mapping-proposed')
    if (!flow.ontologyDraft) throw new Error('ontology-draft-missing')

    // 0) 确认卡只读预检（不消费）：卡不可用时直接拒绝，不为一次注定失败的发布
    //    打满真实数据面探针。真正的消费在下面的事务内——失败整体回滚，卡不烧。
    this.owners.assertOntologyPublishConfirmationUsable(principal, {
      actor: input.actor,
      confirmationId: input.confirmationId,
      nonce: input.nonce,
      connectionId: input.connectionId,
    })

    // 1) 关系校验率探针（真实数据面）：null 率 / 键唯一性 / 匹配率，
    //    markValidated 的关系映射门槛（§4.2）要求三项齐全——不是编默认值。
    //    探针是网络 I/O，物化（下一步）也必须留在事务外：storage.transaction
    //    只接受同步回调（W4 L2 异步误用防护）。
    //
    //    R16：连接校验只做**一次**（此前每条语句前都打一次 SELECT 1，多出
    //    1.23–1.44× 往返）；数据面不可达时不再逐条发探针，全部记为「未执行」。
    //    R14：探针失败必须分类——权限拒绝直接让发布失败（不能伪装成「证据不足」
    //    再降级跳过），超时/断连如实记失败并被结果披露。
    const secret = await this.secretFor(connection)
    const adapter = this.sqlAdapterFor(connection)
    const health = await adapter.testConnection(connection.config, secret ?? null)
    const dataPlaneDown = health.status === 'up'
      ? null
      : (health.reasonCode ?? health.reason ?? 'unknown')
    const probe: RateProbe = async (statement) => {
      if (dataPlaneDown) return { status: 'skipped', reason: `data-plane-down:${dataPlaneDown}` }
      try {
        const result = await adapter.executeQuery(
          { statement, params: [], maxRows: 1, timeoutMs: PROBE_TIMEOUT_MS },
          { tenant: principal.tenantId, subject: `owner:${principal.userId}` },
        )
        return { status: 'ok', row: result.rows[0] ?? null }
      } catch (error) {
        const kind = typeof (error as { kind?: unknown })?.kind === 'string' ? (error as { kind: string }).kind : 'unknown'
        const code = typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code
          : error instanceof Error ? error.name : 'unknown'
        if (isPermissionDeniedConnectorError(code)) {
          // 权限拒绝 ≠ 没有数据：它在探针阶段就终止发布，附可操作修复建议。
          throw new Error(
            `数据面权限不足（${code}）：无法读取草案涉及的表，关系校验未执行。` +
            '请让 DBA 为该只读账号授予所涉表的 SELECT 权限后重试（确认卡不会被消费）。',
          )
        }
        return { status: 'failed', kind, code }
      }
    }

    // 2) 结构快照的数据覆盖（R14）：权限受限的连接只看到一部分表，发布结果与
    //    确认卡都必须披露这一点，不能让「只接入了 3 张表」看起来像完整接入。
    const snapshotFacts = await this.latestSnapshotFacts(principal, input.connectionId)
    const coverage = snapshotFacts.coverage
    assertDraftHasPublishableEntity(flow.ontologyDraft, snapshotFacts.tables)
    // 批次 2（G3）：发布前四层完整性核对（只读，不阻断）。披露写入发布回执，
    // 确认卡侧的同一份披露由 owner-service.publishDisclosures（R14 通道）生成。
    const integrity = assessOntologyIntegrity(flow.ontologyDraft, snapshotFacts.tables)

    // 3) 物化候选（纯函数 + 已取得的探针结果，不写库）。
    let materialized: MaterializedDraft
    try {
      materialized = await materializeDraft(flow.ontologyDraft, connection, probe, coverage, snapshotFacts.tables)
    } finally {
      // 探针结束即释放连接（发布事务里不再触达数据面）。
      await adapter.closePool().catch(() => undefined)
    }

    // 4) 单事务：消费确认卡 → 候选对象落库 → validated → 发布版本 → 流程推进。
    //    - 卡消费与对象写入同事务：失败整体回滚，卡保持 approved——失败不烧卡，
    //      修正原因后同一张卡可重试（R11）；
    //    - BossAgentStorage.transaction 可重入（W4 L2 方案 A）：consumeOntologyPublish-
    //      Confirmation 与 publishVersion 内部的事务加入本层，任一步抛错则
    //      EntityType / RelationshipType 候选、版本行、卡状态、流程步全部回滚，
    //      不留下孤儿对象、不产生半发布版本；
    //    - 回调必须同步：Ontology 可信上下文（ALS）在同步调用栈内覆盖整个事务体，
    //      异步延续不得跨事务。
    const outcome = await this.withOntology(principal, (ctx) =>
      this.deps.storage.transaction(() => {
        // 确认卡消费（原子置 used，复放拒绝）；parameterHash 作发布回执。
        const receipt = this.owners.consumeOntologyPublishConfirmation(principal, {
          actor: input.actor,
          confirmationId: input.confirmationId,
          nonce: input.nonce,
          connectionId: input.connectionId,
        })
        // 本地键转译。物化器输出的关联键（entityTypeId/propertyId/mappingId/…）是
        // 确定性本地键（ent_/prp_/map_/rel_/rmap_/met_ 前缀）：
        //   entity ent_<snake> · property prp_<entity>_<prop> · mapping map_<snake> ·
        //   relationship rel_<snake> · relationship-mapping rmap_<snake> · metric met_<snake>
        // create* 生成服务层真实 id，这里按本地键登记映射，
        // 后续引用与 markValidated 全部按本地键取真实 id。
        const realIds = {
          entityByLocal: new Map<string, string>(),   // ent_<snake> → real
          propertyByLocal: new Map<string, string>(), // prp_<entity>_<prop> → real
          mappingByLocal: new Map<string, string>(),  // map_<snake> → real
          relationByLocal: new Map<string, string>(), // rel_<snake> → real
          relMappingByLocal: new Map<string, string>(), // rmap_<snake> → real
          propertyMappingByLocal: new Map<string, string>(), // prp_<entity>_<prop> → real pmap id
          metricByLocal: new Map<string, string>(),   // met_<snake> → real
        }
        for (const input of materialized.entityTypes) {
          const view = this.deps.ontology.createEntityType(ctx, input)
          realIds.entityByLocal.set(`ent_${input.name}`, view.entityTypeId)
        }
        for (const input of materialized.properties) {
          const entityTypeId = realIds.entityByLocal.get(input.entityTypeId)
          if (!entityTypeId) throw new Error('ontology-materialize-ref-broken')
          const view = this.deps.ontology.createProperty(ctx, { ...input, entityTypeId })
          // 本地键形态 prp_<entity>_<prop>：实体名是 ent_ 后面的 snake 段。
          const localEntity = input.entityTypeId.replace(/^ent_/, '')
          realIds.propertyByLocal.set(`prp_${localEntity}_${input.name}`, view.propertyId)
        }
        for (const input of materialized.entityMappings) {
          const entityTypeId = realIds.entityByLocal.get(input.entityTypeId)
          if (!entityTypeId) throw new Error('ontology-materialize-ref-broken')
          const view = this.deps.ontology.createEntityMapping(ctx, { ...input, entityTypeId })
          realIds.mappingByLocal.set(`map_${input.entityTypeId.replace(/^ent_/, '')}`, view.mappingId)
        }
        for (const input of materialized.propertyMappings) {
          const mappingId = realIds.mappingByLocal.get(input.entityMappingId)
          const propertyId = realIds.propertyByLocal.get(input.propertyId)
          // 本地键转译失败 = 物化器内部不一致，直接失败而不是错映射。
          if (!mappingId || !propertyId) throw new Error('ontology-materialize-ref-broken')
          const view = this.deps.ontology.createPropertyMapping(ctx, { ...input, entityMappingId: mappingId, propertyId })
          // 属性映射自身的真实 id 按 property 本地键登记（materializer 未给 pmap 单独键）。
          realIds.propertyMappingByLocal.set(input.propertyId, view.mappingId)
        }
        for (const input of materialized.relationshipTypes) {
          const sourceEntityTypeId = realIds.entityByLocal.get(input.sourceEntityTypeId)
          const targetEntityTypeId = realIds.entityByLocal.get(input.targetEntityTypeId)
          if (!sourceEntityTypeId || !targetEntityTypeId) throw new Error('ontology-materialize-ref-broken')
          const view = this.deps.ontology.createRelationshipType(ctx, { ...input, sourceEntityTypeId, targetEntityTypeId })
          realIds.relationByLocal.set(`rel_${input.name}`, view.relationshipTypeId)
        }
        for (const input of materialized.relationshipMappings) {
          const relationshipTypeId = realIds.relationByLocal.get(input.relationshipTypeId)
          const sourceEntityMappingId = realIds.mappingByLocal.get(input.sourceEntityMappingId)
          const targetEntityMappingId = realIds.mappingByLocal.get(input.targetEntityMappingId)
          if (!relationshipTypeId || !sourceEntityMappingId || !targetEntityMappingId) throw new Error('ontology-materialize-ref-broken')
          const view = this.deps.ontology.createRelationshipMapping(ctx, { ...input, relationshipTypeId, sourceEntityMappingId, targetEntityMappingId })
          realIds.relMappingByLocal.set(`rmap_${input.relationshipTypeId.replace(/^rel_/, '')}`, view.mappingId)
        }
        for (const input of materialized.metrics) {
          const baseEntityTypeId = realIds.entityByLocal.get(input.baseEntityTypeId)
          if (!baseEntityTypeId) throw new Error('ontology-materialize-ref-broken')
          const view = this.deps.ontology.createMetric(ctx, { ...input, baseEntityTypeId })
          realIds.metricByLocal.set(`met_${input.name}`, view.metricId)
        }
        // Owner 审核确认：候选 → validated（AI 推断不自动成为事实）。
        for (const input of materialized.entityTypes) {
          const localEntity = `ent_${input.name}`
          const localMapping = `map_${input.name}`
          this.deps.ontology.markValidated(ctx, 'entity_type', realIds.entityByLocal.get(localEntity)!)
          for (const property of materialized.properties.filter((p) => p.entityTypeId === localEntity)) {
            this.deps.ontology.markValidated(ctx, 'property', realIds.propertyByLocal.get(`prp_${input.name}_${property.name}`)!)
          }
          this.deps.ontology.markValidated(ctx, 'entity_mapping', realIds.mappingByLocal.get(localMapping)!)
          for (const propertyMapping of materialized.propertyMappings.filter((p) => p.entityMappingId === localMapping)) {
            this.deps.ontology.markValidated(ctx, 'property_mapping', realIds.propertyMappingByLocal.get(propertyMapping.propertyId)!)
          }
        }
        for (const input of materialized.relationshipTypes) {
          const localRel = `rel_${input.name}`
          this.deps.ontology.markValidated(ctx, 'relationship_type', realIds.relationByLocal.get(localRel)!)
          const relMappingId = realIds.relMappingByLocal.get(`rmap_${input.name}`)
          if (relMappingId) this.deps.ontology.markValidated(ctx, 'relationship_mapping', relMappingId)
        }
        for (const input of materialized.metrics) {
          this.deps.ontology.markValidated(ctx, 'metric', realIds.metricByLocal.get(`met_${input.name}`)!)
        }
        const version = this.deps.ontology.publishVersion(ctx, {
          entityTypeIds: [...new Set(realIds.entityByLocal.values())],
          relationshipTypeIds: [...new Set(realIds.relationByLocal.values())],
          metricIds: [...new Set(realIds.metricByLocal.values())],
          confirmation: { confirmedBy: input.confirmedBy, confirmationHash: receipt.parameterHash },
          sourceConnectionId: input.connectionId,
        })
        // Owner 已在发布确认卡上确认本次接入：同步完成 Boss 的只读绑定和授权，
        // 不再要求逐连接勾选或再发一次 grant。已有撤销/停用决定保持原样。
        const bossAccess = this.owners.provisionBossReadAccess(principal, input.connectionId)
        // 流程推进与发布同事务：版本落库后若推进失败（如已发布硬边界），整体回滚。
        // 能力草案对用户不可见，本体发布后直接推进到能力草案已提出的终态。
        this.advanceFlow(principal, input.connectionId, 'mapping-proposed', 'mapped', 'capabilities-published')
        return {
          version,
          bossAccess,
          counts: {
            entityTypes: new Set(realIds.entityByLocal.values()).size,
            relationshipTypes: new Set(realIds.relationByLocal.values()).size,
            metrics: new Set(realIds.metricByLocal.values()).size,
          },
        }
      }),
    )
    return {
      version: outcome.version.version,
      versionId: outcome.version.versionId,
      published: outcome.counts,
      bossAccess: outcome.bossAccess,
      skipped: materialized.skipped,
      // 逐项决定：面板/对话据此解释「为什么这条关系没发出去」以及
      // 「Owner 确认保留后放行了哪条」（detail.ownerConfirmed）。
      entityDecisions: materialized.entityDecisions,
      relationshipDecisions: materialized.relationshipDecisions,
      thresholds: materialized.thresholds,
      notes: materialized.notes,
      /**
       * 数据面验证事实（R13/R14）：执行 / 失败 / 未执行分开计数，覆盖范围单列。
       * `complete=false` 时本条发布**不得**被表述为「数据面已完整验证」——
       * 权限受限、探针失败、数据面不可达都会让这里为 false。
       */
      verification: {
        dataPlane: dataPlaneDown ? 'down' : 'up',
        ...(dataPlaneDown ? { dataPlaneReason: dataPlaneDown } : {}),
        probes: materialized.probe,
        coverage,
        complete: dataPlaneDown === null
          && materialized.probe.failed === 0
          && materialized.probe.skipped === 0
          && coverage?.complete === true,
      },
      /** 发布前四层完整性核对（批次 2）：只读披露，不阻断；scope 缺失计数同步进 note。 */
      integrity,
      note: outcome.bossAccess.status === 'granted'
        ? '本体已发布生效，Boss 已自动获得该连接的只读查询与分析权限。若实体查询提示缺少行级查看范围，仍需确认对应的查看范围；其他专家的独立授权不受影响。'
        : '本体已发布生效；Boss 对该连接已有授权决定，本次未重新启用或撤销。如需调整，请在权限管理中操作。',
    }
  }

  publishCapabilities(principal: OwnerPrincipal, input: {
    connectionId: string
    ontologyVersion: number
    capabilities: readonly { name: string; kind: 'data' | 'analytics'; entityName?: string; metricName?: string }[]
  }): unknown {
    this.owners.assertAdmin(principal)
    this.requireFlow(principal, input.connectionId, 'ontology-published')
    if (input.capabilities.length === 0) throw new Error('capability-draft-empty')
    for (const capability of input.capabilities) {
      if (capability.kind === 'data' && !capability.entityName) throw new Error('capability-entity-required')
      if (capability.kind === 'analytics' && !capability.metricName) throw new Error('capability-metric-required')
    }
    const bossAccess = this.deps.storage.transaction(() => {
      let access: ReturnType<OwnerService['provisionBossReadAccess']> | {
        status: 'skipped'; reason: 'enabled-connection-required' | 'published-ontology-required'
      }
      try {
        access = this.owners.provisionBossReadAccess(principal, input.connectionId)
      } catch (error) {
        // 旧流程允许手工推进到 ontology-published；连接被停用或版本记录缺失时
        // 不能因此阻断能力状态收口，但必须明确未开通，不能假装已授权。
        const reason = error instanceof Error ? error.message : ''
        if (reason !== 'enabled-connection-required' && reason !== 'published-ontology-required') throw error
        access = { status: 'skipped', reason }
      }
      this.advanceFlow(principal, input.connectionId, 'ontology-published', 'mapped', 'capabilities-published')
      return access
    })
    return {
      proposed: input.capabilities,
      ontologyVersion: input.ontologyVersion,
      aiGenerated: true,
      bossAccess,
      note: bossAccess.status === 'skipped'
        ? `Capability 已发布；Boss 只读授权未自动变更（${bossAccess.reason}），请先恢复启用连接并确认有效本体版本。`
        : 'Capability 已发布，Boss 的连接级只读权限已按既有授权状态补齐；其他专家仍需单独授权。语义查询执行面在 capability-api（boss_agent_semantic_query）。',
    }
  }

  // ---------------------------------------------------------------------------
  // 中断恢复与状态查询
  // ---------------------------------------------------------------------------

  activeFlow(principal: OwnerPrincipal, connectionId: string): IntegrationFlowRow | null {
    this.owners.assertAdmin(principal)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(
        "SELECT * FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed')",
      )
      .get(principal.tenantId, connectionId)
    if (!row) return null
    const flow = mapFlow(row)
    // 面板展示：草案没写主键的实体，用结构快照的主键列补上（与发布物化同一事实），
    // 否则面板会把 coupons/products 这类非 id 主键的表显示成「主键 未给」。
    const filled = flow.ontologyDraft === null ? flow : {
      ...flow,
      ontologyDraft: fillPrimaryKeys(flow.ontologyDraft, {
        primaryKeyColumns: this.snapshotPrimaryKeyColumns(principal, connectionId),
      }),
    }
    return this.withPublishReadiness(principal, filled)
  }

  /** Owner 总览「接入中系统」指标：本租户全部未完结的接入流程（每连接一条，
   * 按最近活动排序）。Overview stat card reads connectionId + step only. */
  activeFlows(principal: OwnerPrincipal): IntegrationFlowRow[] {
    this.owners.assertAdmin(principal)
    const rows = this.deps.storage
      .prepare<Record<string, unknown>>(
        "SELECT * FROM boss_agent_integration_flows WHERE tenant_id=? AND status NOT IN ('published','failed') ORDER BY updated_at DESC",
      )
      .all(principal.tenantId)
    const existingNames = this.existingOntologyNames(principal.tenantId)
    return rows.map(row => this.withPublishReadiness(principal, mapFlow(row), existingNames))
  }

  // ---------------------------------------------------------------------------
  // 接入体检（批次 3b，G5）：当前连接接入链路的聚合只读诊断。Boss Agent 在
  // 接入对话卡住时引用体检卡回答「哪一步、什么原因、怎么补」——不外呼数据面、
  // 不写任何状态，只读既有事实（流程行/快照/连接状态）并给出每层结论。
  // ---------------------------------------------------------------------------

  /**
   * 接入体检卡：按层汇总当前接入事实。全只读；任何一层「读不到证据」按
   * 待处理如实披露（与 R14「不默认完整」同一口径），绝不猜。
   */
  checkup(principal: OwnerPrincipal, connectionId: string): unknown {
    this.owners.assertAdmin(principal)
    const connection = this.deps.owners.getConnection(principal, connectionId)
    const layers: { layer: string; state: 'ok' | 'pending' | 'missing'; detail: string }[] = []

    // ── 连接层：登记状态与启用门禁 ──
    if (!connection) {
      layers.push({
        layer: '连接', state: 'missing',
        detail: '连接不存在或尚未登记：请先让 Boss Agent 提交连接信息（propose-connection），密码走安全字段。',
      })
      return {
        connectionId,
        healthy: false,
        layers,
        summary: '接入体检发现 1 项待处理（连接层）：连接不存在，后续层无从检查。',
      }
    } else if (connection.status === 'draft') {
      layers.push({
        layer: '连接', state: 'pending',
        detail: '连接已登记但未启用：需要 Owner 在对话页「待你确认的事项」点「授权」，或在企业系统页打开该连接的启用开关。读取表结构、语义映射、本体发布都要等这一步。',
      })
    } else {
      layers.push({
        layer: '连接', state: 'ok',
        detail: `连接已登记并启用（类型 ${connection.type}）。`,
      })
    }

    // ── 流程层：当前停在哪一步 ──
    const flowRow = this.deps.storage
      .prepare<Record<string, unknown>>(
        'SELECT * FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(principal.tenantId, connectionId)
    if (!flowRow) {
      layers.push({
        layer: '接入流程', state: 'missing',
        detail: '尚未开始接入流程：连接登记后流程自动创建；若连接已存在但没有流程，说明它不是经自然语言接入通道创建的。',
      })
    } else {
      const flow = mapFlow(flowRow)
      const active = flow.status !== 'published' && flow.status !== 'failed'
      const stepText: Record<IntegrationFlowStep, string> = {
        'connection-proposed': '连接信息已提交，等待 Owner 启用连接',
        'connection-tested': '连接已启用，等待结构发现（discover-schema）',
        'schema-discovered': '表结构已读取，等待语义映射草案（propose-mapping）',
        'mapping-proposed': '映射草案已提交，等待 Owner 在确认卡上发布本体',
        'ontology-published': '本体已发布，等待能力草案发布（publish-capabilities）',
        'capabilities-published': '接入全链完成，可以开始问数',
      }
      layers.push({
        layer: '接入流程', state: active ? (flow.lastError ? 'pending' : 'ok') : 'ok',
        detail: `当前步骤：${stepText[flow.step]}（状态 ${flow.status}）。`
          + (flow.lastError ? ` 最近一次失败原因：${flow.lastError}` : ''),
      })
    }

    // ── 结构层：最近一次快照的覆盖度（R14）──
    const snapshotRow = this.deps.storage
      .prepare<{ snapshot_json: string; captured_at: string }>(
        'SELECT snapshot_json, captured_at FROM boss_agent_ontology_schema_snapshots WHERE tenant=? AND connection_id=? ORDER BY captured_at DESC LIMIT 1',
      )
      .get(principal.tenantId, connectionId)
    if (!snapshotRow) {
      layers.push({
        layer: '结构发现', state: 'missing',
        detail: '尚无结构快照：连接启用后执行 discover-schema 读取表结构；权限受限或探针失败会在这一步暴露。',
      })
    } else {
      const coverage = (() => {
        try {
          const parsed = JSON.parse(snapshotRow.snapshot_json) as { coverage?: { complete?: boolean; detail?: string } }
          return parsed.coverage ?? null
        } catch { return null }
      })()
      layers.push(coverage === null
        ? {
            layer: '结构发现', state: 'pending',
            detail: `结构快照已存在（${snapshotRow.captured_at.slice(0, 10)}）但未携带覆盖度判定：无法确认该库是否还有本账号看不见的表，发布时会如实披露。`,
          }
        : coverage.complete === true
          ? { layer: '结构发现', state: 'ok', detail: `结构快照完整（${snapshotRow.captured_at.slice(0, 10)}）：${coverage.detail ?? '全部表可见'}。` }
          : {
              layer: '结构发现', state: 'pending',
              detail: `数据覆盖不完整：${coverage.detail ?? '部分表不可见'}。这是只读账号权限问题——请让 DBA 授予完整可见范围，否则本体只覆盖看得见的表。`,
            })
    }

    // ── 映射层：草案四层完整性（批次 2 同一判定，只读复算）──
    const draftRow = flowRow?.['ontology_draft_json']
    if (typeof draftRow !== 'string' || draftRow.length === 0) {
      layers.push({
        layer: '语义映射', state: 'missing',
        detail: '尚无映射草案：结构发现完成后由 Boss Agent 提交语义映射（propose-mapping）。',
      })
    } else {
      try {
        const draft = JSON.parse(draftRow) as Record<string, unknown>
        const tables = (() => {
          try {
            const parsed = JSON.parse(String(snapshotRow?.snapshot_json ?? '')) as {
              tables?: Array<{ name?: unknown; primaryKey?: unknown; columns?: unknown }>
            }
            return (Array.isArray(parsed.tables) ? parsed.tables : []).map(table => ({
              name: String(table?.name ?? ''),
              primaryKey: Array.isArray(table?.primaryKey) ? table.primaryKey.map(column => String(column)) : [],
              columns: Array.isArray(table?.columns)
                ? (table.columns as Array<{ name?: unknown }>).map(column => String(column?.name ?? ''))
                : [],
            }))
          } catch { return [] as IntegrityTableFacts[] }
        })()
        const integrity = assessOntologyIntegrity(draft, tables)
        layers.push(integrity.disclosures.length === 0
          ? {
              layer: '语义映射', state: 'ok',
              detail: `映射草案四层完整性通过：实体 ${integrity.entityLayer.total}、关系 ${integrity.relationshipLayer.total}、字段 ${integrity.fieldLayer.total}（均有业务名）、行级查看范围列就绪。`,
            }
          : {
              layer: '语义映射', state: 'pending',
              detail: `映射草案完整性核对发现缺项（不阻断发布，但影响问数）：${integrity.disclosures.join('；')}。`,
            })
      } catch {
        layers.push({
          layer: '语义映射', state: 'pending',
          detail: '映射草案存在但无法解析（存储形态异常）：请重新提交草案（propose-mapping）。',
        })
      }
    }

    const blocking = layers.filter(item => item.state !== 'ok')
    return {
      connectionId,
      healthy: blocking.length === 0,
      layers,
      // Boss Agent 话术锚点：有缺项时先说这句，再逐层展开。
      summary: blocking.length === 0
        ? '接入体检通过：连接、流程、结构、映射四层齐备，可以进行问数。'
        : `接入体检发现 ${blocking.length} 项待处理（${blocking.map(item => item.layer).join('、')}层），详见各层结论。`,
    }
  }

  private withPublishReadiness(
    principal: OwnerPrincipal,
    flow: IntegrationFlowRow,
    existingNames?: ExistingOntologyNames,
  ): IntegrationFlowRow {
    if (flow.step !== 'mapping-proposed' || flow.ontologyDraft === null) return flow
    const readiness = this.draftReadiness(principal, flow, existingNames)
    return {
      ...flow,
      publishReady: readiness.ready,
      publishIssues: readiness.ready ? [] : readiness.issues,
      publishWarnings: readiness.warnings,
    }
  }

  private draftReadiness(
    principal: OwnerPrincipal,
    flow: IntegrationFlowRow,
    existingNames = this.existingOntologyNames(principal.tenantId),
  ): DraftPublishReadiness {
    return draftPublishReadiness(
      flow.ontologyDraft!,
      this.snapshotTableFacts(principal, flow.connectionId),
      existingNames,
    )
  }

  /** 同名唯一约束覆盖候选、已验证和已发布对象；这里只读名称，不读取或修改对象内容。 */
  private existingOntologyNames(tenantId: string): ExistingOntologyNames {
    const rows = this.deps.storage.prepare<{ object_kind: string; name: string }>(`
      SELECT 'entity' AS object_kind, name FROM boss_agent_ontology_entity_types WHERE tenant=?
      UNION ALL
      SELECT 'relationship' AS object_kind, name FROM boss_agent_ontology_relationship_types WHERE tenant=?
      UNION ALL
      SELECT 'metric' AS object_kind, name FROM boss_agent_ontology_metrics WHERE tenant=?
    `).all(tenantId, tenantId, tenantId)
    const names = { entities: new Set<string>(), relationships: new Set<string>(), metrics: new Set<string>() }
    for (const row of rows) {
      const name = String(row['name'])
      if (row['object_kind'] === 'entity') names.entities.add(name)
      else if (row['object_kind'] === 'relationship') names.relationships.add(name)
      else if (row['object_kind'] === 'metric') names.metrics.add(name)
    }
    return names
  }

  // ---------------------------------------------------------------------------
  // 内部：流程状态落库
  // ---------------------------------------------------------------------------

  private createFlow(principal: OwnerPrincipal, connectionId: string, step: IntegrationFlowStep, sessionId: string): IntegrationFlowRow {
    // 幂等/恢复：同一（tenant, connection）已有活跃流程则直接返回（不重复建）
    const existing = this.deps.storage
      .prepare<Record<string, unknown>>(
        "SELECT * FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed') ORDER BY updated_at DESC LIMIT 1",
      )
      .get(principal.tenantId, connectionId)
    if (existing) return mapFlow(existing)
    const now = this.now().toISOString()
    this.deps.storage.transaction((tx) => {
      tx.prepare(
        `INSERT INTO boss_agent_integration_flows
          (flow_id, tenant_id, connection_id, status, step, ontology_draft_json, verification_json,
           connection_draft_id, ontology_draft_id, last_error, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'proposed', ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      ).run(`flow-${connectionId}-${randomUUID()}`, principal.tenantId, connectionId, step, `butler:${sessionId}`, now, now)
    })
    return this.requireFlow(principal, connectionId, step)
  }

  private requireFlow(principal: OwnerPrincipal, connectionId: string, step: IntegrationFlowStep): IntegrationFlowRow {
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(
        'SELECT * FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND step=? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(principal.tenantId, connectionId, step)
    if (!row) throw new Error(`integration-flow-step-required:${step}`)
    return mapFlow(row)
  }

  private advanceFlow(
    principal: OwnerPrincipal,
    connectionId: string,
    fromStep: IntegrationFlowStep,
    toStatus: IntegrationFlowStatus,
    toStep: IntegrationFlowStep,
  ): void {
    // 未建立流程的连接（如直接 test-connection）不建新流程——返回前 requireFlow 会拒
    const result = this.deps.storage
      .prepare(
        `UPDATE boss_agent_integration_flows SET status=?, step=?, updated_at=?
         WHERE tenant_id=? AND connection_id=? AND step=? AND status NOT IN ('published','failed')`,
      )
      .run(toStatus, toStep, this.now().toISOString(), principal.tenantId, connectionId, fromStep)
    if (result.changes === 0) {
      // 容忍跳步（Owner 可能手动完成前序步骤），只要存在活跃流程即可。
      // 例外：已发布是硬边界——跳步分支不得把 ontology-published /
      // capabilities-published 回退。回退会让后续 propose-mapping 覆写草案、
      // 发布事务撞 UNIQUE(tenant,name) 失败，并把流程卡在 mapping-proposed
      // （ADR-0010 §2.5）。已发布本体只能经修订流程（ontology.revise）变更。
      const active = this.deps.storage
        .prepare<Record<string, unknown>>(
          "SELECT flow_id, step FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed')",
        )
        .get(principal.tenantId, connectionId)
      if (active) {
        const activeStep = active['step'] as IntegrationFlowStep
        if (PUBLISHED_FLOW_STEPS.has(activeStep) && FLOW_STEP_ORDER[toStep] <= FLOW_STEP_ORDER[activeStep]) {
          throw new Error(`integration-flow-revision-required:${activeStep}`)
        }
        this.deps.storage
          .prepare("UPDATE boss_agent_integration_flows SET status=?, step=?, updated_at=? WHERE flow_id=?")
          .run(toStatus, toStep, this.now().toISOString(), active['flow_id'])
        return
      }
      throw new Error(`integration-flow-step-required:${fromStep}`)
    }
  }

  private setVerification(principal: OwnerPrincipal, connectionId: string, verification: Record<string, unknown>): void {
    this.deps.storage
      .prepare(
        `UPDATE boss_agent_integration_flows SET verification_json=?, updated_at=?
         WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed')`,
      )
      .run(JSON.stringify(verification), this.now().toISOString(), principal.tenantId, connectionId)
  }

  private setOntologyDraft(principal: OwnerPrincipal, connectionId: string, draft: Record<string, unknown>): void {
    // 第二道防线（W1-P0）：即使某个调用方漏了 advanceFlow，草案也不得写入
    // 已发布流程——覆写已发布连接的草案正是「回退 + 撞唯一约束」的起点。
    const result = this.deps.storage
      .prepare(
        `UPDATE boss_agent_integration_flows SET ontology_draft_json=?, updated_at=?
         WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed')
           AND step NOT IN ('ontology-published','capabilities-published')`,
      )
      .run(JSON.stringify(draft), this.now().toISOString(), principal.tenantId, connectionId)
    if (result.changes > 0) return
    const published = this.deps.storage
      .prepare<Record<string, unknown>>(
        "SELECT step FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND step IN ('ontology-published','capabilities-published') ORDER BY updated_at DESC LIMIT 1",
      )
      .get(principal.tenantId, connectionId)
    if (published) throw new Error(`integration-flow-revision-required:${String(published['step'])}`)
  }

  private failFlow(principal: OwnerPrincipal, connectionId: string, message: string): void {
    this.deps.storage
      .prepare(
        "UPDATE boss_agent_integration_flows SET status='failed', last_error=?, updated_at=? WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed')",
      )
      .run(message.slice(0, 500), this.now().toISOString(), principal.tenantId, connectionId)
  }

  private requireEnabledConnection(principal: OwnerPrincipal, connectionId: string): OwnerConnection {
    const connection = this.deps.owners.getConnection(principal, connectionId)
    if (!connection) throw new Error('连接不存在或尚未登记。请先完成连接信息提交（propose-connection）。')
    if (connection.status !== 'enabled') {
      // 门禁不是故障：告诉 Owner/Boss Agent 卡在哪一步、下一步是什么（P5 口径）。
      // 位置必须说产品里真实存在的入口——「工作台」是旧叫法，产品里没有这个页面，
      // 主用户会照着去别处找（2026-11-24 反馈）。实际入口有两个：对话页的
      // 「待你确认的事项」审批卡（butler/state 拉取的 connection.enable 草案），
      // 或企业系统页里该连接卡片右上角的启用开关。
      throw new Error(`连接还没启用（当前状态：${connection.status}）。读取表结构、语义映射、本体发布都要等 Owner 批准启用后才能进行——批准卡已随连接草案生成：请到对话页的「待你确认的事项」里点「授权」，或在企业系统页打开这条连接的启用开关。这一步无法由对话里的口头批准代替，也不要重复探测。`)
    }
    return connection
  }

  private async secretFor(connection: OwnerConnection): Promise<string | undefined> {
    // mysql 凭证必经 Vault（创建时强制落 Vault，无 authScheme 概念——探活/查询时
    // 解引用一次性传入）。http/sqlite 保持原语义：authScheme none/缺省 = 无凭证。
    if (connection.type === 'mysql' || connection.type === 'postgres') {
      return this.deps.dataVault.get(
        bindingFor(connection),
        { service: 'connector-executor', tenantId: connection.tenantId, runtimeId: connection.connectionId },
      )
    }
    if (connection.config['authScheme'] === 'none' || connection.config['authScheme'] === undefined) return undefined
    return this.deps.dataVault.get(
      bindingFor(connection),
      { service: 'connector-executor', tenantId: connection.tenantId, runtimeId: connection.connectionId },
    )
  }
}

/** 错误分类为可操作修复建议（P5 验收：分类错误 + 修复建议；E1：postgres 同口径）。 */
function classifiedMessage(message: string): string {
  if (message.includes('mysql-trusted-key-required')) return '连接被拒：MySQL 需要受信任的服务器公钥或加密连接。请核对认证配置。'
  if (message.includes('mysql-host-not-allowlisted') || message.includes('postgres-host-not-allowlisted')) return '连接被拒：目标主机不在白名单。请让 Owner 在网络策略中放行该主机后重试。'
  if (message.includes('mysql-private-host-denied') || message.includes('postgres-private-host-denied')) return '连接被拒：私网地址未获许可。如确为内网库，请 Owner 显式开启私网许可。'
  if (message.includes('upstream-4xx') || message.includes('mysql-credential') || message.includes('postgres-credential')
    || /mysql-access-denied:(1044|1045|1130)/iu.test(message) || /postgres-access-denied:28/iu.test(message)) return '连接被拒：认证失败。请检查用户名/密码（重新提交连接信息，凭证只走安全字段）。'
  if (/postgres-permission-denied:42501|postgres-access-denied:42501/iu.test(message)) return '连接被拒：数据库权限不足。请让 DBA 给该账号授予只读权限（SELECT）。'
  if (message.includes('timeout') || message.includes('network')) return '连接失败：网络不可达或超时。请检查网络出口与目标库可达性后重试。'
  if (message.includes('mysql-allowlist-empty') || message.includes('postgres-allowlist-empty')) return '连接被拒：未配置主机白名单。请联系管理员配置 Boss Agent 数据库白名单。'
  return `连接测试失败：${message}`
}

/**
 * 连接草案提交（propose-connection）的错误翻译：幂等返回 NULL 表示无对应
 * 用户话术、原样透传（gateway 会把 message 带给 Boss Agent）。
 */
function classifyConnectionError(message: string): string | null {
  // 同 ID 草案已启用/停用后不允许原地覆写（治理状态不可由接入面回退）
  if (message.includes('connection-already-provisioned')) return '这个连接已经启用或停用过，不能直接改信息。请换一个新连接编号重新提交，或在平台上先停用后处理。'
  if (message.includes('credential-idempotency-conflict')) return '这个连接的凭证和已保存的不一致。如需更换密码，请使用凭证更新（rotate）而不是重新提交草案。'
  if (message.includes('butler-secret-channel-denied')) return '密码不能放在普通信息里提交。请把密码放在安全字段（secret）里重新提交。'
  if (message.includes('connection-credential-required')) return '缺少数据库密码。请重新提交，并确保密码写在安全字段（secret）里。'
  if (message.includes('UNIQUE constraint failed')) return '连接信息与已有记录冲突。请换一个连接编号重新提交。'
  return null
}

function requireIntegrationType(type: string): 'http' | 'sqlite' | 'mysql' | 'postgres' {
  if (type !== 'http' && type !== 'sqlite' && type !== 'mysql' && type !== 'postgres') throw new Error('connection-type-denied')
  return type
}

/** Boss Agent 通道纪律：config/草案载荷不得含 secret 形态字段（秘密只走 secret 输入）。 */
function assertNoSecrets(value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  for (const [key, nested] of Object.entries(value)) {
    if (/secret|password|token|credential|api[-_]?key/iu.test(key)) throw new Error('butler-secret-channel-denied')
    assertNoSecrets(nested)
  }
}

function mapFlow(row: Record<string, unknown>): IntegrationFlowRow {
  return {
    flowId: String(row['flow_id']),
    tenantId: String(row['tenant_id']),
    connectionId: String(row['connection_id']),
    status: String(row['status']) as IntegrationFlowStatus,
    step: String(row['step']) as IntegrationFlowStep,
    // 读取侧统一形态：Boss Agent 提交的是 AI 形态（表在 evidence 里、属性/关系在
    // 顶层），面板与发布物化读的是面板形态。此前两边各读一半，面板显示 0 属性 /
    // 0 关系并把发布逼成「草案缺物理表」→ 全量跳过 → 发布失败（2026-11-24 实测）。
    ontologyDraft: row['ontology_draft_json']
      ? normalizeOntologyDraft(JSON.parse(String(row['ontology_draft_json'])) as Record<string, unknown>)
      : null,
    verification: row['verification_json'] ? JSON.parse(String(row['verification_json'])) as Record<string, unknown> : null,
    connectionDraftId: row['connection_draft_id'] ? String(row['connection_draft_id']) : null,
    ontologyDraftId: row['ontology_draft_id'] ? String(row['ontology_draft_id']) : null,
    lastError: row['last_error'] ? String(row['last_error']) : null,
    createdBy: String(row['created_by']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  }
}

// ---------------------------------------------------------------------------
// 草案物化（Owner 发布链）：AI 草案 → 本体候选输入。
// 原则：保守转换、诚实跳过——转换不了的项不猜、不改语义，列进 skipped 由
// 返回值告知 Owner（发布摘要里可见）。
// ---------------------------------------------------------------------------

/** 单条数据面探针上限（R13）：连接器以 `min(本值, 连接级 queryTimeoutMs)` 真正中断查询。 */
const PROBE_TIMEOUT_MS = 3_000

/** 权限类连接器错误码（R14）：探针遇到它必须 fail-loud，不得降级为「证据不足」。 */
function isPermissionDeniedConnectorError(code: string): boolean {
  return /permission-denied|access-denied/iu.test(code) || /(?:^|[^0-9])(?:42501|1142|1044|1045|1130)(?:[^0-9]|$)/u.test(code)
}

/** 探针结果：执行成功（行或空结果）/ 未执行（数据面不可达）/ 执行失败（带分类码）。 */
type RateProbeOutcome =
  | { status: 'ok'; row: Record<string, unknown> | null }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; kind: string; code: string }

/** 数据面探针统计（R13：执行 / 跳过 / 失败必须分开，不得混成「未验证」）。 */
interface ProbeStats {
  executed: number
  skipped: number
  failed: number
  failedKinds: Record<string, number>
}

/** 逐项决定（发布预演与发布结果共用）：每个实体/关系的最终去留与判定原因。 */
type DraftDecisionStatus = 'accepted' | 'needs_review' | 'rejected' | 'unverified' | 'unknown' | 'skipped'

interface DraftDecision {
  item: string
  status: DraftDecisionStatus
  reason: string
  /** 关系的校验率与「Owner 已确认」标记；实体没有指标。 */
  detail?: Record<string, unknown>
}

interface MaterializedDraft {
  entityTypes: EntityTypeInput[]
  properties: PropertyInput[]
  entityMappings: EntityMappingInput[]
  propertyMappings: PropertyMappingInput[]
  relationshipTypes: RelationshipTypeInput[]
  relationshipMappings: RelationshipMappingInput[]
  metrics: MetricInput[]
  entityTypeIds: string[]
  relationshipTypeIds: string[]
  metricIds: string[]
  skipped: { item: string; reason: string }[]
  /** 逐项决定：面板预演据此逐条标出「可发布 / 待确认 / 被拒 / 未验证」。 */
  entityDecisions: DraftDecision[]
  relationshipDecisions: DraftDecision[]
  /** 本次发布实际生效的关系判定阈值（规范 §10：报告必须回显实际取值，不能只说「草案值」）。 */
  thresholds: RateThresholds
  /** 解释性说明（不是跳过项）：阈值来源、配置覆盖生效情况、数据覆盖披露等。 */
  notes: string[]
  /** 数据面探针执行统计（R13/R14）。 */
  probe: ProbeStats
}

type RateProbe = (statement: string) => Promise<RateProbeOutcome>

/** 物理 PG 类型 → 本体 PropertyType（保守映射；映射不了的落 text）。 */
function propertyTypeOf(physical: string): PropertyInput['propertyType'] {
  switch (physical) {
    case 'integer': case 'bigint': case 'numeric': case 'number': case 'float': case 'double': return 'number'
    case 'boolean': return 'boolean'
    case 'timestamptz': case 'timestamp': case 'datetime': case 'date': return 'datetime'
    case 'string': return 'string'
    default: return 'text'
  }
}

/** 草案 evidence（字符串数组或结构化对象/对象数组）→ EvidenceEntry[]。 */
function evidenceOf(raw: unknown, fallbackSource: string): EvidenceEntry[] {
  const entries: EvidenceEntry[] = []
  const push = (item: Record<string, unknown>): void => {
    const kind = typeof item['kind'] === 'string'
      && ['foreign_key', 'api_definition', 'business_rule', 'data_sample', 'naming', 'admin_input'].includes(item['kind'])
      ? item['kind'] as EvidenceEntry['kind']
      : item['decidedBy'] === 'owner' ? 'admin_input' : item['fromColumns'] ? 'foreign_key' : 'data_sample'
    const source = typeof item['table'] === 'string' && item['table'] !== ''
      ? String(item['table'])
      : typeof item['snapshotId'] === 'string' && item['snapshotId'] !== '' ? String(item['snapshotId']) : fallbackSource
    const detail = typeof item['reason'] === 'string' && item['reason'] !== '' ? String(item['reason'])
      : typeof item['note'] === 'string' && item['note'] !== '' ? String(item['note'])
      : typeof item['detail'] === 'string' && item['detail'] !== '' ? String(item['detail'])
      : typeof item['column'] === 'string' ? `列 ${item['column']}`
      : Object.keys(item).length > 0 ? JSON.stringify(item).slice(0, 200) : 'schema 快照对齐'
    entries.push({ kind, source, detail })
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim() !== '') entries.push({ kind: 'data_sample', source: fallbackSource, detail: item })
      else if (typeof item === 'object' && item !== null) push(item as Record<string, unknown>)
    }
  } else if (typeof raw === 'object' && raw !== null && Object.keys(raw as Record<string, unknown>).length > 0) {
    push(raw as Record<string, unknown>)
  }
  if (entries.length === 0) entries.push({ kind: 'data_sample', source: fallbackSource, detail: 'schema 快照对齐' })
  return entries
}

// inspectEntityForPublish / snakeCase 已上移到 ontology-integrity.ts：确认卡披露
// （owner-service）与发布物化共用同一判定口径，不维护两份拷贝。

interface ExistingOntologyNames {
  readonly entities: ReadonlySet<string>
  readonly relationships: ReadonlySet<string>
  readonly metrics: ReadonlySet<string>
}

const noExistingOntologyNames: ExistingOntologyNames = {
  entities: new Set<string>(),
  relationships: new Set<string>(),
  metrics: new Set<string>(),
}

interface DraftPublishReadiness {
  readonly hasPublishableEntity: boolean
  readonly ready: boolean
  readonly issues: string[]
  readonly warnings: string[]
}

function draftPublishReadiness(
  draft: Record<string, unknown>,
  snapshotTables: ReadonlyArray<{ name: string; primaryKey: readonly string[] }>,
  existing: ExistingOntologyNames = noExistingOntologyNames,
): DraftPublishReadiness {
  const entities = Array.isArray(draft['entityTypes']) ? draft['entityTypes'] as Record<string, unknown>[] : []
  const inspections = entities
    .map(entity => inspectEntityForPublish(entity, snapshotTables))
    .filter(item => item.draftId !== '')
  const publishable = inspections.filter(item => item.skipReason === null)
  const structuralIssues = inspections
    .filter(item => item.skipReason !== null)
    .map(item => `${item.draftId || '未命名实体'}：${item.skipReason}`)
  const nameIssues: string[] = []
  const plannedEntityNames = new Map<string, string>()
  for (const item of publishable) {
    const objectName = snakeCase(item.draftId)
    if (existing.entities.has(objectName)) {
      nameIssues.push(
        `实体“${item.draftId}”的发布名称 ${objectName} 已被本租户已有本体对象占用；请改用唯一名称，或从本次发布中排除该实体`,
      )
    }
    const previous = plannedEntityNames.get(objectName)
    if (previous !== undefined) {
      nameIssues.push(
        `实体“${item.draftId}”与草案中的“${previous}”都会发布为 ${objectName}；请合并或改用唯一名称`,
      )
    } else {
      plannedEntityNames.set(objectName, item.draftId)
    }
  }

  // 关系和指标还要经过数据校验/公式筛选，才能确定是否真正创建。这里只对
  // “可能进入创建循环”的候选发警告，避免把本来会跳过的对象误判为硬阻断。
  const warnings: string[] = []
  const publishableIds = new Set(publishable.map(item => item.draftId))
  const warnPotentialConflict = (
    kind: '关系' | '指标',
    draftId: string,
    objectName: string,
    occupied: boolean,
    previous: string | undefined,
  ): void => {
    if (occupied) {
      warnings.push(
        `${kind}“${draftId}”的发布名称 ${objectName} 已存在；若通过校验并进入发布，整次发布会因重名回滚，建议提前改名或排除`,
      )
    }
    if (previous !== undefined) {
      warnings.push(
        `${kind}“${draftId}”与草案中的“${previous}”都会发布为 ${objectName}；若两者都通过校验，整次发布会因重名回滚`,
      )
    }
  }

  const plannedRelationshipNames = new Map<string, string>()
  const relationships = Array.isArray(draft['relationshipTypes'])
    ? draft['relationshipTypes'] as Record<string, unknown>[]
    : []
  for (const relation of relationships) {
    const join = (relation['joinEvidence'] ?? relation['evidence']) as Record<string, unknown> | undefined
    const fromColumns = join && Array.isArray(join['fromColumns']) ? join['fromColumns'] as unknown[] : []
    const toColumns = join && Array.isArray(join['toColumns']) ? join['toColumns'] as unknown[] : []
    if (fromColumns.length === 0 || fromColumns.length !== toColumns.length
      || toColumns.some(column => column === '<no table>')) continue
    if (!publishableIds.has(String(relation['fromEntityTypeId'] ?? ''))
      || !publishableIds.has(String(relation['toEntityTypeId'] ?? ''))) continue
    const draftId = String(relation['relationshipTypeId'] ?? relation['name'] ?? '')
    if (draftId === '') continue
    const objectName = snakeCase(draftId)
    const previous = plannedRelationshipNames.get(objectName)
    warnPotentialConflict(
      '关系', draftId, objectName, existing.relationships.has(objectName), previous,
    )
    if (previous === undefined) plannedRelationshipNames.set(objectName, draftId)
  }

  const plannedMetricNames = new Map<string, string>()
  const metrics = Array.isArray(draft['metrics']) ? draft['metrics'] as Record<string, unknown>[] : []
  for (const metric of metrics) {
    const draftId = String(metric['metricId'] ?? metric['name'] ?? '')
    const entityName = String(metric['entity'] ?? '')
    const expression = String(metric['expression'] ?? '').trim()
    const entity = publishable.find(item => item.draftId === entityName)
    if (draftId === '' || entity === undefined) continue
    const sumMatch = /^SUM\s*\(\s*[a-zA-Z0-9_.]+\s*\)$/iu.exec(expression)
    if (!sumMatch && !/^COUNT\s*\(\s*\*\s*\)$/iu.test(expression)) continue
    if (sumMatch) {
      const reference = expression.slice(4, -1).trim()
      const column = reference.includes('.') ? reference.split('.').pop()!.trim() : reference
      const propertyExists = entity.propertyDrafts.some(property =>
        String(property['column'] ?? property['columnName'] ?? '').toLowerCase() === column.toLowerCase())
      if (!propertyExists) continue
    }
    const objectName = snakeCase(draftId)
    const previous = plannedMetricNames.get(objectName)
    warnPotentialConflict('指标', draftId, objectName, existing.metrics.has(objectName), previous)
    if (previous === undefined) plannedMetricNames.set(objectName, draftId)
  }

  const hasPublishableEntity = publishable.length > 0
  return {
    hasPublishableEntity,
    ready: hasPublishableEntity && nameIssues.length === 0,
    // 沿用既有口径：至少一个实体可发布时，不罗列其他实体的跳过原因；
    // 一旦同名冲突阻断整次事务，则只列确定会发生的名称问题。
    issues: hasPublishableEntity ? nameIssues : structuralIssues,
    warnings,
  }
}

function mappingDraftNotPublishableError(readiness: DraftPublishReadiness): Error {
  const detail = readiness.issues.slice(0, 5).join('；')
  return new Error(
    `mapping-draft-not-publishable：草案没有至少一个可发布实体。${detail || '实体缺少名称'}。`
    + '请按结构快照补全 table、properties（column 或 columnName）和主键后重新提交；先不要请求 Owner 发布。',
  )
}

function assertDraftHasPublishableEntity(
  draft: Record<string, unknown>,
  snapshotTables: ReadonlyArray<{ name: string; primaryKey: readonly string[] }>,
): void {
  const readiness = draftPublishReadiness(draft, snapshotTables)
  if (readiness.hasPublishableEntity) return
  throw mappingDraftNotPublishableError(readiness)
}

async function materializeDraft(
  draft: Record<string, unknown>,
  connection: OwnerConnection,
  probe: RateProbe,
  coverage: SchemaCoverage | null = null,
  /** 结构快照的表与主键列：用于把草案属性正确认成主键（无快照时退回 id 启发式）。 */
  snapshotTables: ReadonlyArray<{ name: string; primaryKey: readonly string[] }> = [],
): Promise<MaterializedDraft> {
  const result: MaterializedDraft = {
    entityTypes: [], properties: [], entityMappings: [], propertyMappings: [],
    relationshipTypes: [], relationshipMappings: [], metrics: [],
    entityTypeIds: [], relationshipTypeIds: [], metricIds: [], skipped: [],
    entityDecisions: [], relationshipDecisions: [],
    // 连接级阈值：在物化一开始就解析，配置违规（覆盖了不可覆盖的键、越界值）
    // 立即失败，不把半套阈值带进后面的判定。
    thresholds: resolveRateThresholds(connection.config),
    notes: [],
    probe: { executed: 0, skipped: 0, failed: 0, failedKinds: {} },
  }
  result.notes.push(
    result.thresholds.minSampleRows === DRAFT_THRESHOLDS.minSampleRows
      ? `关系判定阈值：全局默认（minSampleRows=${result.thresholds.minSampleRows}）`
      : `关系判定阈值：minSampleRows=${result.thresholds.minSampleRows} 来自连接配置（全局默认 ${DRAFT_THRESHOLDS.minSampleRows}）；匹配率/唯一性/空值率不随连接变化`,
  )
  // R14：数据覆盖披露。快照缺失与权限受限都不能被「发布成功」盖过去。
  if (!coverage) {
    result.notes.push('数据覆盖未知：该连接没有可用结构快照（发布前未执行结构发现），本版本体只反映草案内容，不声明覆盖范围')
  } else if (!coverage.complete) {
    result.notes.push(`数据覆盖不完整：${coverage.detail}`)
  } else {
    result.notes.push(`数据覆盖：${coverage.detail}`)
  }
  const sourceId = typeof draft['sourceId'] === 'string' && draft['sourceId'] !== '' ? draft['sourceId'] : `connection:${connection.connectionId}`

  // ── 实体 + 属性 + 映射 ──
  interface EntityPlan {
    draftId: string
    snake: string
    displayName: string
    entityTypeInput: EntityTypeInput
    entityId: string
    properties: { propertyInput: PropertyInput; columnName: string; propertyId: string }[]
    propertyDrafts: Record<string, unknown>[]
    entityMappingInput: EntityMappingInput
    mappingId: string
  }
  const entityPlans: EntityPlan[] = []
  const drafts = Array.isArray(draft['entityTypes']) ? draft['entityTypes'] as Record<string, unknown>[] : []
  if (drafts.length === 0) throw new Error('ontology-draft-empty')
  for (const entity of drafts) {
    const readiness = inspectEntityForPublish(entity, snapshotTables)
    const { draftId, tableName, propertyDrafts, effectivePk } = readiness
    if (draftId === '') continue
    if (readiness.skipReason !== null) {
      result.skipped.push({ item: draftId, reason: `${readiness.skipReason}，已跳过` })
      continue
    }
    const snake = snakeCase(draftId)
    const displayName = typeof entity['name'] === 'string' && entity['name'] !== '' ? entity['name'] : draftId
    const evidence = evidenceOf(entity['evidence'], tableName)
    const entityId = `ent_${snake}`
    entityPlans.push({
      draftId, snake, displayName,
      entityTypeInput: {
        name: snake,
        displayName,
        description: typeof entity['role'] === 'string' ? `${entity['role']}（源表 ${tableName}）` : `源表 ${tableName}`,
        primaryKeyProperties: effectivePk,
        evidence,
      },
      entityId,
      properties: [],
      propertyDrafts,
      entityMappingInput: {
        entityTypeId: entityId,
        connectionId: connection.connectionId,
        connectorKind: connection.type,
        sourceId,
        tableName,
        primaryKeyStrategy: effectivePk.length === 1 && effectivePk[0] === 'id' ? 'physical' : effectivePk.length === 1 ? 'business_key' : 'composite',
        primaryKeyColumns: effectivePk,
        evidence,
      },
      mappingId: `map_${snake}`,
    })
  }

  // 属性（含属性映射列）
  for (const plan of entityPlans) {
    const propertyDrafts = plan.propertyDrafts
    for (const property of propertyDrafts) {
      const columnName = typeof property['column'] === 'string'
        ? property['column']
        : typeof property['columnName'] === 'string' ? property['columnName'] : String(property['name'] ?? '')
      if (columnName === '') continue
      const businessName = String(property['name'] ?? columnName)
      const snake = snakeCase(businessName)
      // 同名属性去重（复合键列在多属性间重复时保第一条）
      if (plan.properties.some((p) => p.propertyInput.name === snake)) continue
      const propertyId = `prp_${plan.snake}_${snake}`
      plan.properties.push({
        propertyInput: {
          entityTypeId: plan.entityId,
          name: snake,
          // 内部标识可能已散列，已发布字段字典仍需保留原业务名。
          description: businessName !== snake ? businessName : undefined,
          propertyType: propertyTypeOf(String(property['type'] ?? 'text')),
          evidence: evidenceOf(property['evidence'], columnName),
        },
        columnName,
        propertyId,
      })
    }
    if (plan.properties.length === 0) {
      result.skipped.push({ item: plan.draftId, reason: '实体无可映射属性，已跳过' })
      continue
    }
    // 主键属性使用本体标识，映射必须指向真实列，并保持复合键顺序。
    const primaryKeyColumns = plan.entityTypeInput.primaryKeyProperties.map(name => {
      const column = plan.properties.find(item => item.propertyInput.name === name)?.columnName
      if (!column) throw new Error('ontology-materialize-ref-broken')
      return column
    })
    plan.entityMappingInput = { ...plan.entityMappingInput, primaryKeyColumns }
  }

  // ── 关系：跳过悬空引用（joinEvidence 无目标表）；JOIN 模板单跳、全列等式 ──
  const relDrafts = Array.isArray(draft['relationshipTypes']) ? draft['relationshipTypes'] as Record<string, unknown>[] : []
  interface RelPlan {
    draftId: string
    relTypeInput: RelationshipTypeInput
    relTypeId: string
    relMappingInput: RelationshipMappingInput
    relMappingId: string
    sourcePlan: EntityPlan
    targetPlan: EntityPlan
    joinKeys: { sourceColumn: string; targetColumn: string }[]
    sourceTable: string
    targetTable: string
  }
  const relPlans: RelPlan[] = []
  for (const relation of relDrafts) {
    const draftId = String(relation['relationshipTypeId'] ?? relation['name'] ?? '')
    const join = (relation['joinEvidence'] ?? relation['evidence']) as Record<string, unknown> | undefined
    const fromColumns = join && Array.isArray(join['fromColumns']) ? join['fromColumns'] as string[] : []
    const toColumns = join && Array.isArray(join['toColumns']) ? join['toColumns'] as string[] : []
    const targetTable = join && typeof join['toTable'] === 'string' ? join['toTable'] : undefined
    if (fromColumns.length === 0 || fromColumns.length !== toColumns.length
      || toColumns.some((c) => c === '<no table>')) {
      result.skipped.push({ item: draftId, reason: '悬空引用或 JOIN 键不成对（源库无目标表），已跳过' })
      result.relationshipDecisions.push({ item: draftId, status: 'skipped', reason: '悬空引用或 JOIN 键不成对（源库无目标表）' })
      continue
    }
    const sourcePlan = entityPlans.find((p) => p.draftId === relation['fromEntityTypeId'])
    const targetPlan = entityPlans.find((p) => p.draftId === relation['toEntityTypeId'])
    if (!sourcePlan || !targetPlan) {
      result.skipped.push({ item: draftId, reason: '端点实体被跳过（无主键/无属性/无物理表），关系随之跳过' })
      result.relationshipDecisions.push({ item: draftId, status: 'skipped', reason: '端点实体被跳过（无主键/无属性/无物理表）' })
      continue
    }
    const cardinalityRaw = String(relation['cardinality'] ?? 'N:M')
    const cardinality = cardinalityRaw === '1:1' || cardinalityRaw === '1:N' || cardinalityRaw === 'N:1' ? cardinalityRaw : 'N:M'
    const snake = snakeCase(draftId)
    // 关联列是**物理列名**（MySQL 零售库是 memberId/orderId 这种 camelCase）：
    // 合法标识符原样保留，只有非法字符才转 snake_case。此前一律 snakeCase 会把
    // ON orders.member_id = members.id 写成不存在的列，关系映射与探针全挂。
    const joinColumn = (raw: string): string => /^[a-z0-9_$]{1,64}$/iu.test(raw) ? raw : snakeCase(raw)
    const joinKeys = fromColumns.map((sourceColumn, index) => ({
      sourceColumn: joinColumn(sourceColumn),
      targetColumn: joinColumn(toColumns[index] ?? ''),
    }))
    const onClause = joinKeys
      .map((k) => `{source}.${k.sourceColumn} = ${targetPlan.entityMappingInput.tableName}.${k.targetColumn}`)
      .join(' AND ')
    relPlans.push({
      draftId,
      relTypeInput: {
        name: snake,
        sourceEntityTypeId: sourcePlan.entityId,
        targetEntityTypeId: targetPlan.entityId,
        direction: 'directed',
        cardinality,
        description: typeof relation['name'] === 'string' ? relation['name'] : undefined,
        evidence: evidenceOf(relation['evidence'], sourcePlan.entityMappingInput.tableName),
      },
      relTypeId: `rel_${snake}`,
      relMappingInput: {
        relationshipTypeId: `rel_${snake}`,
        sourceEntityMappingId: sourcePlan.mappingId,
        targetEntityMappingId: targetPlan.mappingId,
        joinTemplate: `JOIN ${targetPlan.entityMappingInput.tableName} ON ${onClause}`,
        joinKeys,
        evidence: evidenceOf(relation['evidence'], sourcePlan.entityMappingInput.tableName),
      },
      relMappingId: `rmap_${snake}`,
      sourcePlan,
      targetPlan,
      joinKeys,
      sourceTable: sourcePlan.entityMappingInput.tableName,
      targetTable: targetPlan.entityMappingInput.tableName,
    })
  }

  // ── 关系校验率探针（真实数据面；探针失败 = 记录原因并跳过，不编数字）──
  // 语句与口径集中在 rate-metrics.ts：旧实现在 LEFT JOIN 后直接 COUNT(*)，把连接
  // 后的全部行当成「未匹配」，matchRate 恒为 0，20 条关系候选被 100% 静默跳过
  // （ADR-0010 §2.9 实测）。
  //
  // 阈值按连接解析（主用户 2026-11-24 决策点 1 选 B）：只有 minSampleRows 可由
  // 连接 config 的 ontologyRateThresholds.minSampleRows 覆盖（1..20 整数），
  // 匹配率/唯一性/空值率与端点规则不在可覆盖范围内；配置违规直接失败（fail closed），
  // 不静默回落到默认值——否则「以为门槛已调」比报错更危险。阈值在物化开头解析
  // （result.thresholds），此处只使用，不重复解析。
  const thresholds = result.thresholds
  const rates = new Map<string, { keyUniqueness: number; nullRate: number; matchRate: number }>()
  for (const rel of relPlans) {
    // 方言来自连接类型：MySQL/SQLite 没有 PG 的 FILTER 与行构造去重（W3 通用性）。
    const statements = buildRateStatements(rel.sourceTable, rel.targetTable, rel.joinKeys, dialectOfConnection(connection.type))
    const outcomes = {
      source: await probe(statements.sourceSql),
      target: await probe(statements.targetSql),
      match: await probe(statements.matchSql),
      coverage: await probe(statements.coverageSql),
    }
    // R13：每次探针都计入执行 / 跳过 / 失败——三者不能混成同一个「未验证」。
    const failed: { kind: string; code: string }[] = []
    for (const outcome of Object.values(outcomes)) {
      if (outcome.status === 'ok') result.probe.executed += 1
      else if (outcome.status === 'skipped') result.probe.skipped += 1
      else {
        result.probe.failed += 1
        failed.push({ kind: outcome.kind, code: outcome.code })
        const key = `${outcome.kind}:${outcome.code}`
        result.probe.failedKinds[key] = (result.probe.failedKinds[key] ?? 0) + 1
      }
    }
    const rowOf = (outcome: RateProbeOutcome): Record<string, unknown> | null =>
      outcome.status === 'ok' ? outcome.row : null
    const metrics = computeRateMetrics({
      source: rowOf(outcomes.source),
      target: rowOf(outcomes.target),
      match: rowOf(outcomes.match),
      coverage: rowOf(outcomes.coverage),
    })
    if (!metrics) {
      // 未执行（数据面不可达）与执行失败（超时/断连/语句被拒）必须分开说明，
      // 否则「没跑」会被读成「跑了但没证据」。
      const notExecuted = Object.values(outcomes).find((outcome) => outcome.status === 'skipped')
      const reason = notExecuted && notExecuted.status === 'skipped'
        ? `[probe-not-executed] 数据面连接校验失败（${notExecuted.reason}），探针未执行，关系未校验`
        : `[probe-failed:${[...new Set(failed.map((entry) => `${entry.kind}:${entry.code}`))].join(',')}] 数据面探针执行失败，无法取得校验率，已跳过`
      result.skipped.push({ item: rel.draftId, reason })
      result.relationshipDecisions.push({ item: rel.draftId, status: 'unverified', reason })
      continue
    }
    const decision = classifyRelationship(metrics, thresholds, DEFAULT_SPARSE_REFERENCE_POLICY)
    // Owner 已确认（面板「确认可选/确认存在」）：needs_review / unverified 可以在
    // Owner 明确负责的前提下发布；rejected 是数据硬否证，不因确认而放行。
    const ownerConfirmed = relDrafts.some(entry =>
      String(entry['relationshipTypeId'] ?? entry['name'] ?? '') === rel.draftId && entry['ownerConfirmed'] === true)
    const effective = decision.status !== 'accepted' && ownerConfirmed && decision.status !== 'rejected'
      ? { status: 'accepted' as const, reason: `Owner 已确认（原判定：${decision.reason}）` }
      : decision
    if (effective.status !== 'accepted') {
      // needs_review / unverified / rejected 一律不自动发布（规范 §7），但必须带
      // 状态与原因出现在发布结果里，不得静默丢弃。
      result.skipped.push({ item: rel.draftId, reason: `[${decision.status}] ${decision.reason}` })
      result.relationshipDecisions.push({
        item: rel.draftId,
        status: decision.status,
        reason: decision.reason,
        detail: { metrics },
      })
      continue
    }
    result.relationshipDecisions.push({
      item: rel.draftId,
      status: 'accepted',
      reason: effective.reason,
      detail: { metrics, ...(ownerConfirmed && decision.status !== 'accepted' ? { ownerConfirmed: true } : {}) },
    })
    rates.set(rel.relMappingId, {
      keyUniqueness: metrics.keyUniqueness,
      nullRate: metrics.nullRate,
      matchRate: metrics.matchRate,
    })
  }

  // ── 指标：公式只接受受控白名单 COUNT(*) / SUM(属性名)；WHERE/FROM 形态跳过 ──
  const metricDrafts = Array.isArray(draft['metrics']) ? draft['metrics'] as Record<string, unknown>[] : []
  for (const metric of metricDrafts) {
    const draftId = String(metric['metricId'] ?? metric['name'] ?? '')
    const expression = String(metric['expression'] ?? '')
    const entityName = String(metric['entity'] ?? '')
    const plan = entityPlans.find((p) => p.draftId === entityName)
    if (!plan) {
      result.skipped.push({ item: draftId, reason: `基准实体 ${entityName} 被跳过，指标随之跳过` })
      continue
    }
    // SUM(table.col) → SUM(col)；COUNT(*) 原样。其余（带 WHERE/FROM）不发布。
    const sumMatch = /^SUM\s*\(\s*[a-zA-Z0-9_.]+\s*\)$/iu.exec(expression.trim())
    const countMatch = /^COUNT\s*\(\s*\*\s*\)$/iu.exec(expression.trim())
    if (!sumMatch && !countMatch) {
      result.skipped.push({ item: draftId, reason: `公式非受控形态（仅 COUNT(*) / SUM(属性)），已跳过：${expression}` })
      continue
    }
    let formula = expression.trim()
    if (sumMatch) {
      const ref = expression.trim().slice(4, -1).trim()
      const column = ref.includes('.') ? ref.split('.').pop()!.trim() : ref
      const property = plan.properties.find((p) => p.columnName.toLowerCase() === column.toLowerCase())
      if (!property) {
        result.skipped.push({ item: draftId, reason: `公式引用列 ${column} 无对应已物化属性，已跳过` })
        continue
      }
      formula = `SUM(${property.propertyInput.name})`
    }
    const snake = snakeCase(draftId)
    result.metricIds.push(`met_${snake}`)
    result.metrics.push({
      name: snake,
      displayName: typeof metric['name'] === 'string' && metric['name'] !== '' ? metric['name'] : draftId,
      description: expression,
      baseEntityTypeId: plan.entityId,
      formula,
      evidence: evidenceOf(metric['evidence'], plan.entityMappingInput.tableName),
    })
  }

  // ── 组装 ──
  // 关联键策略：草案对象间的引用一律用本物化器生成的确定性本地键（ent_/map_/
  // rel_ 前缀），create* 会把这些引用转译为服务层生成的真实 id——转译发生在
  // publishOntologyFromDraft 的创建循环里（按本地键查返回 view），不在本函数。
  for (const plan of entityPlans) {
    if (plan.properties.length === 0) continue
    result.entityTypeIds.push(plan.entityId)
    result.entityTypes.push(plan.entityTypeInput)
    for (const property of plan.properties) {
      result.properties.push({ ...property.propertyInput, entityTypeId: plan.entityId })
    }
    result.entityMappings.push(plan.entityMappingInput)
    for (const property of plan.properties) {
      result.propertyMappings.push({
        entityMappingId: plan.mappingId,
        propertyId: property.propertyId,
        columnName: property.columnName,
        // 属性映射继承属性的证据（validated 校验要求非空）。
        evidence: property.propertyInput.evidence,
      })
    }
  }
  for (const rel of relPlans) {
    const rate = rates.get(rel.relMappingId)
    if (!rate) continue
    result.relationshipTypeIds.push(rel.relTypeId)
    result.relationshipTypes.push(rel.relTypeInput)
    result.relationshipMappings.push({ ...rel.relMappingInput, ...rate })
  }

  // 逐项决定（预演口径）：以最终落库结果为准——实体计划里有属性才发布，
  // 关系拿到校验率才发布；其余一律带 skipped 的原因出现，不静默消失。
  const publishedEntities = new Set(entityPlans
    .filter(plan => plan.properties.length > 0)
    .map(plan => plan.draftId))
  for (const entity of drafts) {
    const draftId = String(entity['entityTypeId'] ?? entity['name'] ?? '')
    if (draftId === '') continue
    if (publishedEntities.has(draftId)) {
      const plan = entityPlans.find(item => item.draftId === draftId)!
      result.entityDecisions.push({
        item: draftId,
        status: 'accepted',
        reason: `实体可发布：表 ${plan.entityMappingInput.tableName} · 主键 ${plan.entityMappingInput.primaryKeyColumns.join('+') || '—'} · ${plan.properties.length} 个属性`,
        detail: { table: plan.entityMappingInput.tableName, primaryKey: plan.entityMappingInput.primaryKeyColumns },
      })
      continue
    }
    const skip = result.skipped.find(entry => entry.item === draftId)
    result.entityDecisions.push({
      item: draftId,
      status: 'skipped',
      reason: skip?.reason ?? '未被物化（原因未记录）',
    })
  }
  const publishedRelations = new Set(result.relationshipTypeIds)
  for (const rel of relPlans) {
    if (!publishedRelations.has(rel.relTypeId)) continue
    const decided = result.relationshipDecisions.find(entry => entry.item === rel.draftId)
    if (decided === undefined) {
      result.relationshipDecisions.push({ item: rel.draftId, status: 'accepted', reason: '关系已发布' })
    }
  }
  return result
}
