/**
 * 受控本体字段查询计划（native expert 的真实取数链）。
 *
 * 模型只选已发布的实体名和属性名；表名、字段名、作用域谓词和版本都从本体
 * 已发布映射中解析。SQL 片段中的全部标识符经白名单校验，不接受自由 SQL。
 * 找不到发布映射、物理字段不是数值类型时全部 fail-closed。数据未声明行级
 * 隔离列时，行授权由连接级 data scope 和只读连接本身承担（不猜 SQL 谓词）。
 */
import type { ControlledQueryPlan } from '@boss-agent/connector-core'
import {
  StructuredQueryError,
  type StructuredQuery,
  type StructuredQueryEntity,
  type StructuredQueryField,
  compileStructuredQuery,
  DEFAULT_QUERY_BUDGET,
} from './structured-query.js'
import type { BossAgentStorage } from '@boss-agent/storage'

type ScopeMode = 'inherit-connection' | 'explicit-column'

export interface OntologyMappingPlanInput {
  readonly tenantId: string
  readonly connectionId: string
  readonly entity?: string
  readonly field: string
  readonly scopes: readonly string[]
  readonly maxRows?: number
  readonly scopeColumn?: string
}

export interface OntologyMappingPlan {
  readonly plan: ControlledQueryPlan
  readonly entity: string
  readonly field: string
  readonly table: string
  readonly column: string
  readonly scopeColumn?: string
  readonly scopeMode: ScopeMode
  readonly ontologyVersion: number
  readonly candidates?: readonly { entity: string; field: string }[]
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,63}$/u

function id(value: unknown, code: string): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(code)
  return value
}

function requiredText(value: unknown, code: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) throw new Error(code)
  return value
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function explicitScopeColumn(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let evidence: unknown
  try {
    evidence = JSON.parse(raw) as unknown
  } catch {
    throw new Error('ontology-scope-column-invalid')
  }
  if (!Array.isArray(evidence)) return undefined
  for (const entry of evidence) {
    if (entry && typeof entry === 'object') {
      const candidate = (entry as { scopeColumn?: unknown }).scopeColumn
        ?? (entry as { explicitScopeColumn?: unknown }).explicitScopeColumn
      if (typeof candidate === 'string' && IDENTIFIER.test(candidate)) return candidate
    }
  }
  return undefined
}

/** 从结构快照查找显式行级授权列：只接受 snapshot 中真实存在的列名。 */
function explicitScopeColumnFromSnapshot(storage: BossAgentStorage, tenantId: string, connectionId: string, table: string): string | undefined {
  const row = storage.prepare<{ snapshot_json: string }>(
    `SELECT snapshot_json FROM boss_agent_ontology_schema_snapshots
      WHERE tenant=? AND connection_id=? ORDER BY captured_at DESC LIMIT 1`,
  ).get(tenantId, connectionId)
  if (!row) return undefined
  let snapshot: { tables?: readonly { name?: unknown; columns?: readonly { name?: unknown }[] }[] }
  try {
    snapshot = JSON.parse(row.snapshot_json) as typeof snapshot
  } catch {
    throw new Error('ontology-snapshot-invalid')
  }
  const schemaTable = snapshot.tables?.find((entry) => entry?.name === table)
  const columns = schemaTable?.columns ?? []
  const names = columns.map((column) => column?.name).filter((name): name is string => typeof name === 'string')
  const lower = new Map(names.map((name) => [name.toLowerCase(), name]))
  for (const preferred of ['scope', 'scopes', 'data_scope', 'datasource', 'connection_id', 'tenant_id', 'tenant']) {
    const found = lower.get(preferred)
    if (found && IDENTIFIER.test(found)) return found
  }
  return undefined
}

/** 连接实例自带 scope 配置且数据未声明行级隔离列时，用连接配置做谓词。 */
interface MappingRow {
  entity_type_id: string
  entity_name: string
  property_id: string
  property_type: string
  mapping_id: string
  table_name: string
  column_name: string
  evidence: string
  versions: string
}

