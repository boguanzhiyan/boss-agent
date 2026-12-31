/**
 * MySQL 受控只读查询执行（EIP P2）。
 *
 * 安全边界（adapter 层强制，不信任上层）：
 * - 仅接受 ControlledQueryPlan：语句由计划层模板化生成，本层再次校验
 *   SELECT-only / 单语句 / 禁副作用函数 / 禁注释伪造（mask 校验，对齐
 *   connector-sqlite 的 maskSql 范式）；
 * - 参数化：值全部经占位符绑定，语句中禁止出现字面量引号外的参数注入面；
 * - 强制 LIMIT 包装：外层包 `SELECT * FROM (…) AS boss_agent_readonly LIMIT n`，
 *   防计划层遗漏 LIMIT 导致全表回吐；
 * - 查询超时：连接级 `max_execution_time`（毫秒，MySQL 5.7+ SELECT 生效）
 *   + 驱动层超时兜底；
 * - 行数上限 1..10000（对齐 connector-sqlite 口径）。
 */
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { classifyMysqlError, kindError, type MysqlConnectionConfig } from './config.js'
import type { ControlledQueryPlan, QueryParam, QueryResult } from '@boss-agent/connector-core'

const FORBIDDEN_TOKENS =
  /\b(?:insert|update|delete|create|drop|alter|replace|truncate|rename|grant|revoke|set|call|load|outfile|infile|handler|lock|unlock|optimize|analyze|flush|reset|shutdown|kill|prepare|execute|deallocate|information_schema|mysql\.)\b/iu

/** 读连接会话参数：只读模式 + SELECT 超时（毫秒）。 */
export const READONLY_SESSION_STATEMENTS = [
  'SET SESSION TRANSACTION READ ONLY',
  'SET SESSION max_execution_time=:timeoutMs',
  'SET SESSION sql_safe_updates=1',
] as const

/** 语句安全校验：SELECT 单语句、无注释伪造、无副作用 token。返回脱敏文本用于日志。 */
export function validateReadonlyStatement(statement: string): string {
  if (typeof statement !== 'string' || statement.length === 0 || statement.length > 100_000 || statement.includes('\0')) {
    throw kindError('bad-response', 'mysql-statement-invalid')
  }
  const masked = maskSql(statement).trim()
  if (!/^select\b/iu.test(masked)) throw kindError('bad-response', 'mysql-select-required')
  if (masked.includes(';')) throw kindError('bad-response', 'mysql-single-statement-required')
  // token 校验同时作用于脱敏文本与原文：块注释被 maskSql 抹平后其内容不可见，
  // 但注释内容仍会被服务端解析——FORBIDDEN 词出现在注释里同样拒绝。
  if (FORBIDDEN_TOKENS.test(masked) || FORBIDDEN_TOKENS.test(statement)) {
    throw kindError('bad-response', 'mysql-forbidden-token')
  }
  if (/@{1,2}/u.test(masked)) throw kindError('bad-response', 'mysql-user-variable-denied')
  return masked
}

/** 参数校验：仅标量；防对象/数组注入。 */
export function validateParams(params: readonly QueryParam[]): unknown[] {
  return params.map((param) => {
    if (param === null) return null
    const type = typeof param
    if (type === 'number' || type === 'string' || type === 'bigint') return param
    if (type === 'boolean') return param ? 1 : 0
    throw kindError('bad-response', 'mysql-param-type-denied')
  })
}

/** LIMIT 包装：n 已由 config clamp 校验（1..10000）。 */
export function wrapWithLimit(statement: string, maxRows: number): string {
  const n = Math.floor(maxRows)
  if (!Number.isSafeInteger(n) || n < 1 || n > 10_000) throw kindError('bad-response', 'mysql-max-rows-invalid')
  return `SELECT * FROM (${statement}) AS boss_agent_readonly LIMIT ${n}`
}

/**
 * 生效查询超时（R12）：`min(plan.timeoutMs, connection.queryTimeoutMs)`。
 * 连接级值是本连接允许的上限，计划只能更严（此前 plan.timeoutMs 从不读取）。
 */
export function effectiveQueryTimeout(planTimeoutMs: number | undefined, connectionQueryTimeoutMs: number): number {
  const connection = Math.max(1, Math.floor(connectionQueryTimeoutMs))
  const planned = typeof planTimeoutMs === 'number' && Number.isFinite(planTimeoutMs) && planTimeoutMs > 0
    ? Math.max(1, Math.floor(planTimeoutMs))
    : connection
  return Math.min(planned, connection)
}

