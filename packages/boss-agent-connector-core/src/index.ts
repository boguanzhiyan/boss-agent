/**
 * Boss Agent 统一连接器核心（EIP 首期，P1）。
 *
 * 职责边界：
 * - 定义 ConnectorAdapter 统一接口、Connector Registry、SchemaSnapshot 与
 *   ControlledQueryPlan 契约；
 * - 本包不实现任何协议：具体连接由各 adapter 包提供（connector-http /
 *   connector-sqlite / connector-mysql），行为与测试保持原样，由 Registry 收编注册。
 * - 本包属于 Boss Agent 企业能力层，禁止引用 Agent/Harness 运行时类型；
 *   执行上下文仅依赖调用方传入的 CallerContext 形状（结构化最小契约）。
 */

/** 连接器类型。P8 扩展：postgresql / erp / openapi / mcp。 */
export type ConnectorKind = 'mysql' | 'postgres' | 'http' | 'sqlite'

/** 连接器错误分类（与 @boss-agent/connector-http ConnectorErrorKind 同口径）。 */
export type ConnectorErrorKind =
  | 'timeout'
  | 'upstream-4xx'
  | 'upstream-5xx'
  | 'bad-response'
  | 'network'
  | 'deadline-exceeded'
  | 'cancelled'
  | 'configuration'

/** 连接测试健康报告：只报告 up/down 与耗时，不返回业务内容（对齐 checkHealth 范式）。 */
export interface HealthReport {
  readonly status: 'up' | 'down'
  readonly httpStatus?: number | null
  readonly durationMs: number
  /** down 时的分类原因（ConnectorErrorKind 或 'auth-denied'）。 */
  readonly reason?: ConnectorErrorKind | 'auth-denied'
  /**
   * 细粒度错误码（如 postgres-private-host-denied / postgres-host-not-allowlisted），
   * 供接入面 classifiedMessage 生成可操作修复建议；探活分类 kind 不够定位时携带。
   */
  readonly reasonCode?: string
}

/**
 * 结构发现的覆盖度（R14）。
 *
 * information_schema / pg_catalog 只返回当前账号**有权限看到**的对象，因此
 * 「发现到 N 张表」不等于「库里有 N 张表」。adapter 必须把「是否看得全」作为
 * 显式结论回传，接入面才能披露覆盖范围，而不是让权限不足伪装成「库里就这些表」。
 */
export interface SchemaCoverage {
  /** true = 本次发现覆盖了库内全部对象；false = 已知有对象未被发现。 */
  readonly complete: boolean
  /** 本次实际发现的对象数（表数）。 */
  readonly discovered: number
  /** 库内实际对象数；权限不足以判定时为 null。 */
  readonly total: number | null
  /** 人类可读结论（complete=true 时说明覆盖完整；否则说明缺了多少、为什么）。 */
  readonly detail: string
  /** 判定来源（如 postgres-pg-class / mysql-show-grants），便于事后复核口径。 */
  readonly source: string
}

/** 数据源结构快照（P2 mysql adapter 产出；存储与差异比较由 owner-web 控制面负责）。 */
export interface SchemaSnapshot {
  readonly connectorKind: ConnectorKind
  /** 数据库/命名空间标识（mysql 为 schema 名；sqlite 为文件路径；http 为 baseUrl）。 */
  readonly sourceId: string
  readonly capturedAt: string
  readonly tables: readonly SchemaTable[]
  /** 覆盖度结论（R14）；旧快照/不支持判定的来源可缺省，缺省即视为覆盖未知。 */
  readonly coverage?: SchemaCoverage
}

export interface SchemaTable {
  readonly name: string
  readonly columns: readonly SchemaColumn[]
  readonly primaryKey: readonly string[]
  /** 外键：物理关联证据，供 Ontology 关系候选的 evidence 使用。 */
  readonly foreignKeys: readonly SchemaForeignKey[]
  readonly indexes: readonly string[]
  /**
   * 声明 UNIQUE 约束的列组（不含主键）。W3 通用性要求：真实业务库常用业务键
   * （orderNo / memberNo）做外键目标，而它们是 UNIQUE 而不是主键。可选字段：
   * 快照来源没有这项证据时（旧快照、手工归一化快照）视为「无 UNIQUE 目标」。
   */
  readonly uniqueKeys?: readonly (readonly string[])[]
}

export interface SchemaColumn {
  readonly name: string
  readonly dataType: string
  readonly nullable: boolean
  readonly autoIncrement?: boolean
  readonly enumValues?: readonly string[]
  readonly defaultValue?: string | null
}