interface ResolvedMapping {
  table: string
  scopeColumn: string | undefined
  ontologyVersion: number
}

function resolvePublishedMapping(
  storage: BossAgentStorage,
  tenantId: string,
  connectionId: string,
  entityName: string | undefined,
  fieldName: string,
  inputScopeColumn?: string,
): { selected: MappingRow; resolved: ResolvedMapping } {
  const rows = storage.prepare<MappingRow>(
    `SELECT et.entity_type_id, et.name AS entity_name, p.property_id, p.property_type,
            em.mapping_id, em.table_name, pm.column_name, em.evidence,
            (SELECT json_group_array(v.version) FROM boss_agent_ontology_versions v
              WHERE v.tenant=et.tenant AND v.source_connection_id=em.connection_id
                AND v.revoked_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM json_each(v.entity_type_ids) e WHERE e.value=et.entity_type_id
                )) AS versions
      FROM boss_agent_ontology_entity_types et
      JOIN boss_agent_ontology_properties p
        ON p.entity_type_id=et.entity_type_id AND p.tenant=et.tenant
      JOIN boss_agent_ontology_entity_mappings em
        ON em.entity_type_id=et.entity_type_id AND em.tenant=et.tenant AND em.connection_id=?
      JOIN boss_agent_ontology_property_mappings pm
        ON pm.entity_mapping_id=em.mapping_id AND pm.tenant=et.tenant AND pm.property_id=p.property_id
      WHERE et.tenant=? AND p.name=? AND p.review_status='published'
        AND em.review_status='published' AND pm.review_status='published'
        AND et.review_status='published'`,
  ).all(connectionId, tenantId, fieldName)

  if (rows.length === 0) throw new Error('ontology-field-not-published')
  const narrowed = entityName === undefined ? rows : rows.filter((row) => row.entity_name === entityName)
  if (narrowed.length === 0) throw new Error('ontology-entity-not-published')
  if (narrowed.length > 1) {
    throw Object.assign(new Error('ontology-entity-ambiguous'), {
      candidates: narrowed.map((row) => ({ entity: row.entity_name, field: fieldName })),
    })
  }
  const selected = narrowed[0]!
  let versions: unknown
  try {
    versions = JSON.parse(selected.versions || '[]') as unknown
  } catch {
    throw new Error('ontology-version-invalid')
  }
  const versionList = Array.isArray(versions)
    ? versions.filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
    : []
  if (versionList.length === 0) throw new Error('ontology-version-not-published')
  const table = id(selected.table_name, 'ontology-table-invalid')
  const scopeColumn = inputScopeColumn ?? explicitScopeColumn(selected.evidence)
    ?? explicitScopeColumnFromSnapshot(storage, tenantId, connectionId, table)
  return {
    selected,
    resolved: {
      table,
      scopeColumn,
      ontologyVersion: Math.max(...versionList),
    },
  }
}

/**
 * 把 {entity?, field} 解析成受控查询计划。
 * 未显式给 entity 时，从已发布映射里找唯一命中的实体；多个候选要求模型消歧，
 * 不允许猜一个表。
 */
