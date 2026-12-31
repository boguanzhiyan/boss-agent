/**
 * 关系发现结果 → 本体草案（W2 落地层）。
 *
 * 规范 §9：Engine 的输出必须能直接被 `materializeDraft` 消费。这一层只做**翻译**，
 * 不做判断：所有判定（accepted / needs_review / unverified / rejected）都已经在
 * `ontology-engine.ts` 里完成，这里负责把身份键、JOIN 证据、被拦原因如实写成草案。
 *
 * 三条硬约束（规范 §9 / D10）：
 * - 草案内对象间引用只用身份键（`entityTypeId` / `relationshipTypeId`），`name` 只做展示；
 * - 只发布 `accepted`；needs_review / unverified / rejected 进 `skipped` 与 `openIssues`，
 *   必须带原因，不得静默消失（规范 §7.2）；
 * - 无声明主键的表标记 `noPrimaryKey`，不编造主键（规范 §5.1）。
 *
 * 语义通道（`displayName` / `description`）保持关闭：本层不生成任何展示文案，
 * 也不接受外部注入的语义（`semanticModel` 恒为 null，规范 §10）。
 */
import type { SchemaSnapshot, SchemaTable } from '@boss-agent/connector-core'
import type { DiscoveryResult, RelationshipFinding } from './ontology-engine.js'

export interface DraftProperty {
  readonly name: string
  readonly column: string
  readonly type: string
  readonly identifier: boolean
}

export interface DraftEntity {
  readonly entityTypeId: string
  readonly name: string
  readonly table: string
  readonly primaryKey: readonly string[]
  readonly noPrimaryKey?: true
  /**
   * 结构置信度，由证据**推导**而不是估计：
   * 有声明主键 → 1（表、列、身份全部由结构直接确定）；无声明主键 → 0.5
   * （表本身确定，身份不确定，只能由物化器回落到 `id` 属性）。
   */
  readonly confidence: number
  readonly evidence: readonly Record<string, unknown>[]
  readonly properties: readonly DraftProperty[]
}

export interface DraftRelationship {
  readonly relationshipTypeId: string
  readonly name: string
  readonly fromEntityTypeId: string
  readonly toEntityTypeId: string
  readonly cardinality: '1:1' | '1:N' | 'N:1'
  readonly joinEvidence: {
    readonly fromColumns: readonly string[]
    readonly toColumns: readonly string[]
    readonly toTable: string
  }
  readonly evidence: readonly Record<string, unknown>[]
}

export interface DraftIssue {
  readonly issue: string
  readonly status: 'needs_review' | 'unverified' | 'rejected' | 'missing_dimension' | 'skipped'
}

export interface OntologyDraft {
  readonly sourceId: string
  readonly draftKind: 'deterministic-relationship-discovery'
  readonly basedOnSnapshotId?: string
  readonly provenance: {
    readonly engine: 'ontology-engine'
    readonly engineVersion: string
    readonly specVersion: string
    readonly semanticModel: null
    readonly thresholds: Readonly<Record<string, number>>
    /** 探针预算账本（R13）：`exhausted` 或 `valueDomainIncomplete` 为 true 时本草案不完整。 */
    readonly probeBudget?: DiscoveryResult['budget']
  }
  readonly entityTypes: readonly DraftEntity[]
  readonly relationshipTypes: readonly DraftRelationship[]
  readonly metrics: readonly never[]
  readonly skipped: readonly { readonly item: string; readonly reason: string }[]
  readonly openIssues: readonly DraftIssue[]
}

export interface DraftBuilderOptions {
  readonly sourceId: string
  readonly basedOnSnapshotId?: string
  readonly thresholds: Readonly<Record<string, number>>
  readonly engineVersion?: string
  readonly specVersion?: string
}

const ENGINE_VERSION = '1.0.0'
const SPEC_VERSION = '0.1'

const columnTypeOf = (dataType: string): string => dataType.toLowerCase()

/** 表 → 实体身份键：表名本身即可（materializeDraft 会再 snakeCase）。 */
const entityIdOf = (table: string): string => table

/**
 * 关系身份键必须在一份草案里唯一：`源表__源列组__目标表`。
 * 同一源列组只允许一条 accepted（竞争消解已保证），后缀不必带到身份里。
 */
const relationshipIdOf = (finding: RelationshipFinding): string =>
  `${finding.candidate.sourceTable}__${finding.candidate.sourceColumns.join('_')}__${finding.candidate.targetTable}`

const metricEvidence = (finding: RelationshipFinding): Record<string, unknown> => ({
  kind: 'join',
  rule: finding.candidate.rule,
  sourceTable: finding.candidate.sourceTable,
  sourceColumns: [...finding.candidate.sourceColumns],
  targetTable: finding.candidate.targetTable,
  targetColumns: [...finding.candidate.targetColumns],
  matchRate: finding.metrics.matchRate,
  matchRateNonNull: finding.metrics.matchRateNonNull,
  keyUniqueness: finding.metrics.keyUniqueness,
  nullRate: finding.metrics.nullRate,
  sourceCoverage: finding.metrics.sourceCoverage,
  orphanCount: finding.metrics.orphanCount,
  sourceRows: finding.metrics.sourceRows,
  targetRows: finding.metrics.targetRows,
})

