/**
 * 发布前本体完整性核对（批次 2：nl-onboarding-fidelity-polish-plan §3 / G3，
 * 2026-12-11 主用户批复）。四层只读检查：输入面板形态草案 + 结构快照表事实，
 * 输出各层缺口与披露文案。只产披露，不阻断发布——完整性不足时 Owner 仍可
 * 明示发布；披露必须出现在确认卡 disclosures（R14 通道）与发布结果里。
 *
 * 四层口径：
 * - 实体层：每个实体要有主键策略与至少一个可映射属性（与发布物化同一判定，
 *   inspectEntityForPublish——草案提交、面板展示、发布物化共用这一口径）；
 * - 关系层：每条关系要有 joinEvidence 两端列（与物化器「悬空引用或 JOIN 键
 *   不成对」同一判定）；
 * - 字段层：进入发布的字段要有业务名（草案 properties[].name）。缺名时物化器
 *   沿用物理列名，问数模型只见技术列名，业务说法匹配不到（缺展示名=问数不可见）。
 *   草案 name 与物理列同名是 schema 构建草案的常态（builder 直接 name=column），
 *   不算缺名——判据只看「草案是否给过 name」；
 * - scope 层：进入发布的实体要能解析出行级查看范围列——与问数计划器同一链
 *   （ontology-query-planner explicitScopeColumnFromSnapshot 的首选列启发式：
 *   scope/scopes/data_scope/datasource/connection_id/tenant_id/tenant）。
 *   草案 evidence 里声明的 scopeColumn 不会进入持久化证据（evidenceOf 只保留
 *   kind/source/detail），因此这里只认快照列，避免给 Owner 虚假确认。
 *
 * 本模块零依赖（不 import 仓库其他模块）：owner-service（确认卡组装）与
 * integration-flow-service（发布回执）共用同一份判定，且不引入循环导入。
 */

/** 结构快照的表事实：名称、主键列、全部列名（scope 层判定用）。 */
export interface IntegrityTableFacts {
  readonly name: string
  readonly primaryKey: readonly string[]
  readonly columns: readonly string[]
}

export interface OntologyIntegrityReport {
  /** 实体层：草案实体总数 / 缺物理表、主键或可映射属性（将被跳过）的实体名。 */
  readonly entityLayer: { readonly total: number; readonly skipped: readonly string[] }
  /** 关系层：草案关系总数 / 缺 joinEvidence 两端列的关系名。 */
  readonly relationshipLayer: { readonly total: number; readonly missingJoinColumns: readonly string[] }
  /** 字段层：进入发布的字段总数 / 没有业务名（沿用物理列名）的字段数。 */
  readonly fieldLayer: { readonly total: number; readonly missingBusinessName: number }
  /** scope 层：进入发布的实体总数 / 未发现行级查看范围列的实体名。 */
  readonly scopeLayer: { readonly total: number; readonly missingScopeColumn: readonly string[] }
  /** 人话披露：有缺项的层各一条；四层全绿为空数组。 */
  readonly disclosures: readonly string[]
}

/** camelCase/大写标识符 → 本体 NAME_PATTERN（^[a-z][a-z0-9_]{0,63}$）允许的 snake_case。 */
export function snakeCase(name: string): string {
  const converted = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toLowerCase()
  if (/[^a-zA-Z0-9_\s.-]/.test(name)) {
    const hash = createHash('sha256').update(name).digest('hex').slice(0, 8)
    const trimmed = converted.replace(/^_+|_+$/g, '')
    const base = trimmed && /^[a-z]/.test(trimmed) ? trimmed : `x_${trimmed}`.replace(/_+$/g, '')
    const maxBase = 64 - hash.length - 1
    return `${base.slice(0, maxBase).replace(/_+$/g, '')}_${hash}`
  }
  return /^[a-z][a-z0-9_]{0,63}$/.test(converted) ? converted : `x_${converted}`.slice(0, 64)
}

import { createHash } from 'node:crypto'

export interface EntityPublishReadiness {
  readonly draftId: string
  readonly tableName: string
  readonly propertyDrafts: Record<string, unknown>[]
  readonly effectivePk: string[]
  readonly skipReason: string | null
}