export function createSqlPlanFromOntologyMapping(
  storage: BossAgentStorage,
  input: OntologyMappingPlanInput,
): OntologyMappingPlan {
  const tenantId = requiredText(input.tenantId, 'ontology-tenant-invalid')
  if (typeof input.connectionId !== 'string' || input.connectionId.length === 0) throw new Error('connection-id-invalid')
  const fieldName = id(input.field, 'ontology-field-invalid')
  const entityName = input.entity === undefined ? undefined : id(input.entity, 'ontology-entity-invalid')
  if (input.scopes.length === 0) throw new Error('capability-scope-denied')

  const { selected, resolved } = resolvePublishedMapping(
    storage, tenantId, input.connectionId, entityName, fieldName, input.scopeColumn,
  )
  const { table, scopeColumn, ontologyVersion } = resolved
  const column = id(selected.column_name, 'ontology-column-invalid')
  const scopeMode: ScopeMode = scopeColumn === undefined ? 'inherit-connection' : 'explicit-column'

  const maxRows = input.maxRows ?? 1000
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 1000) throw new Error('analysis-max-rows-invalid')
  const select = `SELECT ${quoteIdentifier(column)} AS ${quoteIdentifier(fieldName)} FROM ${quoteIdentifier(table)}`
  const statement = scopeColumn === undefined
    ? select
    : `${select} WHERE ${quoteIdentifier(scopeColumn)} IN (${input.scopes.map(() => '?').join(', ')})`
  const params = scopeColumn === undefined ? [] : [...input.scopes]
  return {
    plan: {
      statement,
      params,
      maxRows,
      timeoutMs: 10_000,
      ontologyVersion,
    },
    entity: selected.entity_name,
    field: fieldName,
    table,
    column,
    scopeColumn,
    scopeMode,
    ontologyVersion,
  }
}

function listPublishedEntityFields(
  storage: BossAgentStorage,
  tenantId: string,
  connectionId: string,
  entity: string,
): StructuredQueryField[] {
  const rows = storage.prepare<{
    field_name: string
    property_type: string
    sensitivity: string
    column_name: string
    physical_type: string
  }>(
    `SELECT p.name AS field_name, p.property_type, p.sensitivity, pm.column_name,
            (SELECT json_extract(c.value,'$.dataType') FROM boss_agent_ontology_schema_snapshots s, json_each(s.snapshot_json, '$.tables') t,
                json_each(t.value, '$.columns') c
              WHERE s.tenant=p.tenant AND s.connection_id=? AND json_extract(t.value,'$.name')=em.table_name
                AND json_extract(c.value,'$.name')=pm.column_name
              ORDER BY s.captured_at DESC LIMIT 1) AS physical_type
      FROM boss_agent_ontology_entity_types et
      JOIN boss_agent_ontology_properties p
        ON p.entity_type_id=et.entity_type_id AND p.tenant=et.tenant
      JOIN boss_agent_ontology_entity_mappings em
        ON em.entity_type_id=et.entity_type_id AND em.tenant=et.tenant AND em.connection_id=?
      JOIN boss_agent_ontology_property_mappings pm
        ON pm.entity_mapping_id=em.mapping_id AND pm.tenant=et.tenant AND pm.property_id=p.property_id
      WHERE et.tenant=? AND et.name=? AND p.review_status='published'
        AND p.sensitivity IN ('public','internal')
        AND et.review_status='published' AND em.review_status='published'
        AND pm.review_status='published'`,
  ).all(connectionId, connectionId, tenantId, entity)
  return rows.map((row) => {
    const name = id(row.field_name, 'ontology-field-invalid')
    const column = id(row.column_name, 'ontology-column-invalid')
    const physicalType = typeof row.physical_type === 'string' && row.physical_type.length > 0
      ? row.physical_type : row.property_type
    return {
      name,
      column,
      physicalType,
      selectable: true,
      filterable: true,
      groupable: true,
      aggregatable: true,
      sortable: true,
      detailVisible: true,
    }
  })
}

