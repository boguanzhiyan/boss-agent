/**
 * 批次 3a：诊所 SQLite 脏数据集（clinic-sqlite-2026-12-11）回放。
 *
 * 背景（docs/plans/nl-onboarding-fidelity-polish-plan.md §3 3a）：前两个黄金数据集
 * （ERP、零售）都在 1.0 满分档上通过，判定矩阵在 0.95–1.00 区间没有区分度数据。
 * 本数据集用可控脏数据（空值率阶梯 0/15%/40%、孤儿键、重复键、小样本表、复合键、
 * 值域巧合）给该区间提供真实标定输入。设计目标有三条硬线：
 * 1. 回放确定性：同一快照 + 同一探针录像跑两次逐字节一致（录像自洽：语句全覆盖）；
 * 2. FP = 0：值域巧合（courseNo/batchId → visitId）与命名令牌巧合（patientNo 等）
 *    一条都不得进 accepted；
 * 3. 边界锚点按黄金标签落位：matchRate 恰 0.95 的孤儿键关系被 0.98 下限拒绝、
 *    小样本目标（3/4/5 行）被 minSampleRows=5 拦下、空表只能 unverified。
 *
 * 黄金标签口径见 dataset.json notes：业务语义 + 数据实测，不由引擎产出反推。
 * 录像采集口径：真实数据面（产品 SqliteAdapter 受控只读探针），见 engine-result.json note。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  discoverRelationships,
  type DiscoveryResult,
  type RateThresholds,
} from '@boss-agent/owner-web'
import type { SchemaSnapshot } from '@boss-agent/connector-core'

const DIR = new URL('../fixtures/ontology-generation/clinic-sqlite-2026-12-11/', import.meta.url)
const read = <T>(file: string): T => JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as T

interface Label {
  sourceTable: string
  sourceColumns: string[]
  targetTable: string
  targetColumns: string[]
  status?: string
  note?: string
}
interface ClinicDataset {
  thresholds: RateThresholds & { status: string }
  expected: { relationships: Label[]; negativeTraps: Label[]; missingDimensions: { column: string }[] }
}

const dataset = read<ClinicDataset>('dataset.json')
const snapshot = read<SchemaSnapshot>('schema-snapshot.json')
const recording = read<Record<string, Record<string, unknown> | null>>('profile-recording.json')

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

const fourTuple = (r: Label): string => {
  const pairs = r.sourceColumns.map((source, index) => `${source}=>${r.targetColumns[index] ?? '?'}`).sort()
  return `${r.sourceTable}(${pairs.join(',')})->${r.targetTable}`
}
const findingKey = (f: DiscoveryResult['accepted'][number]): string =>
  fourTuple({
    sourceTable: f.candidate.sourceTable,
    sourceColumns: [...f.candidate.sourceColumns],
    targetTable: f.candidate.targetTable,
    targetColumns: [...f.candidate.targetColumns],
  })

describe('批次 3a：诊所 SQLite 脏数据集（clinic-sqlite-2026-12-11）回放', () => {
  it('快照确实是 SQLite 形态：14 张表、零声明外键、UNIQUE 业务键被捕获', () => {
    expect(snapshot.connectorKind).toBe('sqlite')
    expect(snapshot.tables).toHaveLength(14)
    expect(snapshot.tables.flatMap((t) => t.foreignKeys)).toHaveLength(0)
    const visits = snapshot.tables.find((t) => t.name === 'visits')
    expect(visits?.uniqueKeys).toContainEqual(['visitNo'])
    const patients = snapshot.tables.find((t) => t.name === 'patients')
    expect(patients?.uniqueKeys).toContainEqual(['patientNo'])
    const schedule = snapshot.tables.find((t) => t.name === 'doctor_schedule')
    expect(schedule?.primaryKey).toEqual(['doctorId', 'weekday'])
  })

  it('探针全部命中录像（录像自洽：回放不会发出采集时没有的语句；knownGap 除外）', async () => {
    const result = await run()
    // 已知缺口（dataset.json notes）：schedule_exceptions 复合键候选的 coverageSql
    // 行构造在 SQLite 方言下触发 "row value misused"——采集时引擎真实抛错、回放同样
    // 失败，这是方言缺陷的回归探针，如实保留；除此之外不得有任何探针失败。
    expect(result.probeFailures).toHaveLength(1)
    expect(result.probeFailures[0]!.candidateId).toBe('rel_schedule_exceptions__doctorId_weekday__doctor_schedule__doctorId_weekday')
    expect(result.probeFailures[0]!.reason).toMatch(/recording-miss/u)
    expect(result.skipped.filter((s) => s.reason.includes('探针失败'))).toHaveLength(0)
  })

  it('确定性：同一快照 + 同一录像跑两次，结果逐字节一致', async () => {
    const a = await run()
    const b = await run()
    expect(JSON.stringify(b)).toBe(JSON.stringify(a))
  })

  it('误报为 0：accepted 的四元组一条都不得是负样本陷阱', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    const leaked = dataset.expected.negativeTraps.map(fourTuple).filter((key) => accepted.has(key))
    expect(leaked).toEqual([])
    // 值域巧合陷阱（courseNo / batchId → visitId）尤其不得 accepted
    for (const key of ['prescriptions(courseNo=>visitId)->visits', 'import_batches(batchId=>visitId)->visits']) {
      expect(accepted.has(key)).toBe(false)
    }
  })

  it('召回：黄金标签里 status=accepted 的关系必须全部落在 accepted', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    const expected = dataset.expected.relationships.filter((r) => r.status === 'accepted')
    const missed = expected.map(fourTuple).filter((key) => !accepted.has(key))
    expect(expected.length).toBeGreaterThanOrEqual(9)
    expect(missed).toEqual([])
  })

  it('空值率阶梯（0/15%/40%）与稀疏可选策略：三档全部 needs_review 且带 0.95–1.00 区间指标', async () => {
    const result = await run()
    const review = new Set(result.needsReview.map(findingKey))
    const accepted = new Set(result.accepted.map(findingKey))
    // 15% 中档 ×2 与 40% 高档：稀疏可选策略下都不放行也不丢弃
    for (const rel of [
      { sourceTable: 'lab_results', sourceColumns: ['visitNo'], targetTable: 'visits', targetColumns: ['visitNo'] },
      { sourceTable: 'patients', sourceColumns: ['homeDeptId'], targetTable: 'departments', targetColumns: ['deptId'] },
      { sourceTable: 'visits', sourceColumns: ['deptId'], targetTable: 'departments', targetColumns: ['deptId'] },
    ] as Label[]) {
      const key = fourTuple(rel)
      expect(review.has(key)).toBe(true)
      expect(accepted.has(key)).toBe(false)
      const finding = result.needsReview.find((f) => findingKey(f) === key)
      const metrics = finding!.metrics
      expect(metrics.nullRate).toBeGreaterThan(0.02)
      expect(metrics.matchRateNonNull).toBe(1)
      expect(finding!.decision.reason).toMatch(/可选引用待确认/u)
    }
    // 阶梯的数值本身要被真实探到：0.154 / 0.150 / 0.400（区分度数据，供阈值标定引用）
    const nullRateOf = (key: string): number => {
      const finding = result.needsReview.find((f) => findingKey(f) === key)
      return finding!.metrics.nullRate
    }
    expect(nullRateOf(fourTuple({ sourceTable: 'lab_results', sourceColumns: ['visitNo'], targetTable: 'visits', targetColumns: ['visitNo'] }))).toBeCloseTo(2 / 13, 5)
    expect(nullRateOf(fourTuple({ sourceTable: 'patients', sourceColumns: ['homeDeptId'], targetTable: 'departments', targetColumns: ['deptId'] }))).toBeCloseTo(6 / 40, 5)
    expect(nullRateOf(fourTuple({ sourceTable: 'visits', sourceColumns: ['deptId'], targetTable: 'departments', targetColumns: ['deptId'] }))).toBeCloseTo(16 / 40, 5)
  })

  it('判定矩阵边界锚点：matchRate 恰 0.95 的孤儿键必选关系被 0.98 下限拒绝', async () => {
    const result = await run()
    const rejected = new Set(result.rejected.map(findingKey))
    const expected = dataset.expected.relationships.filter((r) => r.status === 'rejected')
    expect(expected.length).toBe(2)
    for (const rel of expected) {
      expect(rejected.has(fourTuple(rel))).toBe(true)
      const finding = result.rejected.find((f) => findingKey(f) === fourTuple(rel))
      expect(finding!.metrics.matchRate).toBeCloseTo(0.95, 5)
      expect(finding!.decision.reason).toMatch(/0\.98/u)
    }
    // 边界敏感性：任何阈值组合都不得让它们进 accepted（本轮阈值下）
    const accepted = new Set(result.accepted.map(findingKey))
    for (const rel of expected) expect(accepted.has(fourTuple(rel))).toBe(false)
  })

  it('小样本门槛：目标 3 行 / 4 行的必选关系落 needs_review，目标 5 行（恰在门槛上）放行', async () => {
    const result = await run()
    const review = new Set(result.needsReview.map(findingKey))
    const accepted = new Set(result.accepted.map(findingKey))
    // visits.slotId → appointment_slots（4 行）与 referrals.batchId → import_batches（3 行）
    expect(review.has(fourTuple({ sourceTable: 'visits', sourceColumns: ['slotId'], targetTable: 'appointment_slots', targetColumns: ['slotId'] }))).toBe(true)
    expect(review.has(fourTuple({ sourceTable: 'referrals', sourceColumns: ['batchId'], targetTable: 'import_batches', targetColumns: ['batchId'] }))).toBe(true)
    // appointment_slots.deptId → departments（目标 5 行 = 门槛值，不拦截）
    expect(accepted.has(fourTuple({ sourceTable: 'appointment_slots', sourceColumns: ['deptId'], targetTable: 'departments', targetColumns: ['deptId'] }))).toBe(true)
  })

  it('值域巧合陷阱封顶 needs_review（仅值域证据不得自动发布）', async () => {
    const result = await run()
    const review = new Set(result.needsReview.map(findingKey))
    const accepted = new Set(result.accepted.map(findingKey))
    for (const key of ['prescriptions(courseNo=>visitId)->visits', 'import_batches(batchId=>visitId)->visits', 'referrals(batchId=>batchId)->import_batches']) {
      expect(review.has(key)).toBe(true)
      expect(accepted.has(key)).toBe(false)
      const finding = result.needsReview.find((f) => findingKey(f) === key)
      expect(finding!.decision.reason).toMatch(/仅值域证据|样本量不足/u)
    }
  })

  it('空表关系只能 unverified（audit_events 是空表；同列命中两个声明键各一条）', async () => {
    const result = await run()
    const unverified = new Set(result.unverified.map(findingKey))
    expect(unverified.has(fourTuple({ sourceTable: 'audit_events', sourceColumns: ['patient_id'], targetTable: 'patients', targetColumns: ['patientId'] }))).toBe(true)
    expect(unverified.has(fourTuple({ sourceTable: 'audit_events', sourceColumns: ['patient_id'], targetTable: 'patients', targetColumns: ['patientNo'] }))).toBe(true)
    const expected = dataset.expected.relationships.filter((r) => r.status === 'unverified')
    expect(expected.length).toBe(2)
    for (const rel of expected) expect(unverified.has(fourTuple(rel))).toBe(true)
  })

  it('重复键陷阱：源侧重复（visit_mirrors.visitNo 5 行 3 值）不阻止真实引用通过，也不产生假目标', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    // 真实引用照常通过（重复的是源侧，不是目标键）
    expect(accepted.has(fourTuple({ sourceTable: 'visit_mirrors', sourceColumns: ['visitNo'], targetTable: 'visits', targetColumns: ['visitNo'] }))).toBe(true)
    // 不存在任何指向 visit_mirrors 的 accepted（补录镜像不是被引用的实体）
    for (const f of result.accepted) expect(f.candidate.targetTable).not.toBe('visit_mirrors')
  })

  it('负样本陷阱按黄金标签落位：一条不进 accepted（needs_review 仅限设计为值域巧合封顶的两条半）', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    const review = new Set(result.needsReview.map(findingKey))
    // 值域巧合陷阱的期望档位是 needs_review（仅值域证据/小样本封顶）：referrals.batchId
    // → import_batches、import_batches.batchId → visits.visitId、prescriptions.courseNo → visits.visitId
    const valueCoincidence = new Set([
      'referrals(batchId=>batchId)->import_batches',
      'import_batches(batchId=>visitId)->visits',
      'prescriptions(courseNo=>visitId)->visits',
    ])
    for (const trap of dataset.expected.negativeTraps) {
      const key = fourTuple(trap)
      expect(accepted.has(key)).toBe(false)
      if (valueCoincidence.has(key)) continue
      // 其余陷阱（类型不兼容的除外——那在 skipped）在数据面 0 匹配：期望在 rejected
      const skippedIds = new Set(result.skipped.map((s) => s.candidateId))
      const candidateId = `rel_${trap.sourceTable}__${trap.sourceColumns.join('_')}__${trap.targetTable}__${trap.targetColumns.join('_')}`
      if (skippedIds.has(candidateId)) continue
      expect(review.has(key)).toBe(false)
    }
  })

  it('缺失维度与黄金标签完全一致（含孤儿键拒绝后的反报与召回缺口）', async () => {
    const result = await run()
    const detected = result.missingDimensions.map((m) => m.column).sort()
    const declared = dataset.expected.missingDimensions.map((m) => m.column).sort()
    expect(detected).toEqual(declared)
    expect(detected).toContain('referrals.duplicateOfNo')
  })

  it('knownGap 如实记录：复合键候选因 SQLite 方言缺陷探针失败，不得出现在 accepted', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    expect(accepted.has(fourTuple({ sourceTable: 'schedule_exceptions', sourceColumns: ['doctorId', 'weekday'], targetTable: 'doctor_schedule', targetColumns: ['doctorId', 'weekday'] }))).toBe(false)
    // 复合键成员列的单列引用不受影响（同轮已 accepted）
    expect(accepted.has(fourTuple({ sourceTable: 'schedule_exceptions', sourceColumns: ['doctorId'], targetTable: 'doctors', targetColumns: ['doctorId'] }))).toBe(true)
  })

  it('每条非 accepted 的候选都带理由：不确定性必须可解释', async () => {
    const result = await run()
    for (const finding of [...result.needsReview, ...result.unverified, ...result.rejected]) {
      expect(finding.decision.reason.length).toBeGreaterThan(0)
    }
    for (const skip of result.skipped) expect(skip.reason.length).toBeGreaterThan(0)
  })
})
