/**
 * W2 确定性关系发现 Engine：ERP 黄金数据集回放测试（离线、可重复）。
 *
 * 数据集：tests/fixtures/ontology-generation/erp-demo-2026-11-24/
 *  - schema-snapshot.json   从 boss_agent_erp.erp 抓取的结构快照（无声明外键、无产品/供应商主数据）
 *  - profile-recording.json 300 条探针语句 → 首行的录像，回放时不连云
 *  - dataset.json           人工标注的正/负样本、异常与缺失维度（黄金标签）
 *
 * 这里断言的是**业务语义**（误报为 0、召回达标、负样本不得通过），不是把引擎
 * 现有输出抄成期望值——否则回归测试只能证明「代码没变」，证明不了「判断对」。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  buildStructuralCandidates,
  discoverRelationships,
  type DiscoveryResult,
  type RateThresholds,
} from '@boss-agent/owner-web'
import type { SchemaSnapshot } from '@boss-agent/connector-core'

const DIR = new URL('../fixtures/ontology-generation/erp-demo-2026-11-24/', import.meta.url)
const read = <T>(file: string): T => JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as T

interface LabeledRelationship {
  sourceTable: string
  sourceColumns: string[]
  targetTable: string
  targetColumns: string[]
  status: string
  cardinality?: string
  note?: string
}

interface Dataset {
  datasetId: string
  thresholds: RateThresholds & { status: string }
  expected: {
    entities: { table: string; primaryKey: string[] }[]
    relationships: LabeledRelationship[]
  }
  negative: LabeledRelationship[]
  anomalies: { table: string; kind: string; column?: string; note: string }[]
  missingDimensions: { dimension: string; evidenceColumns: string[]; covered?: string[]; status: string }[]
}

const dataset = read<Dataset>('dataset.json')
const snapshot = read<SchemaSnapshot>('schema-snapshot.json')
const recording = read<Record<string, Record<string, unknown> | null>>('profile-recording.json')

/**
 * 四元组的规范键：复合键的列顺序不承载语义（结构门槛只要求「列集合 = 主键」），
 * 所以按 `源列→目标列` 配对后排序，避免 `(material_id,batch_no)` 与主键声明顺序
 * `(batch_no,material_id)` 被当成两条不同的关系。
 */
const fourTuple = (r: {
  sourceTable: string
  sourceColumns: readonly string[]
  targetTable: string
  targetColumns: readonly string[]
}): string => {
  const pairs = r.sourceColumns
    .map((source, index) => `${source}=>${r.targetColumns[index] ?? '?'}`)
    .sort()
  return `${r.sourceTable}(${pairs.join(',')})->${r.targetTable}`
}

const candidateIdOf = (r: {
  sourceTable: string
  sourceColumns: readonly string[]
  targetTable: string
  targetColumns: readonly string[]
}): string =>
  `rel_${r.sourceTable}__${r.sourceColumns.join('_')}__${r.targetTable}__${r.targetColumns.join('_')}`

const findingKey = (f: DiscoveryResult['accepted'][number]): string =>
  fourTuple({
    sourceTable: f.candidate.sourceTable,
    sourceColumns: f.candidate.sourceColumns,
    targetTable: f.candidate.targetTable,
    targetColumns: f.candidate.targetColumns,
  })

/** 回放探针：录像里没有的语句直接失败，保证数据集自洽且不偷偷连云。 */
const replayProfiler = async (sql: string): Promise<Record<string, unknown> | null> => {
  if (!(sql in recording)) throw new Error(`recording-miss:${sql}`)
  return recording[sql]!
}

const thresholds: RateThresholds = {
  keyUniquenessMin: dataset.thresholds.keyUniquenessMin,
  matchRateRequiredMin: dataset.thresholds.matchRateRequiredMin,
  matchRateOptionalMin: dataset.thresholds.matchRateOptionalMin,
  nullRateMaxRequired: dataset.thresholds.nullRateMaxRequired,
  minSampleRows: dataset.thresholds.minSampleRows,
}

const run = (): Promise<DiscoveryResult> => discoverRelationships(snapshot, replayProfiler, { thresholds })

const expectedAccepted = dataset.expected.relationships.filter((r) => r.status === 'accepted')
const expectedUnverified = dataset.expected.relationships.filter((r) => r.status === 'unverified')