function resolvePublishedEntityMapping(
  storage: BossAgentStorage,
  tenantId: string,
  connectionId: string,
  entity: string,
  inputScopeColumn?: string,
): { table: string; scopeColumn: string | undefined; ontologyVersion: number } {
  const row = storage.prepare<{
    table_name: string
    evidence: string
    versions: string
  }>(
    `SELECT em.table_name, em.evidence,
            (SELECT json_group_array(v.version) FROM boss_agent_ontology_versions v
              WHERE v.tenant=et.tenant AND v.source_connection_id=em.connection_id
                AND v.revoked_at IS NULL
                AND EXISTS (SELECT 1 FROM json_each(v.entity_type_ids) e WHERE e.value=et.entity_type_id)) AS versions
      FROM boss_agent_ontology_entity_types et
      JOIN boss_agent_ontology_entity_mappings em
        ON em.entity_type_id=et.entity_type_id AND em.tenant=et.tenant AND em.connection_id=?
      WHERE et.tenant=? AND et.name=? AND em.review_status='published'
        AND et.review_status='published'`,
  ).get(connectionId, tenantId, entity)
  if (!row) throw new StructuredQueryError('ontology-field-denied', '实体没有当前连接的已发布物理映射。')
  let versions: unknown
  try { versions = JSON.parse(row.versions || '[]') as unknown } catch { throw new Error('ontology-version-invalid') }
  const versionList = Array.isArray(versions)
    ? versions.filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
    : []
  if (versionList.length === 0) throw new StructuredQueryError('query-plan-denied', '没有已发布的本体版本。')
  const table = id(row.table_name, 'ontology-table-invalid')
  const scopeColumn = inputScopeColumn ?? explicitScopeColumn(row.evidence)
    ?? explicitScopeColumnFromSnapshot(storage, tenantId, connectionId, table)
  return { table, scopeColumn, ontologyVersion: Math.max(...versionList) }
}

/**
 * 阶段 2：把结构化查询解析成受控 SQL 计划。
 * 物理映射、数据范围列和本体版本都来自已发布本体；无行级范围列的实体拒绝查询。
 */
export function createStructuredPlanFromOntologyMapping(
  storage: BossAgentStorage,
  input: {
    readonly tenantId: string
    readonly connectionId: string
    readonly query: StructuredQuery
    readonly scopes: readonly string[]
    readonly dialect: { name: string; placeholder(index: number): string; page(limit: number, offset: number): string; quoteIdent(name: string): string }
    readonly maxLimit?: number
    readonly timeoutMs?: number
    readonly scopeColumn?: string
    readonly scopeValues?: readonly string[]
  },
): { plan: ControlledQueryPlan; outputColumns: readonly string[]; ontologyVersion: number } {
  const tenantId = requiredText(input.tenantId, 'ontology-tenant-invalid')
  const entity = id(input.query.entity, 'ontology-entity-invalid')
  const fields = listPublishedEntityFields(storage, tenantId, input.connectionId, entity)
  if (fields.length === 0) throw new StructuredQueryError('ontology-field-denied', '实体不在当前连接已发布的能力目录。')
  const mapping = resolvePublishedEntityMapping(storage, tenantId, input.connectionId, entity, input.scopeColumn)
  if (mapping.scopeColumn === undefined) {
    throw new StructuredQueryError('query-plan-denied', '该实体未登记行级数据范围，拒绝查询。')
  }
  const scopeField = fields.find((field) => field.column === mapping.scopeColumn)
  if (scopeField === undefined) {
    throw new StructuredQueryError('query-plan-denied', '行级数据范围字段不在当前连接已发布的能力目录。')
  }
  const spec: StructuredQueryEntity = {
    entity,
    table: mapping.table,
    // 查询编译器用 scopeField 做白名单映射；scopeColumn 保存实际 SQL 物理列，
    // compileStructuredQuery 在生成 WHERE 时会解析为物理列。
    scopeField: scopeField.name,
    scopeColumn: mapping.scopeColumn,
    fields,
  }
  const compiled = compileStructuredQuery(input.query, spec, input.scopeValues ?? input.scopes, input.dialect, {
    ...DEFAULT_QUERY_BUDGET,
    ...(input.maxLimit === undefined ? {} : { maxLimit: input.maxLimit }),
  })
  return {
    plan: {
      statement: compiled.text,
      params: compiled.params,
      maxRows: Math.min(input.query.limit, input.maxLimit ?? 1000),
      timeoutMs: input.timeoutMs ?? 10_000,
      ontologyVersion: mapping.ontologyVersion,
    },
    outputColumns: compiled.outputColumns,
    ontologyVersion: mapping.ontologyVersion,
  }
}
