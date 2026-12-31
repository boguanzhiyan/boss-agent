/**
 * 草案形态归一（2026-11-24 实测缺陷）。
 *
 * Boss Agent 的 `integration/propose-mapping` 提交的是「AI 形态」草案：
 *   entityTypes[].evidence.table            物理表在证据里
 *   properties[]（顶层）                    属性带 entityTypeName + columnName
 *   relationships[]（顶层）                 关系带 sourceEntityTypeName/joinKeys
 * 而面板审阅与发布物化读的是「面板形态」：
 *   entityTypes[].table / .properties[] / .primaryKey[]
 *   relationshipTypes[]（顶层）             关系带 fromEntityTypeId/joinEvidence
 *
 * 两种形态此前只在物化器里局部兼容，面板和物化器各读一半：面板显示
 * 「表 — · 0 个属性 · 0 条关系」，物化器把每个实体都按「草案缺物理表」跳过，
 * 发布最终抛出一条中文校验错误、被网关降级成 owner-request-failed ——
 * 主用户看到的就是「发布没有成功，请稍候再试一次」。
 *
 * 这里做一次确定性归一（不改语义、不新增猜测）：只在读取侧把 AI 形态翻译成
 * 面板形态，已是面板形态的草案原样返回（幂等）。主键优先用结构快照里的
 * 真实主键列映射到属性名，快照不可用时退回「物理列 id」这一条保守启发式。
 */

type Row = Record<string, unknown>

const rows = (value: unknown): Row[] =>
  Array.isArray(value) ? value.filter((item): item is Row => typeof item === 'object' && item !== null) : []

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** `orders.memberId` → `orders` / `memberId`（AI 草案的 joinKeys 带表名前缀）。 */
function splitColumn(reference: string): { table: string; column: string } {
  const dot = reference.lastIndexOf('.')
  return dot < 0
    ? { table: '', column: reference }
    : { table: reference.slice(0, dot), column: reference.slice(dot + 1) }
}

/** 面板形态判定：实体自带物理表即认为已归一（幂等，不重复翻译）。 */
function isPanelShape(entities: readonly Row[]): boolean {
  return entities.length > 0 && entities.every(entity => text(entity['table']) !== '')
}

export interface NormalizeDraftOptions {
  /** 物理表 → 主键列（来自最近一次结构快照）；缺省时只用「列 id」启发式。 */
  primaryKeyColumns?: (table: string) => readonly string[] | undefined
  /** 落库重建：补主键后移除仍在 skipped 里的旧失败记录，不改其他语义。 */
  repairSkipped?: boolean
}

/** 主键属性名：优先快照主键列映射到同名属性，其次唯一的物理列 id。 */
function primaryKeyOf(
  table: string,
  properties: readonly Row[],
  options: NormalizeDraftOptions,
): string[] {
  const physicalColumn = (property: Row): string =>
    text(property['column']) || text(property['columnName'])
  const nameOfColumn = (column: string): string | undefined => {
    const found = properties.find(property => physicalColumn(property) === column)
    return found === undefined ? undefined : text(found['name'])
  }
  const snapshotColumns = table === '' ? undefined : options.primaryKeyColumns?.(table)
  if (snapshotColumns !== undefined && snapshotColumns.length > 0) {
    const mapped = snapshotColumns.map(nameOfColumn)
    if (mapped.every((name): name is string => name !== undefined && name !== '')) return mapped
  }
  const idProperty = properties.find(property => physicalColumn(property) === 'id')
  return idProperty === undefined ? [] : [text(idProperty['name'])]
}

/**
 * AI 形态 → 面板形态。已是面板形态（实体都有 table）时原样返回；
 * 没有 entityTypes 时也原样返回（空草案交给上层按既有错误处理）。
 */
