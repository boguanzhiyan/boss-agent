/**
 * 问数忠实度校验（打磨方案批次 1a）。
 *
 * 目标：AI 对话把查询结果带出时，「回复中的数字必须能溯源到本轮查询结果」
 * 「0 行/空结果不得编造结论」。与知识四维复核（answer-review.ts）互补：
 * 知识复核走 LLM 判定，本模块是**确定性纯函数**——数字匹配与空结果约束
 * 可以机械验证，不需要模型 opinion，也不依赖复核器可用性。
 *
 * 三态语义：
 * - pass：全部数字可溯源（或正文无数字且无空结果违规）。
 * - reject：存在无来源数字（fabricated）或 0 行却给出业务数字结论（empty-fabrication）。
 *   reject 不可纠偏重试同类错误时按 fail-closed 处置由装配层决定。
 * - unavailable：正文形态无法解析（不该发生，防御保留），装配层按 fail-closed 处置。
 */

export type DataFidelityOutcome =
  | { kind: 'pass' }
  | { kind: 'reject'; violation: 'fabricated-number' | 'empty-fabrication' | 'no-query-context'; reason: string }
  | { kind: 'unavailable'; cause: string }

/** 一次成功问数调用的模型可见摘要（从 tool/result 信封提取）。 */
export interface DataQueryTrace {
  readonly toolName: 'boss_agent_data_query' | 'boss_agent_data_analyze'
  /** 返回行（已裁剪的模型可见行；列名即模型看到的列名）。 */
  readonly rows: ReadonlyArray<Record<string, unknown>>
  /** 查询是否有返回行。 */
  readonly rowCount: number
  /** 是否被截断（truncated=true 时模型只见到部分行，仍按可见行校验）。 */
  readonly truncated?: boolean
}

const NUMBER_IN_TEXT = /(?<![\w.])\d+(?:\.\d+)?(?![\w.]|[.,]\d)/gu
/** 千分位数字（1,234,567）：先归一化成无分隔形式再提取，避免被切碎。 */
const THOUSANDS = /(?<=\d),(?=\d{3}(\D|$))/gu
/**
 * 时间表达（年份/月份/日期）：属于提问上下文的时间引用而非业务数字结论。
 * 覆盖「2026 年 11 月」「2026年11月5日」「2026-11-05」「2026/11」「11 月 5 日」等形态。
 * 校验前先整体替换成占位符，避免年份月份被误判为编造数字。
 */
const DATE_EXPR =
  /\d{4}\s*年(?:\s*\d{1,2}\s*月)?(?:\s*\d{1,2}\s*日)?|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?|\d{1,2}\s*日/gu

/**
 * 从查询行里收集「合法数字来源」：每个单元格的数值、数值的常用变体
 * （千分位、百分数）。字符串单元格不产生数字来源——模型引用字符串列中的
 * 数字（如订单号）不算业务数字结论，不参与校验。
 */
function collectRowNumbers(rows: ReadonlyArray<Record<string, unknown>>): Set<number> {
  const sources = new Set<number>()
  for (const row of rows) {
    for (const value of Object.values(row)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        sources.add(value)
        continue
      }
      if (typeof value === 'string') {
        const parsed = Number(value)
        // 只把「整体就是数字」的字符串列当来源（聚合别名下 adapter 可能回字符串）。
        if (value.trim() !== '' && Number.isFinite(parsed) && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
          sources.add(parsed)
        }
      }
    }
  }
  return sources
}

/** 数值匹配容忍常见表达差异：千分位分隔、精度舍入到 2 位内、百分比形式。 */
function numberMatches(target: number, sources: Set<number>): boolean {
  if (sources.has(target)) return true
  const scaled = target * 100
  if (Number.isInteger(scaled) && sources.has(scaled)) return true // 12.3% ↔ 1230
  const divided = target / 100
  if (Number.isInteger(divided) && sources.has(divided)) return true // 1230 ↔ 12.3%
  for (const source of sources) {
    // 舍入容忍：|a-b| ≤ max(0.01, |b|*0.001)
    const tolerance = Math.max(0.01, Math.abs(source) * 0.001)
    if (Math.abs(target - source) <= tolerance) return true
  }
  return false
}

/**
 * 主校验入口。`traces` 是本 turn 全部成功问数调用的摘要；`answer` 是本轮
 * settled 助手回答。无问数调用时返回 no-query-context（装配层据此分流）。
 */
export function checkDataAnswerFidelity(
  traces: readonly DataQueryTrace[],
  answer: string,
): DataFidelityOutcome {
  if (traces.length === 0) {
    return { kind: 'reject', violation: 'no-query-context', reason: '回答含业务数字但本轮没有任何成功的问数调用' }
  }
  const successfulRows = traces.flatMap(trace => trace.rows)
  const sources = collectRowNumbers(successfulRows)
  const empty = traces.every(trace => trace.rowCount === 0)
  // 千分位归一化：1,234,567 → 1234567（保留小数点分隔与列表逗号语义）。
  // 时间表达豁免：年份/月份/日期属于提问上下文的时间引用，不是业务数字结论，
  // 合法改述（如「2026 年 11 月共有 4 笔」）不得因此被误拦。
  const normalized = answer.replace(THOUSANDS, '').replace(DATE_EXPR, '〈时间〉')

  // 规则 1：0 行/空结果不得出现业务数字结论（除行数 0 自身、limit/分页等技术数字）。
  if (empty) {
    const numbers = [...normalized.matchAll(NUMBER_IN_TEXT)].map(match => Number(match[0]))
    const meaningful = numbers.filter(value => value !== 0)
    if (meaningful.length > 0) {
      return {
        kind: 'reject', violation: 'empty-fabrication',
        reason: `查询返回 0 行，回答中的数字（${meaningful.slice(0, 3).join('、')}）无查询结果来源`,
      }
    }
    return { kind: 'pass' }
  }

  // 规则 2：正文中的业务数字必须可溯源到查询结果。
  const numbers = [...normalized.matchAll(NUMBER_IN_TEXT)].map(match => Number(match[0]))
  const fabricated = numbers.filter(value => !numberMatches(value, sources))
  if (fabricated.length > 0) {
    return {
      kind: 'reject', violation: 'fabricated-number',
      reason: `回答中的数字（${fabricated.slice(0, 3).join('、')}）在查询结果中找不到来源`,
    }
  }
  return { kind: 'pass' }
}