/** 生效行数上限（R12）：`min(plan.maxRows, connection.maxRows)`——连接级 maxRows 必须真正约束返回量。 */
export function effectiveMaxRows(planMaxRows: number, connectionMaxRows: number): number {
  const planned = Math.floor(planMaxRows)
  if (!Number.isSafeInteger(planned) || planned < 1) throw kindError('bad-response', 'mysql-max-rows-invalid')
  return Math.min(planned, Math.floor(connectionMaxRows), 10_000)
}

export async function executeReadonlyQuery(
  pool: Pool,
  config: MysqlConnectionConfig,
  plan: ControlledQueryPlan,
): Promise<QueryResult> {
  // 校验仍走脱敏文本（token 检查同时作用于原文）；但执行必须用原语句——
  // ANSI_QUOTES 方言下双引号是标识符而非字符串，maskSql 会把 "col" 抹成空格，
  // 执行脱敏文本会得到残缺 SQL（P7 发现：SELECT AS , AS FROM）。
  validateReadonlyStatement(plan.statement)
  const params = validateParams(plan.params)
  const maxRows = effectiveMaxRows(plan.maxRows, config.maxRows)
  const timeoutMs = effectiveQueryTimeout(plan.timeoutMs, config.queryTimeoutMs)
  const wrapped = wrapWithLimit(plan.statement, maxRows)

  const started = Date.now()
  const connection = await pool.getConnection().catch((error) => {
    throw classifyMysqlError(error)
  })
  let discarded = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // 会话级只读 + 超时（每次查询前设置，连接复用后状态确定）。
    await connection.query('SET SESSION TRANSACTION READ ONLY').catch((error) => {
      throw classifyMysqlError(error)
    })
    // max_execution_time 由服务端在语句执行超限时中止查询（ER_QUERY_TIMEOUT）；
    // 驱动层 deadline 作为兜底——到点销毁连接，服务端随连接关闭终止该查询，
    // 保证「中断」而不只是「调用方提前返回」。
    await connection.query(`SET SESSION max_execution_time=${Math.floor(timeoutMs)}`).catch((error) => {
      throw classifyMysqlError(error)
    })

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(kindError('timeout', 'mysql-query-timeout')), timeoutMs).unref()
    })
    const [rows] = (await Promise.race([
      connection.query(wrapped, params),
      deadline,
    ]).catch((error) => {
      discarded = true
      void connection.destroy() // 超时后连接状态未知，销毁而非归还池
      throw classifyMysqlError(error)
    })) as unknown as [RowDataPacket[]]

    const durationMs = Date.now() - started
    const truncated = rows.length >= maxRows
    return { rows: rows as Record<string, unknown>[], durationMs, truncated }
  } finally {
    clearTimeout(timer)
    if (!discarded) connection.release()
  }
}

/** maskSql：字符串/标识符/注释统一脱敏后再做 token 校验（防注释/字符串绕过）。 */
export function maskSql(sql: string): string {
  const output = [...sql]
  let state: 'normal' | 'single' | 'double' | 'backtick' | 'line' | 'block' = 'normal'
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!
    const next = sql[index + 1]
    if (state === 'line') {
      if (char === '\n' || char === '\r') state = 'normal'
      else output[index] = ' '
      continue
    }
    if (state === 'block') {
      output[index] = ' '
      if (char === '*' && next === '/') {
        output[index + 1] = ' '
        index += 1
        state = 'normal'
      }
      continue
    }
    if (state !== 'normal') {
      output[index] = ' '
      const closing = state === 'single' ? "'" : state === 'double' ? '"' : '`'
      if (char === closing) {
        if (next === closing && state !== 'double') {
          output[index + 1] = ' '
          index += 1
        } else {
          state = 'normal'
        }
      }
      continue
    }
    if (char === '-' && next === '-') {
      output[index] = ' '
      output[index + 1] = ' '
      index += 1
      state = 'line'
    } else if (char === '/' && next === '*') {
      output[index] = ' '
      output[index + 1] = ' '
      index += 1
      state = 'block'
    } else if (char === "'" || char === '"' || char === '`') {
      output[index] = ' '
      state = char === "'" ? 'single' : char === '"' ? 'double' : 'backtick'
    }
  }
  if (state !== 'normal' && state !== 'line') throw kindError('bad-response', 'mysql-unterminated-token')
  return output.join('')
}