/** 实体进入物化前的同步判定；草案提交、卡片展示和最终发布共用这一口径。 */
export function inspectEntityForPublish(
  entity: Record<string, unknown>,
  snapshotTables: ReadonlyArray<{ name: string; primaryKey: readonly string[] }>,
): EntityPublishReadiness {
  const draftId = String(entity['entityTypeId'] ?? entity['name'] ?? '')
  const tableName = typeof entity['table'] === 'string' ? entity['table'] : ''
  const propertyDrafts = Array.isArray(entity['properties']) ? entity['properties'] as Record<string, unknown>[] : []
  const propertyNameOf = (property: Record<string, unknown>): string =>
    snakeCase(String(property['name'] ?? property['column'] ?? property['columnName'] ?? ''))
  const propertyNames = propertyDrafts.map(propertyNameOf)
  const primaryKey = Array.isArray(entity['primaryKey'])
    ? (entity['primaryKey'] as unknown[]).map(value => snakeCase(String(value)))
    : []
  const snapshotTable = snapshotTables.find(item =>
    item.name === tableName || item.name.toLowerCase() === tableName.toLowerCase())
  const snapshotPrimaryKey = (() => {
    if (!snapshotTable || snapshotTable.primaryKey.length === 0) return []
    const mapped = snapshotTable.primaryKey.map(column => {
      const property = propertyDrafts.find(item => String(item['column'] ?? item['columnName'] ?? '') === column)
      return property ? propertyNameOf(property) : ''
    })
    return mapped.every(name => name !== '') ? mapped : []
  })()
  const effectivePk = primaryKey.length > 0 && primaryKey.every(name => propertyNames.includes(name))
    ? primaryKey
    : snapshotPrimaryKey.length > 0 ? snapshotPrimaryKey
      : propertyNames.includes('id') ? ['id'] : []
  const mappablePropertyCount = propertyDrafts.filter(property =>
    String(property['column'] ?? property['columnName'] ?? property['name'] ?? '') !== '').length
  let skipReason: string | null = null
  if (tableName === '') skipReason = '草案缺物理表（table），无法映射'
  else if (effectivePk.length === 0) skipReason = '无可用主键（请在草案 primaryKey 中给出属性名，或保留结构快照中的主键列）'
  else if (mappablePropertyCount === 0) skipReason = '实体无可映射属性（properties 需包含 column 或 columnName）'
  return { draftId, tableName, propertyDrafts, effectivePk, skipReason }
}

/**
 * 问数计划器的显式 scope 列白名单（镜像 ontology-query-planner 的
 * explicitScopeColumnFromSnapshot 首选列清单，保持同一判定链）。
 */
const SCOPE_PREFERRED_COLUMNS = ['scope', 'scopes', 'data_scope', 'datasource', 'connection_id', 'tenant_id', 'tenant'] as const

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,63}$/u

/** 快照表列 → 行级查看范围列（首选列启发式；与计划器同序命中）。 */
function snapshotScopeColumn(table: IntegrityTableFacts | undefined): string | undefined {
  const lower = new Map(
    (table?.columns ?? [])
      .filter((column): column is string => typeof column === 'string' && column !== '')
      .map(column => [column.toLowerCase(), column]),
  )
  for (const preferred of SCOPE_PREFERRED_COLUMNS) {
    const found = lower.get(preferred)
    if (found && IDENTIFIER.test(found)) return found
  }
  return undefined
}

const capNames = (names: readonly string[]): string =>
  names.length <= 5 ? names.join('、') : `${names.slice(0, 5).join('、')} 等 ${names.length} 个`

/**
 * 四层完整性核对。草案必须是面板形态（落库草案已经是）；快照缺表 = 无法确认，
 * 按缺项处理（「读不到证据不默认完整」与 R14 同一口径）。
 */