export function normalizeOntologyDraft(draft: Row, options: NormalizeDraftOptions = {}): Row {
  const entities = rows(draft['entityTypes'])
  if (entities.length === 0) return draft
  const panelEntities = isPanelShape(entities)
  const topProperties = rows(draft['properties'])
  const topRelationships = rows(draft['relationships'])
  const existingRelationshipTypes = rows(draft['relationshipTypes'])
  // 实体和关系可能采用不同代的形态：实体已有 table，不代表顶层 relationships
  // 已翻译。只有 relationshipTypes 尚为空时才转换，避免覆盖 Owner 的面板编辑。
  const translateRelationships = existingRelationshipTypes.length === 0 && topRelationships.length > 0
  if (panelEntities && !translateRelationships && options.repairSkipped !== true) return draft

  // 证据有两种写法：结构化对象（evidence.table）和带物理表名的中文句子
  // （"retail.members 表，PK id…"）。后者是 Boss Agent 实测输出，缺了它
  // 17 个实体都会显示「表 — · 0 个属性」并被发布器跳过。
  const entityNames = entities.map(entity => text(entity['entityTypeId']) || text(entity['name']))
  const tableOf = (entity: Row, name: string): string => {
    const evidence = entity['evidence']
    const evidenceRow = typeof evidence === 'object' && evidence !== null ? evidence as Row : {}
    const direct = text(entity['table']) || text(evidenceRow['table'])
    if (direct !== '') return direct
    if (!Array.isArray(evidence)) return ''
    // 只从这句话本身提取表名：schema.source.table 或 schema.table，不猜业务名。
    const tableName = (value: string): string => {
      const match = /(?:^|[\s`"'])([A-Za-z_][\w$]*)\.([A-Za-z_][\w$]*)\s*表(?:\s|$|[（(,，])/u.exec(value)
        ?? /(?:^|[\s`"'])([A-Za-z_][\w$]*)\s*表(?:\s|$|[（(,，])/u.exec(value)
      return match ? match[match.length - 1] : ''
    }
    for (const item of evidence) {
      const table = tableName(text(item))
      if (table !== '') return table
    }
    // 属性证据形如 retail.members.id …，可从中反推实体表。
    for (const property of topProperties) {
      if (text(property['entityType'] ?? property['entityTypeName'] ?? property['entityTypeId']) !== name) continue
      const match = /(?:^|[\s`"'])([A-Za-z_][\w$]*)\.([A-Za-z_][\w$]*)\.[A-Za-z_][\w$]*/u.exec(text(property['evidence']))
      if (match) return match[2]!
    }
    return ''
  }

  const entityTypes = entities.map((entity, index) => {
    if (panelEntities) return entity
    const name = entityNames[index]!
    const table = tableOf(entity, name)
    const inlineProperties = rows(entity['properties'])
    const ownerNameOf = (property: Row): string =>
      text(property['entityType'] ?? property['entityTypeName'] ?? property['entityTypeId'])
    const ownedProperties = topProperties.filter(property =>
      ownerNameOf(property) === name || ownerNameOf(property) === text(entity['name']))
    const properties = inlineProperties.length > 0 ? inlineProperties : ownedProperties.map(property => {
      const column = text(property['columnName'] ?? property['column'] ?? property['name'])
      return {
        name: text(property['name']) || column,
        column,
        type: text(property['dataType'] ?? property['type']),
        ...(typeof property['confidence'] === 'number' ? { confidence: property['confidence'] } : {}),
        ...(property['evidence'] === undefined ? {} : { evidence: property['evidence'] }),
      }
    })
    const primaryKey = Array.isArray(entity['primaryKey']) && entity['primaryKey'].length > 0
      ? entity['primaryKey']
      : primaryKeyOf(table.toLowerCase(), properties, options)
    return {
      ...entity,
      ...(table === '' ? {} : { table }),
      properties,
      ...(primaryKey.length === 0 ? {} : { primaryKey }),
    }
  })

  const entityByReference = new Map<string, Row>()
  entities.forEach((entity, index) => {
    for (const reference of [entityNames[index], text(entity['entityTypeId']), text(entity['name'])]) {
      if (reference !== '') entityByReference.set(reference, entity)
    }
  })
  const physicalColumnOfProperty = (entityReference: string, propertyName: string): string => {
    const entity = entityByReference.get(entityReference)
    const property = rows(entity?.['properties']).find(item =>
      text(item['name']) === propertyName || text(item['propertyName']) === propertyName)
    return property === undefined ? propertyName : text(property['column']) || text(property['columnName']) || propertyName
  }

  const relationshipTypes = translateRelationships ? topRelationships.map(relation => {
    const evidence = relation['evidence']
    const evidenceRow = typeof evidence === 'object' && evidence !== null ? evidence as Row : {}
    const joinKeys = rows(relation['joinKeys'])
    const join = typeof relation['join'] === 'object' && relation['join'] !== null ? relation['join'] as Row : {}
    const fromEntity = text(relation['fromEntityTypeId']) || text(relation['sourceEntityTypeName']) || text(relation['source'])
    const toEntity = text(relation['toEntityTypeId']) || text(relation['targetEntityTypeName']) || text(relation['target'])
    const fromColumn = text(join['fromColumn'] ?? relation['fromColumn'])
    const toColumn = text(join['toColumn'] ?? relation['toColumn'])
    const fromKey = text(joinKeys[0]?.['sourceColumn'])
    const toKey = text(joinKeys[0]?.['targetColumn'])
    // 新工具契约常用 sourceProperty/targetProperty：这里填的是语义属性名，
    // 必须经实体属性映射翻译成物理列；属性名与列名不同时不能直接拼 JOIN。
    const fromColumns = (fromColumn !== '' ? [fromColumn] : joinKeys.map(key => {
      const explicit = text(key['sourceColumn'])
      return explicit !== '' ? explicit : physicalColumnOfProperty(fromEntity, text(key['sourceProperty']))
    })).map(value => splitColumn(value).column).filter(value => value !== '')
    const toColumns = (toColumn !== '' ? [toColumn] : joinKeys.map(key => {
      const explicit = text(key['targetColumn'])
      return explicit !== '' ? explicit : physicalColumnOfProperty(toEntity, text(key['targetProperty']))
    })).map(value => splitColumn(value).column).filter(value => value !== '')
    const fromTable = splitColumn(fromColumn || fromKey).table.split('.').at(-1)
      || text(entityByReference.get(fromEntity)?.['table'])
    const toTable = splitColumn(toColumn || toKey).table.split('.').at(-1)
      || text(entityByReference.get(toEntity)?.['table'])
    const suppliedName = text(relation['name']) || text(relation['relationshipTypeId'])
    const name = suppliedName
      || `${fromEntity}_${fromColumns.join('_')}_to_${toEntity}_${toColumns.join('_')}`
    const cardinality = text(relation['cardinality']) || text(evidenceRow['cardinality']) || 'N:M'
    return {
      relationshipTypeId: text(relation['relationshipTypeId']) || name,
      name,
      fromEntityTypeId: fromEntity,
      toEntityTypeId: toEntity,
      cardinality: cardinality === 'many-to-one' ? 'N:1' : cardinality === 'one-to-many' ? '1:N' : cardinality,
      joinEvidence: {
        fromColumns,
        toColumns,
        ...(fromTable === '' ? {} : { fromTable }),
        ...(toTable === '' ? {} : { toTable }),
      },
      evidence,
      ...(typeof relation['confidence'] === 'number' ? { confidence: relation['confidence'] } : {}),
      // Owner 在面板上的「确认保留」是显式决定，翻译形态时必须保留，不能被归一丢掉。
      ...(relation['ownerConfirmed'] === true ? { ownerConfirmed: true } : {}),
    }
  }) : existingRelationshipTypes
  const repaired = {
    ...draft,
    entityTypes,
    ...(translateRelationships && relationshipTypes.length > 0 ? { relationshipTypes } : {}),
  }
  if (!options.repairSkipped || !Array.isArray(draft['skipped'])) return repaired
  const missingTableReasons = /草案缺物理表|无可用主键|无可映射属性|端点实体被跳过|悬空引用或JOIN键不成对/u
  const skipped = (draft['skipped'] as Row[]).filter(skip => {
    const item = text(skip['item'])
    const reason = text(skip['reason'])
    if (!missingTableReasons.test(reason)) return true
    if (entityNames.includes(item) || relationshipTypes.some(relation => text(relation['relationshipTypeId']) === item)) {
      return false
    }
    return true
  })
  return { ...repaired, skipped }
}

/**
 * 面板形态草案的主键补全：草案没给主键的实体，用结构快照的主键列映射到属性名。
 *
 * AI 草案常只写业务属性（coupons 只写 couponCode/sku 这类列），主键列虽然
 * 快照里明明有，面板却显示「主键 未给」、发布时只能靠物化器的快照回退去猜。
 * 这里把同一条快照事实提前到读侧展示——只补缺的，已有主键一律不动；
 * 快照里也没有主键（视图/无主键表）就保持「未给」，不编造。
 */
export function fillPrimaryKeys(draft: Row, options: NormalizeDraftOptions): Row {
  if (options.primaryKeyColumns === undefined) return draft
  const entities = rows(draft['entityTypes'])
  if (entities.length === 0) return draft
  let changed = false
  const entityTypes = entities.map(entity => {
    if (Array.isArray(entity['primaryKey']) && entity['primaryKey'].length > 0) return entity
    const primaryKey = primaryKeyOf(text(entity['table']).toLowerCase(), rows(entity['properties']), options)
    if (primaryKey.length === 0) return entity
    changed = true
    return { ...entity, primaryKey }
  })
  return changed ? { ...draft, entityTypes } : draft
}