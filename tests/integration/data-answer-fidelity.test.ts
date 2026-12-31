/**
 * 打磨 1a：问数忠实度校验纯函数测试。
 * 覆盖方案 §3 1a 验收判据四类：数字编造被拦 / 0 行编结论被拦 / 合法改述放行 / 门不可用行为。
 */
import { describe, expect, it } from 'vitest'
import { checkDataAnswerFidelity, type DataQueryTrace } from '@boss-agent/knowledge'

const trace = (rows: ReadonlyArray<Record<string, unknown>>, rowCount = rows.length): DataQueryTrace => ({
  toolName: 'boss_agent_data_query', rows, rowCount,
})

describe('checkDataAnswerFidelity：数字编造被拦', () => {
  it('回复数字在结果行中找不到来源 → reject fabricated-number', () => {
    const outcome = checkDataAnswerFidelity(
      [trace([{ channel_code: 'app', '金额合计': 10 }, { channel_code: 'web', '金额合计': 20 }])],
      '本月线上渠道销售额为 12345 元， app 渠道 10 元，web 渠道 20 元。',
    )
    expect(outcome.kind).toBe('reject')
    if (outcome.kind === 'reject') {
      expect(outcome.violation).toBe('fabricated-number')
      expect(outcome.reason).toContain('12345')
    }
  })

  it('合法改述放行：千分位、舍入容忍、百分数换算', () => {
    const rows = [{ channel: 'app', total: 1234567.5 }, { channel: 'web', total: 98.765 }]
    expect(checkDataAnswerFidelity([trace(rows)], '总金额 1,234,567.5 元。').kind).toBe('pass')
    expect(checkDataAnswerFidelity([trace(rows)], 'app 渠道约 1234567.50 元。').kind).toBe('pass')
    // 98.765 → 98.77（舍入容忍 ≤0.01 绝对值）
    expect(checkDataAnswerFidelity([trace(rows)], 'web 渠道 98.77 元。').kind).toBe('pass')
  })

  it('analyze 工具字符串数字列也可作来源；行内整数按聚合口径放行', () => {
    const analyzeTrace: DataQueryTrace = { toolName: 'boss_agent_data_analyze', rows: [{ '平均库存': '42.5' }], rowCount: 1 }
    expect(checkDataAnswerFidelity([analyzeTrace], '平均库存 42.5。').kind).toBe('pass')
    expect(checkDataAnswerFidelity([analyzeTrace], '平均库存 43。').kind).toBe('reject')
  })

  it('0 行无数字回答放行；技术数字 0 不算编造', () => {
    expect(checkDataAnswerFidelity([trace([], 0)], '该条件下没有查询到数据。').kind).toBe('pass')
    expect(checkDataAnswerFidelity([trace([], 0)], '查询返回 0 行，未发现符合过滤条件的记录。').kind).toBe('pass')
  })

  it('时间表达豁免：年份/月份/日期不算业务数字，业务数字仍须溯源', () => {
    const rows = [{ '订单数': 4 }]
    expect(checkDataAnswerFidelity([trace(rows)], '2026 年 11 月共有 4 笔采购订单。').kind).toBe('pass')
    expect(checkDataAnswerFidelity([trace(rows)], '2026-11-05 当日共 4 笔。').kind).toBe('pass')
    expect(checkDataAnswerFidelity([trace(rows)], '11 月 5 日共 4 笔。').kind).toBe('pass')
    // 豁免只限时间表达：真正的业务数字仍被拦截。
    expect(checkDataAnswerFidelity([trace(rows)], '2026 年 11 月共有 6 笔采购订单。').kind).toBe('reject')
  })
})

describe('checkDataAnswerFidelity：0 行编结论被拦', () => {
  it('0 行却给出业务数字结论 → reject empty-fabrication', () => {
    const outcome = checkDataAnswerFidelity([trace([], 0)], '本月销售额为 50000 元，环比增长 12%。')
    expect(outcome.kind).toBe('reject')
    if (outcome.kind === 'reject') {
      expect(outcome.violation).toBe('empty-fabrication')
    }
  })

  it('fail-closed：本轮有问数调用但 trace 全部解析失败（no-query-context）→ reject', () => {
    const outcome = checkDataAnswerFidelity([], '销售额是 100 元。')
    expect(outcome.kind).toBe('reject')
    if (outcome.kind === 'reject') expect(outcome.violation).toBe('no-query-context')
  })
})

describe('checkDataAnswerFidelity：混合 turn 与边界', () => {
  it('truncated 部分行仍按可见行校验（可见行数字可溯源放行）', () => {
    const truncated = { toolName: 'boss_agent_data_query' as const, rows: [{ total: 100 }], rowCount: 5, truncated: true }
    expect(checkDataAnswerFidelity([truncated], '可见结果合计 100。').kind).toBe('pass')
    expect(checkDataAnswerFidelity([truncated], '总计 500。').kind).toBe('reject')
  })

  it('多个 trace 汇总来源：第二个调用的数字也可溯源', () => {
    const traces = [trace([{ a: 1 }]), trace([{ b: 250 }])]
    expect(checkDataAnswerFidelity(traces, 'A 为 1，B 为 250。').kind).toBe('pass')
    expect(checkDataAnswerFidelity(traces, 'B 为 251。').kind).toBe('reject')
  })
})
