/**
 * EIP P4 语义查询执行器。
 *
 * 职责（数据面，必须在 ALS 回调内被触达——调用方 capability-api 路由保证）：
 * - 经 ConnectorRegistryReader 取 adapter（唯一合法入口；不暴露 Registry 写通道）；
 * - 连接状态 fail-closed：adapter 未建立连接即拒（mysql-connection-not-established 透传）；
 * - **sensitivity 双处生效第二处**：即使 Planner 校验漏过（防御纵深假设），
 *   执行器按 SemanticPlan.maskedOutputColumns 抹除列——但首期 Planner 对
 *   sensitive/restricted 直接拒算，此处 maskedOutputColumns 常为空；
 *   该机制供 P6 字段策略"按角色脱敏"扩展（masked 列从治理层下发）；
 * - provenance：connectionId、ontologyVersion、callId 全部落结果（审计关联）。
 */
import type { ConnectorRegistryReader, QueryResult } from '@boss-agent/connector-core'
import type { SemanticPlan } from './planner.js'

export class SemanticExecuteError extends Error {
  constructor(
    readonly code:
      | 'semantic-adapter-missing'
      | 'semantic-execution-failed'
      | 'semantic-result-invalid',
    message: string,
  ) {
    super(message)
    this.name = 'SemanticExecuteError'
  }
}

export interface SemanticExecuteDeps {
  readonly registry: ConnectorRegistryReader
  readonly connectionId: string
  readonly connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite'
  /**
   * 强制点①判定后的调用主体（治理链已现判；连接器用它做审计分类与
   * 池键隔离，不参与授权——授权已在 capability-api 强制点①完成）。
   */
  readonly caller: { readonly tenant: string; readonly subject: string }
}

export interface SemanticQueryResult {
  readonly rows: readonly Record<string, unknown>[]
  readonly columns: readonly string[]
  readonly truncated: boolean
  readonly provenance: {
    readonly connectionId: string
    readonly connectorKind: string
    readonly ontologyVersion: number
    readonly relationshipMappingIds: readonly string[]
    readonly durationMs: number
    readonly maskedColumns: readonly string[]
  }
}

export async function executeSemanticPlan(
  deps: SemanticExecuteDeps,
  semanticPlan: SemanticPlan,
  maskedColumns: readonly string[] = [],
): Promise<SemanticQueryResult> {
  const adapter = deps.registry.adapter(deps.connectorKind)
  if (!adapter) {
    throw new SemanticExecuteError('semantic-adapter-missing', `连接器 ${deps.connectorKind} 未注册`)
  }
  let result: QueryResult
  try {
    // caller 为治理链判定后的主体（连接器侧仅审计/池分类，不再授权）。
    result = await adapter.executeQuery(semanticPlan.plan, { tenant: deps.caller.tenant, subject: deps.caller.subject })
  } catch (error) {
    // connector 错误分类透传（retriable/kind 由 ConnectorQueryError/MysqlConnectorError 承载）
    throw new SemanticExecuteError('semantic-execution-failed', error instanceof Error ? error.message : String(error))
  }
  const masked = [...new Set([...semanticPlan.maskedOutputColumns, ...maskedColumns])]
  const rows = masked.length > 0
    ? result.rows.map((row) => {
        const copy = { ...row }
        for (const column of masked) delete copy[column]
        return copy
      })
    : result.rows
  // 结果白名单：只回吐计划声明的输出列（防 adapter 返回额外列泄数据）
  const whitelist = new Set(semanticPlan.outputColumns)
  const filteredRows = rows.map((row) => {
    const out: Record<string, unknown> = {}
    for (const column of semanticPlan.outputColumns) {
      if (Object.hasOwn(row, column)) out[column] = row[column]
    }
    return Object.keys(row).every((key) => whitelist.has(key)) ? row : out
  })
  return {
    rows: filteredRows,
    columns: [...semanticPlan.outputColumns],
    truncated: result.truncated,
    provenance: {
      connectionId: deps.connectionId,
      connectorKind: deps.connectorKind,
      ontologyVersion: semanticPlan.plan.ontologyVersion!,
      relationshipMappingIds: [...semanticPlan.relationshipMappingIds],
      durationMs: result.durationMs,
      maskedColumns: masked,
    },
  }
}