describe('ERP 黄金数据集：回放', () => {
  it('结构快照覆盖 15 张表，且确实没有声明外键与唯一约束（真实企业库形态）', () => {
    expect(snapshot.tables).toHaveLength(15)
    expect(snapshot.tables.flatMap((t) => t.foreignKeys)).toHaveLength(0)
  })

  it('录像自洽：数据集声明的阈值生效，探针全部命中录像', async () => {
    const result = await run()
    expect(result.skipped.filter((s) => s.reason.includes('探针失败'))).toHaveLength(0)
  })

  it('确定性：同一快照 + 同一录像跑两次，结果逐字节一致', async () => {
    const a = await run()
    const b = await run()
    expect(JSON.stringify(b)).toBe(JSON.stringify(a))
  })

  it('误报为 0：accepted 的每个四元组都必须是黄金标签里的 accepted', async () => {
    const result = await run()
    const golden = new Set(expectedAccepted.map(fourTuple))
    const falsePositives = result.accepted.map(findingKey).filter((key) => !golden.has(key))
    expect(falsePositives).toEqual([])
  })

  it('召回 ≥ 0.9：黄金标签的 accepted 必须被抓到', async () => {
    const result = await run()
    const found = new Set(result.accepted.map(findingKey))
    const missed = expectedAccepted.map(fourTuple).filter((key) => !found.has(key))
    const recall = 1 - missed.length / expectedAccepted.length
    expect(missed).toEqual([])
    expect(recall).toBeGreaterThanOrEqual(0.9)
  })

  it('负样本一条都不得进入 accepted', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    const leaked = dataset.negative.map(fourTuple).filter((key) => accepted.has(key))
    expect(leaked).toEqual([])
  })

  it('被结构门槛生成过的负样本必须落到 rejected，且带着可解释的理由', async () => {
    const result = await run()
    const rejected = new Map(result.rejected.map((f) => [findingKey(f), f.decision.reason]))
    const structural = new Set(buildStructuralCandidates(snapshot).map((c) => c.candidateId))
    for (const negative of dataset.negative) {
      if (!structural.has(candidateIdOf(negative))) continue
      const reason = rejected.get(fourTuple(negative))
      expect(reason, `结构性负样本既未拒绝也未说明：${fourTuple(negative)}`).toBeTruthy()
      expect(reason!.length).toBeGreaterThan(0)
    }
  })

  it('每个非 accepted 的候选都带理由：不确定性必须可解释，不得静默丢弃', async () => {
    const result = await run()
    for (const finding of [...result.needsReview, ...result.unverified, ...result.rejected]) {
      expect(finding.decision.reason.length, `${findingKey(finding)} 无理由`).toBeGreaterThan(0)
    }
    for (const skip of result.skipped) expect(skip.reason.length).toBeGreaterThan(0)
  })

  it('实体注册表与结构快照逐表一致（无声明主键的表不得编造主键）', () => {
    expect(dataset.expected.entities).toHaveLength(snapshot.tables.length)
    for (const entity of dataset.expected.entities) {
      const table = snapshot.tables.find((t) => t.name === entity.table)
      expect(table, `快照缺表：${entity.table}`).toBeDefined()
      expect(entity.primaryKey).toEqual(table!.primaryKey)
    }
  })

  it('空表只能给 unverified，不得自动发布', async () => {
    const result = await run()
    const unverified = new Set(result.unverified.map(findingKey))
    const accepted = new Set(result.accepted.map(findingKey))
    for (const rel of expectedUnverified) {
      expect(unverified.has(fourTuple(rel)), `空表关系未落到 unverified：${fourTuple(rel)}`).toBe(true)
      expect(accepted.has(fourTuple(rel))).toBe(false)
    }
  })

  it('缺失维度与黄金标签完全一致（含产品主数据的部分覆盖）', async () => {
    const result = await run()
    const detected = new Set(result.missingDimensions.map((m) => m.column))
    const declared = new Set(dataset.missingDimensions.flatMap((d) => d.evidenceColumns))
    expect([...detected].sort()).toEqual([...declared].sort())
    // 被 accepted 覆盖的列不得再报缺失
    for (const covered of dataset.missingDimensions.flatMap((d) => d.covered ?? [])) {
      expect(detected.has(covered), `已覆盖列被误报为缺失维度：${covered}`).toBe(false)
    }
  })

  it('每条候选的目标列组都等于目标表声明主键（结构门槛），基数只是提示值', async () => {
    const result = await run()
    for (const finding of [...result.accepted, ...result.needsReview, ...result.rejected]) {
      const target = snapshot.tables.find((t) => t.name === finding.candidate.targetTable)
      expect(target, `目标表不存在：${finding.candidate.targetTable}`).toBeDefined()
      expect([...finding.candidate.targetColumns].sort()).toEqual([...target!.primaryKey].sort())
      expect(['1:1', 'N:1']).toContain(finding.cardinality)
    }
  })

  // anomalies 里登记的 sparse_optional_fk：material_batches.inspection_id 只有 3/12 行填写，
  // 非空部分 100% 匹配。它把「按全部行计 matchRate」与「可选关系」两种口径的冲突变成
  // 一条可执行断言，供主用户裁决时直接切换策略验证。
  const SPARSE = fourTuple({
    sourceTable: 'material_batches',
    sourceColumns: ['inspection_id'],
    targetTable: 'quality_inspections',
    targetColumns: ['inspection_id'],
  })

  it('稀疏可选引用：默认 review 降级为 needs_review（optional），显式 strict 仍拒绝；两者都不改变自动发布集合', async () => {
    const byDefault = await run()
    const strict = await discoverRelationships(snapshot, replayProfiler, {
      thresholds,
      sparseReferencePolicy: 'strict',
    })

    const demoted = byDefault.needsReview.find((f) => findingKey(f) === SPARSE)
    expect(demoted, '默认 review 策略下应降级为 needs_review').toBeDefined()
    expect(demoted!.decision.optional).toBe(true)
    expect(demoted!.metrics.nullRate).toBeGreaterThan(0.7)
    expect(demoted!.metrics.matchRateNonNull).toBe(1)

    expect(strict.rejected.map(findingKey)).toContain(SPARSE)
    expect(strict.needsReview.map(findingKey)).not.toContain(SPARSE)

    // 分流策略变更不得改变任何自动发布项：accepted 集合逐条相等
    expect(byDefault.accepted.map(findingKey).sort()).toEqual(strict.accepted.map(findingKey).sort())
  })
})