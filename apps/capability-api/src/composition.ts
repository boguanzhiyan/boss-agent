import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { HttpClient } from '@boss-agent/connector-http'
import { ConnectorRegistry } from '@boss-agent/connector-core'
import { createMysqlAdapter } from '@boss-agent/connector-mysql'
import { createPostgresAdapter } from '@boss-agent/connector-postgres'
import { CallerContextRegistry } from '@boss-agent/identity'
import { GovernanceService } from '@boss-agent/governance'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { OntologyService, bindContextResolver as bindOntologyContextResolver } from '@boss-agent/ontology'
import {
  bindContextResolver,
  ErpInventoryConnector,
  InventoryService,
} from '@boss-agent/domain-supply-chain'
import { KnowledgeService, KnowledgeFilesService, KnowledgeWorker, RebuildIndexService, OpenAiCompatibleEmbeddingProvider, DoubaoMultimodalEmbeddingProvider, SpaceService } from '@boss-agent/knowledge'
import { initKnowledgeContextResolver } from './knowledge-routes.js'
import { composeSemanticQueryService, type SemanticQueryService } from './semantic-query-routes.js'
import { createLazySemanticConnectionPreparer, semanticCredentialEnvFromProcess } from './semantic-credential.js'
import { CapabilityAuditSink, newCallId } from './audit-sink.js'
import type { CapabilityServerDeps } from './pipeline.js'
import type { ResolvedConfig } from './config.js'
import { buildWorkflowRuntime, type WorkflowRuntime } from './workflow-runtime.js'
import { buildDebugWorkflowRuntime, type DebugWorkflowRuntime } from './debug-workflow-runtime.js'
import { setAdminRoutingEnabled } from './admin-routes.js'
import { AdminStore } from './admin-store.js'
import type { AdminHandlerDeps } from './admin-handler.js'
import { buildRouteCatalog } from './capability-catalog.js'
import { buildConfigSnapshot } from './config-snapshot.js'
import { buildBusinessPreconditions } from './business-preconditions.js'
import { AdminInfraProbeImpl } from './admin-health.js'
import { AlertCollector } from './admin-alerts.js'
import type { ExternalCaller } from '@boss-agent/workflow'

function debugStubCaller(): ExternalCaller {
  // linear/diamond 预设的确定性只读桩（无外部系统）
  return {
    async call(input) {
      return { httpStatus: 200, effect: 'succeeded', externalRef: `debug:${input.callId.slice(-6)}` }
    },
  }
}

export interface CompositionResult {
  readonly deps: CapabilityServerDeps
  readonly auditSink: CapabilityAuditSink
  readonly workflow: WorkflowRuntime
  /** K1 知识库领域服务（同 storage；装配期即含 0009 迁移）。 */
  readonly knowledge: KnowledgeService
  /**
   * K2 异步导入服务与进程内 Worker（v0.2 §五）。Worker 常驻同进程（单并发
   * tick，SQLite 单写锁现实约束）；close() 时优雅停止并等在途 tick。
   */
  readonly knowledgeFiles: KnowledgeFilesService
  /** W4 阶段 2：知识空间服务（HTTP spaces/members 端点）。 */
  readonly knowledgeSpaces: SpaceService
  readonly knowledgeWorker: KnowledgeWorker
  /**
   * EIP P4 语义查询服务（Ontology 驱动受控查询计划）。装配受控连接清单为空时
   * 为 null（语义路由不注册——404 与知识库同语义；首期连接经装配注入）。
   */
  readonly semanticQuery: SemanticQueryService | null
  /** 仅 development + BOSS_AGENT_DEBUG_WORKFLOWS=on 装配；否则为 null（调试路由不注册）。 */
  readonly debugWorkflow: DebugWorkflowRuntime | null
  /**
   * 阶段六：管理面处理器。仅 development + BOSS_AGENT_ADMIN_API=on 装配；
   * 否则 undefined（管理路由不注册，请求落 404 分支）。
   */
  readonly admin?: AdminHandlerDeps
  /**
   * 阶段六 T7：告警收集器（app 层单例）。主管线 audit catch 点、管理面
   * ADMIN_READ fail-open 点、健康 L3 判定与同进程 Worker 共用这一个实例；
   * 与管理面开关无关——主管线审计失败信号不应随管理面关闭而消失。
   */
  readonly alerts: AlertCollector
  close(): void
}