export function assessOntologyIntegrity(
  draft: Record<string, unknown>,
  tables: readonly IntegrityTableFacts[],
): OntologyIntegrityReport {
  // ── 实体层 ──
  const entities = Array.isArray(draft['entityTypes']) ? draft['entityTypes'] as Record<string, unknown>[] : []
  const inspections = entities
    .map(entity => inspectEntityForPublish(entity, tables))
    .filter(item => item.draftId !== '')
  const skippedEntities = inspections.filter(item => item.skipReason !== null).map(item => item.draftId)
  const publishable = inspections.filter(item => item.skipReason === null)

  // ── 关系层 ──
  const relationships = Array.isArray(draft['relationshipTypes'])
    ? draft['relationshipTypes'] as Record<string, unknown>[]
    : []
  const missingJoinColumns: string[] = []
  for (const relation of relationships) {
    const join = (relation['joinEvidence'] ?? relation['evidence']) as Record<string, unknown> | undefined
    const fromColumns = join && Array.isArray(join['fromColumns']) ? join['fromColumns'] as unknown[] : []
    const toColumns = join && Array.isArray(join['toColumns']) ? join['toColumns'] as unknown[] : []
    if (fromColumns.length === 0 || fromColumns.length !== toColumns.length
      || toColumns.some(column => column === '<no table>')) {
      const draftId = String(relation['relationshipTypeId'] ?? relation['name'] ?? '')
      missingJoinColumns.push(draftId === '' ? '未命名关系' : draftId)
    }
  }

  // ── 字段层（只看进入发布的实体的字段）──
  // 判据：草案没给业务名（name），物化器会退回物理列名做属性名。问数模型
  // 按属性名理解业务说法，纯技术列名（cust_ord_no 这类）匹配不到业务问题。
  // 草案 name 与物理列同名是 schema 构建草案的常态（builder 直接 name=column），
  // 不算缺名；主键列沿用 id 是本体主键的默认约定，也不计。
  let fieldTotal = 0
  let missingBusinessName = 0
  for (const item of publishable) {
    const seen = new Set<string>()
    for (const property of item.propertyDrafts) {
      const column = String(property['column'] ?? property['columnName'] ?? property['name'] ?? '')
      if (column === '') continue
      const name = String(property['name'] ?? '')
      const snake = snakeCase(name || column)
      // 与物化器同一去重口径（同名属性保第一条），避免重复计数。
      if (seen.has(snake)) continue
      seen.add(snake)
      fieldTotal += 1
      if (name === '') missingBusinessName += 1
    }
  }

  // ── scope 层（只看进入发布的实体；快照缺表 = 无证据可查，交由 R14 覆盖披露说明，
  //    这里不再叠加 scope 披露，避免「无披露 = 检查过且完整」被无证据核对打破）──
  const missingScopeColumn: string[] = []
  if (tables.length > 0) {
    for (const item of publishable) {
      const table = tables.find(entry =>
        entry.name === item.tableName || entry.name.toLowerCase() === item.tableName.toLowerCase())
      if (snapshotScopeColumn(table) === undefined) missingScopeColumn.push(item.draftId)
    }
  }

  // ── 披露（有缺项才出，全绿为空——「无披露 = 检查过且完整」）──
  const disclosures: string[] = []
  if (skippedEntities.length > 0) {
    disclosures.push(
      `实体完整性：${skippedEntities.length} 个实体缺物理表、主键或可映射属性，本次发布将跳过：${capNames(skippedEntities)}`,
    )
  }
  if (missingJoinColumns.length > 0) {
    disclosures.push(
      `关系完整性：${missingJoinColumns.length} 条关系缺两端 JOIN 列，本次发布将跳过：${capNames(missingJoinColumns)}`,
    )
  }
  if (missingBusinessName > 0) {
    disclosures.push(
      `字段完整性：${missingBusinessName}/${fieldTotal} 个字段没有业务名（沿用物理列名），问数时可能匹配不到业务说法`,
    )
  }
  if (missingScopeColumn.length > 0) {
    disclosures.push(
      `行级查看范围：${missingScopeColumn.length}/${publishable.length} 个实体未发现行级查看范围列：${capNames(missingScopeColumn)}` +
      '；问数这些实体前需要配置 DataScope，否则会被拒绝',
    )
  }
  return {
    entityLayer: { total: inspections.length, skipped: skippedEntities },
    relationshipLayer: { total: relationships.length, missingJoinColumns },
    fieldLayer: { total: fieldTotal, missingBusinessName },
    scopeLayer: { total: publishable.length, missingScopeColumn },
    disclosures,
  }
}