export interface SchemaForeignKey {
  readonly name: string
  readonly columns: readonly string[]
  readonly referencedTable: string
  readonly referencedColumns: readonly string[]
}

/**
 * 受控查询计划：唯一合法的 adapter 执行输入。
 *
 * 约束（安全边界，adapter 必须强制执行）：
 * - 语句由查询计划模板化生成（计划校验层负责），adapter 拒绝自由 SQL 文本；
 * - 仅参数化谓词 + LIMIT + 超时；行数硬上限对齐 executeSqliteReadonly 口径；
 * - 执行结果必须可溯源。
 */
export interface ControlledQueryPlan {
  /** 模板化 SELECT 语句（已含 JOIN；谓词以 `?` 占位）。 */
  readonly statement: string
  readonly params: readonly QueryParam[]
  readonly maxRows: number
  readonly timeoutMs: number
  /**
   * 查询绑定的已发布 Ontology 版本号（EIP P3 契约，随 provenance 落审计）。
   * Planner 必须填（数据面取证"查询引用了已发布版本"）；直接调 adapter 的
   * 低层测试可省略——但走 Semantic Query 执行链时缺失即校验失败（P4）。
   */
  readonly ontologyVersion?: number
}

export type QueryParam = null | number | bigint | string | boolean

export interface QueryResult {
  readonly rows: readonly Record<string, unknown>[]
  readonly durationMs: number
  readonly truncated: boolean
}

export interface ConnectorCaller {
  /** 结构化最小调用主体契约：tenant + subject，由治理层现判后传入。 */
  readonly tenant: string
  readonly subject: string
}

/** 统一连接器接口。每个 kind 一个 adapter 实例，由 Registry 注册。 */
export interface ConnectorAdapter {
  readonly kind: ConnectorKind
  /** 连接可用性测试（不带业务数据）。 */
  testConnection(config: Readonly<Record<string, unknown>>, credential: string | null): Promise<HealthReport>
  /** 结构发现；不支持发现的 kind（http）返回 undefined。 */
  discoverSchema?(config: Readonly<Record<string, unknown>>, credential: string | null): Promise<SchemaSnapshot>
  /** 受控查询执行：仅接受 ControlledQueryPlan，拒绝自由文本调用。 */
  executeQuery(plan: ControlledQueryPlan, caller: ConnectorCaller): Promise<QueryResult>
}

/** ConnectorAdapter 之上的只读视图：Registry 不暴露注册通道给查询侧。 */
export interface ConnectorRegistryReader {
  readonly kinds: readonly ConnectorKind[]
  adapter(kind: ConnectorKind): ConnectorAdapter | undefined
}

/**
 * 连接器注册表：装配期收编 adapter；查询侧只读。
 * 重复注册同 kind 即抛错——防止装配错误静默覆盖（fail-loud）。
 */
export class ConnectorRegistry implements ConnectorRegistryReader {
  private readonly adapters = new Map<ConnectorKind, ConnectorAdapter>()

  register(adapter: ConnectorAdapter): void {
    if (this.adapters.has(adapter.kind)) {
      throw new Error(`connector-kind-already-registered:${adapter.kind}`)
    }
    this.adapters.set(adapter.kind, adapter)
  }

  get kinds(): readonly ConnectorKind[] {
    return [...this.adapters.keys()]
  }

  adapter(kind: ConnectorKind): ConnectorAdapter | undefined {
    return this.adapters.get(kind)
  }

  /** 收编后冻结：冻结后 register 抛错，供装配完成后的不变量断言。 */
  freeze(): void {
    this.register = (adapter: ConnectorAdapter) => {
      throw new Error(`connector-registry-frozen:${adapter.kind}`)
    }
  }
}

/** 统一连接器错误：kind/retriable 与 connector-http 的 ConnectorError 对齐。 */
export class ConnectorQueryError extends Error {
  readonly kind: ConnectorErrorKind
  readonly retriable: boolean

  constructor(kind: ConnectorErrorKind, message: string) {
    super(message)
    this.name = 'ConnectorQueryError'
    this.kind = kind
    this.retriable = kind === 'timeout' || kind === 'network' || kind === 'deadline-exceeded'
  }
}

export { createSqliteAdapter, type SqliteAdapterOptions } from './adapters/sqlite.js'
export { createHttpAdapter, createHttpDocumentFetcher, type HttpAdapterOptions } from './adapters/http.js'
