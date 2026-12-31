/**
 * 关系发现 → 本体草案（W2 落地层）测试：用 ERP 黄金数据集的离线回放结果组装草案，
 * 逐条核对「草案里能发布的只有 accepted」「被拦下的都带原因」「身份键唯一且自洽」。
 *
 * 这里不重新判定任何关系——判定归 ontology-engine（有自己的测试）；本文件只验证
 * 翻译层没有把事实翻译错。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  buildDraftFromDiscovery,
  discoverRelationships,
  type OntologyDraft,
  type RateThresholds,
} from '@boss-agent/owner-web'
import type { SchemaSnapshot } from '@boss-agent/connector-core'

const DIR = new URL('../fixtures/ontology-generation/erp-demo-2026-11-24/', import.meta.url)
const read = <T>(file: string): T => JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as T

const dataset = read<{ thresholds: RateThresholds & { status: string } }>('dataset.json')
const snapshot = read<SchemaSnapshot>('schema-snapshot.json')
const recording = read<Record<string, Record<string, unknown> | null>>('profile-recording.json')

const thresholds: RateThresholds = {
  keyUniquenessMin: dataset.thresholds.keyUniquenessMin,
  matchRateRequiredMin: dataset.thresholds.matchRateRequiredMin,
  matchRateOptionalMin: dataset.thresholds.matchRateOptionalMin,
  nullRateMaxRequired: dataset.thresholds.nullRateMaxRequired,
  minSampleRows: dataset.thresholds.minSampleRows,
}

const profiler = async (sql: string): Promise<Record<string, unknown> | null> => {
  if (!(sql in recording)) throw new Error(`recording-miss:${sql}`)
  return recording[sql]!
}

const build = async (): Promise<OntologyDraft> => {
  const discovery = await discoverRelationships(snapshot, profiler, { thresholds })
  return buildDraftFromDiscovery(snapshot, discovery, { sourceId: 'boss-agent-erp-pg', thresholds })
}

describe('buildDraftFromDiscovery：发现结果 → 本体草案', () => {
  it('实体覆盖快照全部表；无声明主键的表如实标 noPrimaryKey，不编造主键', async () => {
    const draft = await build()
    expect(draft.entityTypes).toHaveLength(snapshot.tables.length)
    for (const entity of draft.entityTypes) {
      const table = snapshot.tables.find((t) => t.name === entity.table)!
      expect(entity.primaryKey).toEqual(table.primaryKey)
      expect(entity.noPrimaryKey === true).toBe(table.primaryKey.length === 0)
      // 每个物理列都要有属性映射，物化器才有东西可写
      expect(entity.properties.map((p) => p.column)).toEqual(table.columns.map((c) => c.name))
    }
    expect(draft.entityTypes.filter((e) => e.noPrimaryKey)).toHaveLength(3)
  })

  it('实体带非空结构证据与可复算置信度（proposeMapping 草案卫生检查的前置条件）', async () => {
    const draft = await build()
    for (const entity of draft.entityTypes) {
      expect(entity.evidence.length, entity.table).toBeGreaterThan(0)
      expect(entity.confidence).toBe(entity.noPrimaryKey ? 0.5 : 1)
    }
  })

  it('身份键唯一且两端都指向草案内的实体（规范 §9 第 1、3 条）', async () => {
    const draft = await build()
    const entityIds = new Set(draft.entityTypes.map((e) => e.entityTypeId))
    const relationshipIds = draft.relationshipTypes.map((r) => r.relationshipTypeId)
    expect(new Set(relationshipIds).size).toBe(relationshipIds.length)
    for (const relationship of draft.relationshipTypes) {
      expect(entityIds.has(relationship.fromEntityTypeId), relationship.relationshipTypeId).toBe(true)
      expect(entityIds.has(relationship.toEntityTypeId), relationship.relationshipTypeId).toBe(true)
      expect(relationship.joinEvidence.fromColumns).toHaveLength(relationship.joinEvidence.toColumns.length)
      expect(relationship.joinEvidence.toColumns.length).toBeGreaterThan(0)
    }
  })

  it('只发布 accepted：关系条数等于发现结果的 accepted 数，且逐条对应', async () => {
    const discovery = await discoverRelationships(snapshot, profiler, { thresholds })
    const draft = await build()
    expect(draft.relationshipTypes).toHaveLength(discovery.accepted.length)
    const published = new Set(draft.relationshipTypes.map((r) => r.relationshipTypeId))
    for (const finding of discovery.accepted) {
      expect(
        published.has(
          `${finding.candidate.sourceTable}__${finding.candidate.sourceColumns.join('_')}__${finding.candidate.targetTable}`,
        ),
      ).toBe(true)
    }
  })

  it('被拦下的候选全部带原因进入 skipped，非 rejected 的还进 openIssues（规范 §7.2）', async () => {
    const discovery = await discoverRelationships(snapshot, profiler, { thresholds })
    const draft = await build()
    const blocked = discovery.needsReview.length + discovery.unverified.length + discovery.rejected.length
    const explained = draft.skipped.filter((s) => /^\[(needs_review|unverified|rejected)\]/u.test(s.reason))
    expect(explained).toHaveLength(blocked)
    expect(draft.skipped.every((s) => s.reason.length > 0)).toBe(true)

    const issueStatuses = new Set(
      draft.openIssues.map((i) => (i.issue.startsWith('缺失维度') ? 'missing_dimension' : i.status)),
    )
    expect(issueStatuses.has('needs_review')).toBe(true)
    expect(issueStatuses.has('unverified')).toBe(true)
    expect(issueStatuses.has('missing_dimension')).toBe(true)
    // rejected 是硬否证，进 skipped 即可，不必占用评审队列
    expect(draft.openIssues.some((i) => i.status === 'rejected')).toBe(false)
  })

  it('缺失维度逐列进入 openIssues（规范 §8 强制输出）', async () => {
    const discovery = await discoverRelationships(snapshot, profiler, { thresholds })
    const draft = await build()
    for (const dimension of discovery.missingDimensions) {
      expect(
        draft.openIssues.some((i) => i.status === 'missing_dimension' && i.issue.includes(dimension.column)),
        dimension.column,
      ).toBe(true)
    }
  })

  it('语义通道保持关闭：草案不含任何可被改写的展示字段，semanticModel 为 null', async () => {
    const draft = await build()
    expect(draft.provenance.semanticModel).toBeNull()
    expect(Object.keys(draft.provenance)).toContain('thresholds')
    const json = JSON.stringify(draft)
    expect(json).not.toContain('displayName')
    expect(json).not.toContain('description')
  })

  it('确定性：同一发现结果组装两次，草案逐字节一致', async () => {
    const a = await build()
    const b = await build()
    expect(JSON.stringify(b)).toBe(JSON.stringify(a))
  })
})