/**
 * 纯装配（不监听端口）：测试与 server 共用。
 * migrationsDir 由入口按安装布局计算并传入，避免应用层猜测路径。
 */
export function composeCapability(config: ResolvedConfig, migrationsDir: string): CompositionResult {
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: config.jwtIssuer,
    audience: config.jwtAudience,
    keys: config.jwtKeys,
  })

  const http = new HttpClient({
    connector: 'inventory-erp',
    baseUrl: config.connector.baseUrl,
    apiKey: config.connector.apiKey,
    timeoutMs: config.connector.timeoutMs,
    maxRetries: config.connector.maxRetries,
    totalDeadlineMs: config.connector.totalDeadlineMs,
  })
  const erpConnector = new ErpInventoryConnector(http)
  const inventory = new InventoryService(erpConnector)
  // D-4：业务前提校验登记表（装配期唯一开关；缺登记的写步骤进入派发路径即拒）
  const businessPreconditions = buildBusinessPreconditions(erpConnector)

  const registry = new CallerContextRegistry()
  const resolverToken = bindContextResolver(registry)

  // skeleton-acceptance：只接受 trusted-entry；development 不限制（仅本地联调）。
  const governance = new GovernanceService(
    config.mode === 'skeleton-acceptance' ? { allowedSources: ['trusted-entry'] } : {},
  )

  const storage = BossAgentStorage.open(config.auditDbPath)
  storage.runMigrations(loadMigrations(migrationsDir))
  const auditSink = new CapabilityAuditSink(storage)
  // W3：embedding 可选装配——四项 env 全配才启用向量通道（模型/维度记入文档行；
  // 变更触发全量重建）。未配置时 queryEmbedder 为 undefined，检索只走 FTS 关键词。
  // K2-EVAL-02 任务 1：BOSS_AGENT_EMBEDDING_PROVIDER 选择实现（缺省 openai-compatible）。
  const embeddingProvider = config.embedding
    ? config.embedding.provider === 'doubao-multimodal'
      ? new DoubaoMultimodalEmbeddingProvider({
          baseUrl: config.embedding.baseUrl,
          apiKey: config.embedding.apiKey,
          model: config.embedding.model,
          dimensions: config.embedding.dimensions,
          timeoutMs: config.embedding.timeoutMs,
        })
      : new OpenAiCompatibleEmbeddingProvider({
          baseUrl: config.embedding.baseUrl,
          apiKey: config.embedding.apiKey,
          model: config.embedding.model,
          dimensions: config.embedding.dimensions,
          timeoutMs: config.embedding.timeoutMs,
        })
    : undefined
  // W4 阶段 1（L2 审计五件套）：领域审计钩子桥接到 CapabilityAuditSink——
  // space.created / space.member.changed 由 SpaceService 在事务内发射（写失败
  // →回滚→操作不生效，fail-closed）；search.denied-space 由 get/listJobs 的
  // 空间边界拒绝点发射（越权测试验收用）；asset.ingested 由 ingestAsync /
  // sync ingest 在业务事务内发射（批复方案 A：业务与审计原子一致，写失败
  // →整体回滚→业务零行）；asset.process_failed 由 Worker 写（下方
  // onJobSettled，审计故障不拖垮 Worker 的既有取舍）——分工见 audit-sink。
  const knowledgeAuditHook = {
    spaceCreated: (input: { spaceId: string; tenant: string; name: string; subject: string }) =>
      auditSink.knowledgeSpaceCreated(input),
    spaceDeleted: (input: { spaceId: string; tenant: string; name: string | null; subject: string; deletedDocuments: number }) =>
      auditSink.knowledgeSpaceDeleted(input),
    spaceMemberChanged: (input: { spaceId: string; tenant: string; subject: string; targetSubject: string; role: 'reader' | 'writer' | null }) =>
      auditSink.knowledgeSpaceMemberChanged(input),
    searchDeniedSpace: (input: { tenant: string; subject: string; documentId: string; spaceId: string }) =>
      auditSink.knowledgeSearchDeniedSpace(input),
    assetIngested: (input: { tenant: string; subject: string; documentId: string; version: number; jobId: string | null; reused: boolean }) =>
      auditSink.knowledgeAssetIngested(input),
  }
  const knowledge = new KnowledgeService({
    storage,
    audit: knowledgeAuditHook,
    // K2-EVAL-02 任务 3：向量通道相关性门槛（BOSS_AGENT_EMBEDDING_VECTOR_MIN_SCORE，
    // 缺省 0 = 不过滤；仅作用于向量-only 命中，FTS/rrf 佐证命中不受影响）。
    vectorMinScore: config.embedding?.vectorMinScore,
    // 查询向量化：provider 可用时闭包化；embedding 外呼失败返回 null → 服务内
    // 降级关键词（vectorDegraded=true，fail-open），权限过滤不受影响（fail-closed）。
    queryEmbedder: embeddingProvider
      ? async (q) => {
          const [vec] = await embeddingProvider.embed([q])
          return vec ?? null
        }
      : undefined,
  })
  // K2：异步导入服务 + 进程内 KnowledgeWorker（租约轮询；处理失败经 Worker
  // 回调写 knowledge.asset.process_failed 审计——授权在 HTTP 边界，事实在 Worker）。
  const knowledgeFiles = new KnowledgeFilesService({ storage, embedding: embeddingProvider, audit: knowledgeAuditHook })
  // W4 阶段 2：知识空间服务（HTTP spaces/members 端点的领域层）。space.created /
  // space.member.changed 审计在事务内发射（同上钩子桥接，fail-closed）。
  const knowledgeSpaces = new SpaceService({ storage, audit: knowledgeAuditHook })
  const knowledgeWorker = new KnowledgeWorker({
    files: knowledgeFiles,
    intervalMs: Number(process.env.BOSS_AGENT_KNOWLEDGE_WORKER_INTERVAL_MS ?? '1000'),
    onJobSettled: (result) => {
      if (result.outcome !== 'failed') return
      try {
        auditSink.knowledgeAssetProcessFailed({
          jobId: result.jobId,
          documentId: result.documentId,
          failureCode: result.failureCode ?? 'kb-parse-failed',
          durationMs: result.durationMs,
        })
      } catch {
        // 审计面故障不拖垮 Worker（job 行已持久化 failure_code，重启后可对账重建）
        console.error(
          JSON.stringify({ at: new Date().toISOString(), event: 'knowledge-process-failed-audit-write-error', jobId: result.jobId }),
        )
      }
    },
  })
  knowledgeWorker.start()
  initKnowledgeContextResolver(registry)
  // W3：模型/维度变更 = 全量重建（v0.2 §五裁决）。启动时比对文档行 embedding 元数据
  // 与当前 provider，stale 文档重提 job 走既有 Worker 消化（幂等：在途文档跳过）。
  // 实例级配置变更（换模型/换维度）即可触发；同配置重启时 planned=0 无副作用。
  if (embeddingProvider) {
    const rebuild = new RebuildIndexService({ storage })
    const plan = rebuild.planRebuild(embeddingProvider)
    // W4 阶段 0（L1）：不可重建行必须明示（批复"重建失败不能静默跳过"的
    // 计划面——无 file_id 且无 chunks 的行不伪造成功）。
    if (plan.unrecoverable.length > 0) {
      console.error(
        JSON.stringify({
          at: new Date().toISOString(),
          event: 'knowledge-embedding-rebuild-unrecoverable',
          model: embeddingProvider.model,
          documentIds: plan.unrecoverable,
          hint: '这些文档既无原始文件又无 chunks，无法重建；需重新导入',
        }),
      )
    }
    if (plan.planned > 0) {
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          event: 'knowledge-embedding-rebuild-planned',
          model: embeddingProvider.model,
          dimensions: embeddingProvider.dimensions,
          planned: plan.planned,
          reparsePlanned: plan.reparsePlanned,
          reembedPlanned: plan.reembedPlanned,
          skipped: plan.skipped,
        }),
      )
    }
  }

  // EIP P4：语义查询装配。受控连接清单来自 env（BOSS_AGENT_SEMANTIC_CONNECTIONS，
  // 形如 "tenant:conn-id@mysql"；缺省为空 → 语义路由不注册）。Ontology 与
  // capability-api 共用同一业务库（0005 迁移已含 ontology 表——loadMigrations
  // 全量执行），ConnectorRegistry 装配期收编 mysql adapter 并冻结（查询侧只读）。
  const semanticQuery = composeSemanticQueryFromEnv(storage, registry)
  const workflow = buildWorkflowRuntime(storage)
  // 阶段六 T7：告警收集器（单例，与管理面开关无关）
  const alerts = new AlertCollector()
  // 调试运行时只在显式开关 + development 下构造；生产/skeleton 为 null（装配期不注册）
  //
  // 2.4 装配不变量（D-1）：与 I-17 的 admin mode 硬闸同型——`ResolvedConfig`
  // 是普通对象，装配层可能收到手工构造的配置（测试、未来别的装配入口）。
  // loadConfig 已保证 skeleton/production 下 debugWorkflows 解析为 false，
  // 此处再按 mode 硬闸一次，使"非 development 永不构造调试运行时（含 dev-token
  // 签发面）"成为装配层不变量，而不是只依赖上游解析正确。代价为零——它只可能
  // 把误开的配置关掉。生产环境出现开发身份即拒绝（2.4）。
  const debugAllowedByMode = config.mode === 'development'
  if (config.debugWorkflows && !debugAllowedByMode) {
    console.warn(
      JSON.stringify({
        at: new Date().toISOString(),
        event: 'debug-workflows-ignored-non-development',
        mode: config.mode,
        message: '非 development 模式忽略 debugWorkflows（调试运行时不构造）',
      }),
    )
  }
  const debugWorkflow = config.debugWorkflows && debugAllowedByMode
    ? buildDebugWorkflowRuntime(
        storage,
        workflow.workflowService,
        workflow.workflowService.repositories.reconciler,
        {
          issuer: config.jwtIssuer,
          audience: config.jwtAudience,
          secret: hs256Secret(config.jwtKeys),
          kid: firstHs256Kid(config.jwtKeys),
        },
        {
          // 阶段 E：与单工具管道同一个真实 HTTP 连接器（指向独立模拟 ERP）
          erp: erpConnector,
          stub: debugStubCaller(),
          // H3-3 段 5：mock 契约 lookup（结果回查，只读）。
          // uncertain 收敛自动化的前提；P43 负向保证 lookup 零写入。
          lookup: null,
          // 阶段 4：compute 注册表由正式装配持有（含通用业务场景 handler）
          computes: workflow.computes,
          // D-4：业务前提校验登记（与生产同一装配源）
          businessPreconditions,
          // H3-3 段 6：补偿绑定——本装配【不声明】compensation（生产与
          // skeleton 同款零绑定缺省；绑定启用 = 改此处代码 + 登记表 +
          // 独立提交 + 人类批复，无环境变量开关）。
        },
      )
    : null

  // 阶段六：管理面装配（T4）。
  //
  // 双层开关（Spec 03 §2.3/§8）：
  //   ① config.adminApiEnabled（development + BOSS_AGENT_ADMIN_API=on）
  //   ② admin-routes 模块级开关（缺省关；只有这里显式开才做形态匹配）
  // 两层都过才注入 admin handler。skeleton-acceptance / production 恒不注入，
  // 请求落 404 分支——生产环境是"路由不存在"而非"路由拒绝"（最小暴露）。
  //
  // **模式兜底不能只靠 config**：`ResolvedConfig` 是普通对象，装配层可能收到
  // 手工构造的配置（测试、未来别的装配入口）。`loadConfig` 已保证 skeleton/
  // production 下 adminApiEnabled 恒 false，此处再按 mode 硬闸一次，使"非
  // development 永不开管理面"成为装配层不变量，而不是只依赖上游解析正确。
  // 这一道闸的代价是零——它只可能把误开的配置关掉。
  const adminAllowedByMode = config.mode === 'development'
  const adminRequested = config.adminApiEnabled && adminAllowedByMode
  if (config.adminApiEnabled && !adminAllowedByMode) {
    console.warn(
      JSON.stringify({
        at: new Date().toISOString(),
        event: 'admin-api-ignored-non-development',
        mode: config.mode,
        message: '非 development 模式忽略 adminApiEnabled（管理路由不注册）',
      }),
    )
  }
  //
  // 装配失败不阻塞启动（BR18）：管理面是观测增强，不是业务前提。
  let adminHandler: AdminHandlerDeps | undefined
  if (adminRequested) {
    try {
      setAdminRoutingEnabled(true)
      // 探针：构造一次确认仓储可正常打开（列白名单 SQL 能被 SQLite 接受）。
      // 失败即回退为"管理面不装配"，不影响业务路由（BR18）。
      new AdminStore(storage)
      adminHandler = {
        provider,
        governance,
        audit: auditSink,
        newStore: () => new AdminStore(storage),
        // T5：能力与配置来源，装配期构造一次（不可变、无 I/O）。
        // 配置快照只回键名与解析状态，不含值/密钥（见 config-snapshot.ts 的字段分级）。
        capabilities: {
          ...buildRouteCatalog(config.debugWorkflows),
          config: buildConfigSnapshot(config),
          // D-4：业务前提校验登记状态（缺登记的写工具派发即拒——登记状态须可观测）
          businessPreconditions: [...businessPreconditions.keys()],
        },
        // T6：五级健康的基础设施面。L3/L4 探针是全局信号（worker_lease 表无
        // tenant 列、SELECT 1 无租户概念），与 AdminStore 的租户不变量显式分类；
        // L2 是本进程装配事实。L1 直接复用上面的配置快照。
        health: {
          infra: new AdminInfraProbeImpl(storage),
          components: [
            { name: 'storage', status: 'ok' },
            { name: 'governance', status: 'ok' },
            { name: 'provider', status: 'ok' },
            { name: 'admin-routes', status: 'ok', detail: '7 kinds registered' },
          ],
        },
        alerts,
      }
    } catch (error) {
      // 观测面装配失败绝不拖垮业务服务；只记日志，管理路径继续走 404。
      console.error(
        JSON.stringify({
          at: new Date().toISOString(),
          event: 'admin-assembly-failed',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      setAdminRoutingEnabled(false)
      adminHandler = undefined
    }
  }

  return {
    deps: { provider, governance, registry, resolverToken, inventory, audit: auditSink, alerts, storage },
    knowledge,
    knowledgeFiles,
    knowledgeSpaces,
    knowledgeWorker,
    semanticQuery,
    auditSink,
    workflow,
    debugWorkflow,
    admin: adminHandler,
    alerts,
    close: () => {
      // 优雅停 Worker：等在途 tick 结束（最多一个 job 的处理时长），再关审计
      void knowledgeWorker.stop().finally(() => auditSink.close())
    },
  }
}

/** 语义查询连接声明格式："<connectionId>@<kind>"（kind ∈ mysql|postgres|http|sqlite）。 */
const SEMANTIC_CONNECTION_PATTERN = /^([A-Za-z0-9:_-]{1,64})@(mysql|postgres|http|sqlite)$/

/**
 * 从 env 装配语义查询服务（EIP P4 首期收窄）：
 * - BOSS_AGENT_SEMANTIC_CONNECTIONS：逗号分隔连接清单（缺省空 = 服务不装配）；
 * - BOSS_AGENT_SEMANTIC_MYSQL_ALLOWED_HOSTS：mysql adapter 主机白名单（逗号分隔，必填）；
 * - BOSS_AGENT_SEMANTIC_POSTGRES_ALLOWED_HOSTS：postgres adapter 主机白名单（声明 postgres 时必填）；
 * - BOSS_AGENT_SEMANTIC_SCOPE_COLUMN：DataScope 下推列（缺省 'scope'）。
 * 连接凭证不在此处解析——SQL adapter 建池时经 CredentialVault 解引用（P5 接入流程）。
 */
function composeSemanticQueryFromEnv(
  storage: BossAgentStorage,
  registry: CallerContextRegistry,
): SemanticQueryService | null {
  const raw = (process.env['BOSS_AGENT_SEMANTIC_CONNECTIONS'] ?? '').trim()
  if (raw.length === 0) return null
  const connections: { connectionId: string; connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite' }[] = []
  for (const part of raw.split(',')) {
    const match = SEMANTIC_CONNECTION_PATTERN.exec(part.trim())
    if (!match) throw new Error(`semantic-connection-declaration-invalid:${part.trim()}`)
    connections.push({ connectionId: match[1]!, connectorKind: match[2] as 'mysql' | 'postgres' | 'http' | 'sqlite' })
  }
  if (connections.length !== 1) {
    // 首期收窄：单连接。多连接声明是装配错误（fail-loud），不静默取第一个。
    throw new Error('semantic-connections-multiple-declared')
  }

  const registry2 = new ConnectorRegistry()
  const declaredKinds = new Set(connections.map((c) => c.connectorKind))
  const allowPrivateHosts = process.env['BOSS_AGENT_SEMANTIC_ALLOW_PRIVATE_HOSTS'] === 'on'
  if (declaredKinds.has('mysql')) {
    const allowedHosts = (process.env['BOSS_AGENT_SEMANTIC_MYSQL_ALLOWED_HOSTS'] ?? '')
      .split(',').map((h) => h.trim()).filter((h) => h.length > 0)
    // P2 收窄延续：mysql adapter 空 allowlist 拒绝构造（MysqlAdapter 构造器也兜底）
    if (allowedHosts.length === 0) throw new Error('semantic-mysql-allowlist-empty')
    registry2.register(createMysqlAdapter({
      allowedHosts,
      allowPrivateHosts,
      queryTimeoutMs: 10_000,
      maxRows: 1_000,
    }))
  }
  if (declaredKinds.has('postgres')) {
    // E1：postgres adapter 与 mysql 同构——同白名单纪律、同 fail-closed。
    const allowedHosts = (process.env['BOSS_AGENT_SEMANTIC_POSTGRES_ALLOWED_HOSTS'] ?? '')
      .split(',').map((h) => h.trim()).filter((h) => h.length > 0)
    if (allowedHosts.length === 0) throw new Error('semantic-postgres-allowlist-empty')
    registry2.register(createPostgresAdapter({
      allowedHosts,
      allowPrivateHosts,
      queryTimeoutMs: 10_000,
      maxRows: 1_000,
    }))
  }
  registry2.freeze()

  const ontology = new OntologyService({ storage })
  // EIP P7：执行前连接预备（每调用现查 boss_agent_owner_connections.enabled + Vault 解引用
  // + SQL adapter 探活建池）。env 未配置凭证库/KMS 时 fail-loud（SQL 连接无预备则执行必失败）。
  let prepareConnection: ((connectionId: string, tenantId: string) => Promise<void>) | undefined
  if (declaredKinds.has('mysql') || declaredKinds.has('postgres')) {
    const semanticEnv = semanticCredentialEnvFromProcess()
    if (!semanticEnv) {
      throw new Error('semantic-credential-env-missing（BOSS_AGENT_SEMANTIC_CREDENTIAL_VAULT_DB/BOSS_AGENT_SEMANTIC_KMS_MODULE 缺省须指向 owner 数据凭证库与 KMS 模块）')
    }
    prepareConnection = createLazySemanticConnectionPreparer(storage, registry2, semanticEnv)
  }
  return composeSemanticQueryService({
    ontology,
    connectorRegistry: registry2,
    resolverToken: bindOntologyContextResolver(registry),
    scopeColumn: process.env['BOSS_AGENT_SEMANTIC_SCOPE_COLUMN'] ?? 'scope',
    connections,
    prepareConnection,
  })
}

/** 取第一个 HS256 密钥（dev-token 仅支持对称开发密钥；非对称时 dev-token 不装配）。 */
function hs256Secret(keys: ResolvedConfig['jwtKeys']): string {
  for (const spec of Object.values(keys)) {
    if (spec.alg === 'HS256' && 'secret' in spec && typeof spec.secret === 'string') return spec.secret
  }
  throw new Error('BOSS_AGENT_DEBUG_WORKFLOWS 需要 HS256 开发密钥用于 dev-token 签发')
}

function firstHs256Kid(keys: ResolvedConfig['jwtKeys']): string {
  const entry = Object.entries(keys).find(([, spec]) => spec.alg === 'HS256')
  return entry?.[0] ?? 'k1'
}
