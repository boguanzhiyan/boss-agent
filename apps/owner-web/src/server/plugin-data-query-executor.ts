import { randomUUID } from 'node:crypto'
import type { OwnerPrincipal } from '@boss-agent/contracts'
import type { OwnerService } from '../domain/owner-service.js'
import type { OwnerSessionAdapter } from '../session/session-adapter.js'
import type { PluginDataExecutor } from '../server/plugin-management-service.js'
import {
  QUERY_AGGREGATES,
  QUERY_OPERATORS,
  StructuredQueryError,
  type StructuredQuery,
} from '../connections/structured-query.js'
import type { OwnerAnalysisExecutor } from '../analysis/ports.js'

/* ============================================================================
 * 插件数据网关执行注入（ADR-0011 补正项 4）
 * 业务域：插件中心数据网关；合并步骤：能力判定 → 资源/类型 fail-closed →
 * 连接校验 → 结构化查询解析 → executeQueryNative 受控链。
 * 成功返回：行级聚合结果（身份、范围、连接均由服务端派生）。
 * 失败返回：带 code 的 Error，由 dataAccess 统一映射为人话错误信封并审计。
 * ==========================================================================*/

/** 一期只放行只读行级聚合；write/destructive/其他资源一律拒绝（SEC-PLG-011 最小权限）。 */
function assertExecutableCapability(kind: string, resource: string): void {
  if (kind !== 'read') throw new PluginDataQueryError('plugin-capability-denied', '只有只读数据能力允许执行。')
  if (resource !== 'business-row') {
    throw new PluginDataQueryError(
      'plugin-capability-denied',
      `资源类型 ${resource} 的一期受控执行通道尚未开通。`,
    )
  }
}

function requiredQueryText(value: unknown, code: string, maxLength = 128): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) throw new PluginDataQueryError(code, '查询参数格式非法。')
  return value.trim()
}

const QUERY_ERROR_BY_CODE = new Set([
  'query-plan-denied', 'ontology-field-denied', 'field-operation-denied',
  'ontology-version-stale', 'validation-failed', 'data-scope-not-configured',
  'scope-mode-not-supported', 'scope-property-not-published',
])

export class PluginDataQueryError extends Error {
  constructor(
    readonly code: string,
    readonly queryMessage: string,
  ) {
    super(code)
    this.name = 'PluginDataQueryError'
  }
}

function isScalar(value: unknown): boolean {
  return value === null || typeof value === 'boolean' || typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * 把插件传来的 arguments 解析为受控 StructuredQuery。只接受闭合白名单字段；
 * 指标/过滤/排序逐项校验，最终由 executeQueryNative 内的 compileStructuredQuery
 * 对照已发布能力目录做二次闭合校验（未知字段、越权字段必拒）。
 */
export function parseStructuredQuery(input: unknown): StructuredQuery {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PluginDataQueryError('validation-failed', '查询参数必须是对象。')
  }
  const raw = input as Record<string, unknown>
  const allowed = new Set(['entity', 'metrics', 'groupBy', 'timeRange', 'filters', 'orderBy', 'limit', 'offset'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new PluginDataQueryError('query-plan-denied', `查询包含不支持的字段：${key}。`)
    }
  }
  const entity = requiredQueryText(raw.entity, 'ontology-field-denied')
  if (!Array.isArray(raw.metrics) || raw.metrics.length === 0 || raw.metrics.length > 20) {
    throw new PluginDataQueryError('validation-failed', '查询必须包含 1~20 个指标。')
  }
  const metrics = raw.metrics.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PluginDataQueryError('validation-failed', '指标格式非法。')
    }
    const metric = entry as Record<string, unknown>
    const field = requiredQueryText(metric.field, 'ontology-field-denied')
    if (typeof metric.aggregate !== 'string' || !(QUERY_AGGREGATES as readonly string[]).includes(metric.aggregate)) {
      throw new PluginDataQueryError('validation-failed', '聚合方式必须是 count/sum/avg/min/max 之一。')
    }
    return {
      field,
      aggregate: metric.aggregate as StructuredQuery['metrics'][number]['aggregate'],
      ...(metric.alias === undefined ? {} : { alias: requiredQueryText(metric.alias, 'validation-failed', 64) }),
    }
  })
  const limit = raw.limit
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new PluginDataQueryError('validation-failed', 'limit 必须是 1~1000 的整数。')
  }
  const groupBy = raw.groupBy === undefined ? [] : raw.groupBy
  if (!Array.isArray(groupBy) || groupBy.length > 10 || !groupBy.every(item => typeof item === 'string' && item.trim() !== '')) {
    throw new PluginDataQueryError('validation-failed', '分组字段格式非法。')
  }
  const filters = raw.filters === undefined ? [] : raw.filters
  if (!Array.isArray(filters) || filters.length > 50) {
    throw new PluginDataQueryError('validation-failed', '过滤条件数量超限。')
  }
  for (const entry of filters) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PluginDataQueryError('validation-failed', '过滤条件格式非法。')
    }
    const filter = entry as Record<string, unknown>
    requiredQueryText(filter.field, 'ontology-field-denied')
    if (typeof filter.operator !== 'string' || !(QUERY_OPERATORS as readonly string[]).includes(filter.operator)) {
      throw new PluginDataQueryError('validation-failed', '过滤操作符不在受控列表内。')
    }
    if (filter.value !== undefined) {
      const value = filter.value
      const values = Array.isArray(value) ? value : [value]
      if (values.length === 0 || values.length > 200 || !values.every(isScalar)) {
        throw new PluginDataQueryError('validation-failed', '过滤值必须是简单标量或标量数组。')
      }
    }
  }
  return {
    entity,
    metrics,
    ...(Array.isArray(groupBy) && groupBy.length > 0 ? { groupBy: groupBy.map(item => (item as string).trim()) } : {}),
    ...(filters.length > 0 ? { filters: filters as StructuredQuery['filters'] } : {}),
    limit,
    ...(raw.offset === undefined ? {} : { offset: raw.offset as number }),
  }
}

