/**
 * R13 探针预算（主用户 2026-11-24 第二批授权）：探针量必须有明确上界。
 *
 * 验收口径：
 * - 单次最多 5,000 条**唯一**语句（默认值），单条最长 3 秒；
 * - 预算耗尽必须显式标记：`exhausted=true` + 未执行候选逐条进 `overBudget`，
 *   绝不允许伪装成 unverified 后给出「完整结论」；
 * - 已执行 / 失败 / 超预算三类分开计数；
 * - 引擎侧单条时限是兜底：超时如实记失败，不当作「查了但没有证据」。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PROBE_BUDGET,
  ProbeBudget,
  ProbeBudgetExhaustedError,
  discoverRelationships,
  type DiscoveryResult,
  type EngineProfiler,
  type RateThresholds,
} from '@boss-agent/owner-web'
import type { SchemaSnapshot } from '@boss-agent/connector-core'

const DIR = new URL('../fixtures/ontology-generation/erp-demo-2026-11-24/', import.meta.url)
const read = <T>(file: string): T => JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as T

const snapshot = read<SchemaSnapshot>('schema-snapshot.json')
const recording = read<Record<string, Record<string, unknown> | null>>('profile-recording.json')
const thresholds = read<{ thresholds: RateThresholds }>('dataset.json').thresholds

const candidateIdsOf = (findings: DiscoveryResult['accepted']): Set<string> =>
  new Set(findings.map((finding) => finding.candidate.candidateId))

describe('R13：探针预算账本（纯逻辑）', () => {
  it('默认上限是 5,000 条唯一语句 / 单条 3 秒', () => {
    expect(DEFAULT_PROBE_BUDGET.maxStatements).toBe(5_000)
    expect(DEFAULT_PROBE_BUDGET.statementTimeoutMs).toBe(3_000)
  })

  it('重复语句只计一次；超过上限抛哨兵并标记耗尽', () => {
    const budget = new ProbeBudget({ maxStatements: 2, statementTimeoutMs: 3_000 })
    budget.admit('SELECT 1')
    budget.admit('SELECT 1')
    budget.admit('SELECT 2')
    expect(budget.uniqueStatements).toBe(2)
    expect(budget.exhausted).toBe(false)
    expect(() => budget.admit('SELECT 3')).toThrow(ProbeBudgetExhaustedError)
    expect(budget.exhausted).toBe(true)
    // 已计入的语句仍然放行（去重后不占新额度）
    expect(() => budget.admit('SELECT 1')).not.toThrow()
    expect(budget.summary()).toMatchObject({ limit: 2, uniqueStatements: 2, exhausted: true })
  })

  it('非法预算直接失败（不静默取默认值）', () => {
    expect(() => new ProbeBudget({ maxStatements: 0 })).toThrow(/probe-budget-invalid/u)
    expect(() => new ProbeBudget({ statementTimeoutMs: -1 })).toThrow(/probe-budget-invalid/u)
  })
})

describe('R13：预算在真实数据集上严格封顶（ERP 黄金数据集回放）', () => {
  it('maxStatements=40：唯一语句不超过 40，超预算候选显式登记且不混入任何判定', async () => {
    const sent = new Set<string>()
    const profiler: EngineProfiler = async (statement) => {
      sent.add(statement)
      return recording[statement] ?? null
    }
    const result = await discoverRelationships(snapshot, profiler, {
      thresholds,
      probeBudget: { maxStatements: 40, statementTimeoutMs: 3_000 },
    })
    // 唯一语句严格封顶（去重后的真实探针量）
    expect(sent.size).toBeLessThanOrEqual(40)
    expect(result.budget.limit).toBe(40)
    expect(result.budget.uniqueStatements).toBeLessThanOrEqual(40)
    expect(result.budget.exhausted).toBe(true)
    // 超预算候选必须逐条出现，并带「未执行」的原因
    expect(result.overBudget.length).toBeGreaterThan(0)
    for (const pending of result.overBudget) {
      expect(pending.reason).toMatch(/探针预算耗尽/u)
      expect(pending.reason).toMatch(/未执行/u)
    }
    // 未执行的候选不得出现在任何判定里（accepted / needs_review / unverified / rejected）
    const judged = new Set([
      ...candidateIdsOf(result.accepted),
      ...candidateIdsOf(result.needsReview),
      ...candidateIdsOf(result.unverified),
      ...candidateIdsOf(result.rejected),
    ])
    for (const pending of result.overBudget) expect(judged.has(pending.candidateId)).toBe(false)
    // 三类计数自洽：执行过的探针要么成功要么失败；超预算至少有一条被拒
    expect(result.budget.executed + result.budget.failed).toBeGreaterThan(0)
    expect(result.budget.overBudget).toBeGreaterThanOrEqual(1)
  })

  it('不给预算时按默认上限跑完（数据集本身远小于 5,000 条，不得耗尽）', async () => {
    const sent = new Set<string>()
    const result = await discoverRelationships(
      snapshot,
      async (statement) => {
        sent.add(statement)
        return recording[statement] ?? null
      },
      { thresholds },
    )
    expect(sent.size).toBeLessThan(DEFAULT_PROBE_BUDGET.maxStatements)
    expect(result.budget).toMatchObject({ limit: 5_000, statementTimeoutMs: 3_000, exhausted: false })
  })
})

describe('R13：引擎侧单条时限兜底', () => {
  const tinySnapshot: SchemaSnapshot = {
    connectorKind: 'postgres',
    sourceId: 'budget-test',
    capturedAt: new Date(0).toISOString(),
    tables: [
      {
        name: 'orders',
        columns: [
          { name: 'id', dataType: 'integer', nullable: false, autoIncrement: true, defaultValue: null },
          { name: 'customer_id', dataType: 'integer', nullable: true, autoIncrement: false, defaultValue: null },
        ],
        primaryKey: ['id'],
        foreignKeys: [{
          name: 'orders_customer_fk',
          columns: ['customer_id'],
          referencedTable: 'customers',
          referencedColumns: ['id'],
        }],
        indexes: ['orders_pkey'],
        uniqueKeys: [],
      },
      {
        name: 'customers',
        columns: [
          { name: 'id', dataType: 'integer', nullable: false, autoIncrement: true, defaultValue: null },
          { name: 'name', dataType: 'text', nullable: true, autoIncrement: false, defaultValue: null },
        ],
        primaryKey: ['id'],
        foreignKeys: [],
        indexes: ['customers_pkey'],
        uniqueKeys: [],
      },
    ],
  }

  it('探针挂住超过时限：记为失败（probe-deadline-exceeded），不当作「查了没证据」', async () => {
    const started = Date.now()
    const result = await discoverRelationships(
      tinySnapshot,
      () => new Promise(() => undefined),
      {
        thresholds,
        enableValueDomain: false,
        probeBudget: { maxStatements: 100, statementTimeoutMs: 30 },
      },
    )
    // 时限生效：不会一直等到测试超时
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(result.probeFailures.length).toBeGreaterThan(0)
    expect(result.probeFailures[0]?.reason).toMatch(/probe-deadline-exceeded/u)
    expect(result.budget.failed).toBeGreaterThan(0)
    expect(result.budget.exhausted).toBe(false)
    // 失败 ≠ 判定：该候选不出现在 unverified / accepted 里
    const judged = new Set([
      ...candidateIdsOf(result.accepted),
      ...candidateIdsOf(result.unverified),
      ...candidateIdsOf(result.needsReview),
      ...candidateIdsOf(result.rejected),
    ])
    expect(judged.has(result.probeFailures[0]!.candidateId)).toBe(false)
  })
})