const entityOf = (table: SchemaTable): DraftEntity => {
  const hasKey = table.primaryKey.length > 0
  return {
    entityTypeId: entityIdOf(table.name),
    name: table.name,
    table: table.name,
    primaryKey: [...table.primaryKey],
    // 无声明主键：如实标注，由评审/物化器处理，不在这里补一个假主键（规范 §5.1）。
    ...(hasKey ? {} : { noPrimaryKey: true as const }),
    confidence: hasKey ? 1 : 0.5,
    // proposeMapping 的草案卫生检查要求每个实体带非空证据（flow-service §4）。
    evidence: [{
      kind: 'structure',
      table: table.name,
      primaryKey: [...table.primaryKey],
      declaredPrimaryKey: hasKey,
      columnCount: table.columns.length,
    }],
    properties: table.columns.map((column) => ({
      name: column.name,
      column: column.name,
      type: columnTypeOf(column.dataType),
      identifier: table.primaryKey.includes(column.name),
    })),
  }
}

/**
 * 组装草案。入参 `snapshot` 与 `discovery` 必须来自同一份快照——这里不重跑引擎，
 * 也不补算判定，避免出现「草案写 accepted、证据却是 rejected」的两套事实。
 */
export function buildDraftFromDiscovery(
  snapshot: SchemaSnapshot,
  discovery: DiscoveryResult,
  options: DraftBuilderOptions,
): OntologyDraft {
  const entityTypes = snapshot.tables.map(entityOf)
  const entities = new Map(entityTypes.map((entity) => [entity.table, entity]))

  const skipped: { item: string; reason: string }[] = []
  const openIssues: DraftIssue[] = []

  const relationshipTypes: DraftRelationship[] = []
  for (const finding of discovery.accepted) {
    const { sourceTable, targetTable } = finding.candidate
    if (!entities.has(sourceTable) || !entities.has(targetTable)) {
      // 快照里不存在的表不会成为实体；关系随之跳过，不凭空造端点。
      skipped.push({
        item: relationshipIdOf(finding),
        reason: `端点表不在快照中（${sourceTable} → ${targetTable}），关系无法发布`,
      })
      continue
    }
    relationshipTypes.push({
      relationshipTypeId: relationshipIdOf(finding),
      name: relationshipIdOf(finding),
      fromEntityTypeId: entityIdOf(sourceTable),
      toEntityTypeId: entityIdOf(targetTable),
      cardinality: finding.cardinality,
      joinEvidence: {
        fromColumns: [...finding.candidate.sourceColumns],
        toColumns: [...finding.candidate.targetColumns],
        toTable: targetTable,
      },
      evidence: [metricEvidence(finding)],
    })
  }

  // 未通过判定的候选一律带原因进入草案：一句话说明「为什么没发布」。
  const blocked: [DraftIssue['status'], readonly RelationshipFinding[]][] = [
    ['needs_review', discovery.needsReview],
    ['unverified', discovery.unverified],
    ['rejected', discovery.rejected],
  ]
  for (const [status, findings] of blocked) {
    for (const finding of findings) {
      const item = relationshipIdOf(finding)
      skipped.push({ item, reason: `[${status}] ${finding.decision.reason}` })
      if (status !== 'rejected') openIssues.push({ issue: `${item}：[${status}] ${finding.decision.reason}`, status })
    }
  }
  for (const skip of discovery.skipped) skipped.push({ item: skip.candidateId, reason: skip.reason })

  // R13：未执行（超预算）与执行失败必须分开写进草案，且预算不完整要进 openIssues——
  // 「没跑」不能被读成「结构上不可能」，也不能让草案看起来是完整结论。
  for (const failure of discovery.probeFailures) {
    skipped.push({ item: failure.candidateId, reason: `[probe-failed] ${failure.reason}` })
  }
  for (const pending of discovery.overBudget) {
    skipped.push({ item: pending.candidateId, reason: `[over-budget] ${pending.reason}` })
  }
  if (discovery.budget.exhausted) {
    openIssues.push({
      issue:
        `探针预算耗尽（上限 ${discovery.budget.limit} 条唯一语句，已执行 ${discovery.budget.executed}、失败 ${discovery.budget.failed}、未执行 ${discovery.budget.overBudget}）：` +
        '本次关系发现结论不完整，未执行部分不得视为「没有关系」',
      status: 'skipped',
    })
  }
  if (discovery.budget.valueDomainIncomplete) {
    openIssues.push({
      issue: '值域兜底阶段因预算耗尽提前收尾：值域候选未跑完，相关关系可能缺失',
      status: 'skipped',
    })
  }

  // 缺失业务维度（规范 §8）是强制输出项：检测到引用语义但没有实体，只能报，不能编。
  for (const dimension of discovery.missingDimensions) {
    openIssues.push({
      issue: `缺失维度：${dimension.column} —— ${dimension.suggestion}`,
      status: 'missing_dimension',
    })
  }
  for (const entity of entityTypes) {
    if (entity.noPrimaryKey) {
      openIssues.push({
        issue: `表 ${entity.table} 无声明主键：实体候选为 unknown，未编造主键（规范 §5.1）`,
        status: 'unverified',
      })
    }
  }

  return {
    sourceId: options.sourceId,
    draftKind: 'deterministic-relationship-discovery',
    ...(options.basedOnSnapshotId ? { basedOnSnapshotId: options.basedOnSnapshotId } : {}),
    provenance: {
      engine: 'ontology-engine',
      engineVersion: options.engineVersion ?? ENGINE_VERSION,
      specVersion: options.specVersion ?? SPEC_VERSION,
      // 语义标注未启用（规范 §10 的前置条件未满足）：草案里不存在任何可被改写的展示字段。
      semanticModel: null,
      thresholds: options.thresholds,
      /** 探针预算账本（R13）：草案读者据此判断本次结论是否完整。 */
      probeBudget: discovery.budget,
    },
    entityTypes,
    relationshipTypes,
    metrics: [],
    skipped,
    openIssues,
  }
}