export interface PluginDataQueryExecutorDeps {
  readonly owners: OwnerService
  readonly sessions: OwnerSessionAdapter
  readonly analysis: OwnerAnalysisExecutor
}

/**
 * 构造注入 PluginDataGateway 的受控执行器：插件只提供 capabilityId 与查询意图，
 * 身份、会话、连接、范围全部由服务端从登录 principal 派生（运行身份为 Owner
 * 当前默认员工会话——数据面绑定在该员工上，智能助手仅调度不持数据），最终走
 * executeQueryNative（能力授权 + 行级范围 + 审计 + 幂等日志的既有受控链）。
 */
export function createPluginDataQueryExecutor(deps: PluginDataQueryExecutorDeps): PluginDataExecutor {
  return async (input) => {
    const { principal, capabilityId, arguments: args, resource } = input
    assertExecutableCapability((input as { kind?: string }).kind ?? 'read', resource)
    if (args.connectionId !== undefined || args.connectionRef !== undefined) {
      // 连接事实是 grant 声明 + 服务端校验，插件请求里携带即视为伪造入口。
      throw new PluginDataQueryError('plugin-data-gateway-required', '查询参数不能携带连接标识。')
    }
    let connectionId: string
    if (input.connectionRef === null || input.connectionRef === undefined) {
      throw new PluginDataQueryError('plugin-capability-denied', '该能力没有绑定任何数据连接。')
    } else {
      connectionId = input.connectionRef
      const connection = deps.owners.getConnection(principal, connectionId)
      if (!connection || connection.status !== 'enabled') {
        throw new PluginDataQueryError('plugin-capability-denied', '能力绑定的数据连接不存在或未启用。')
      }
    }
    const query = parseStructuredQuery(args.query)
    const session = await deps.sessions.currentDefaultSession(principal)
    const idempotencyKey = `plugin-data:${principal.tenantId}:${principal.userId}:${capabilityId}:${
      typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim() !== '' ? args.idempotencyKey.trim().slice(0, 96) : 'auto'
    }`
    const turnRequestId = typeof args.turnRequestId === 'string' && args.turnRequestId.trim() !== ''
      ? args.turnRequestId.trim().slice(0, 128)
      : randomUUID()
    try {
      return await deps.analysis.executeQueryNative(principal, {
        employeeSessionId: session.employeeSessionId,
        connectionId,
        query,
        idempotencyKey,
        turnRequestId,
        runtimeCallId: randomUUID(),
      })
    } catch (error) {
      const code = structuredQueryErrorCode(error)
      if (code !== null) throw new PluginDataQueryError(code, '结构化查询被受控校验拒绝。')
      throw error
    }
  }
}

/** StructuredQueryError 带 code 属性（message 是人话文案）；裸 Error.message 等于受控码时也认。 */
function structuredQueryErrorCode(error: unknown): string | null {
  if (error instanceof StructuredQueryError && QUERY_ERROR_BY_CODE.has(error.code)) return error.code
  if (error instanceof Error && QUERY_ERROR_BY_CODE.has(error.message)) return error.message
  return null
}

/** dataAccess 用：把受控链错误翻译为稳定错误码（人话文案走统一错误信封）。 */
export function pluginDataQueryErrorCode(error: unknown): string | null {
  if (error instanceof PluginDataQueryError) return error.code
  return structuredQueryErrorCode(error)
}
