/**
 * PostgreSQL 受控只读查询执行（E1）。
 *
 * 安全边界与 boss-agent-connector-mysql/query.ts 同构：
 * - 仅接受 ControlledQueryPlan：SELECT-only / 单语句 / 禁副作用 token
 *   （mask 校验，同 mysql 范式）；
 * - 参数化：值经 $n 占位符绑定（pg 驱动原生参数化，无注入面）；
 * - 强制 LIMIT 包装：外层包 `SELECT * FROM (…) AS boss_agent_readonly LIMIT n`；
 * - 查询超时：会话级 statement_timeout（毫秒）+ 驱动层超时兜底；
 * - 行数上限 1..10000（对齐 mysql/sqlite 口径）。
 *
 * 方言差异：PostgreSQL 默认即按 SQL 标准把双引号解析为标识符——Planner
 * 产出的 ANSI 双引号标识符无需任何会话级兼容开关（mysql 需要 ANSI_QUOTES
 * 的原因在 PostgreSQL 不存在），因此无 pool.on('connection') 钩子。
 */
import type { PoolClient } from 'pg'
import { classifyPostgresError, kindError, type PostgresConnectionConfig } from './config.js'
import { assertIdentifier } from './schema.js'
import type { ControlledQueryPlan, QueryParam, QueryResult } from '@boss-agent/connector-core'

const FORBIDDEN_TOKENS =
  /\b(?:insert|update|delete|create|drop|alter|replace|truncate|rename|grant|revoke|set|call|copy|vacuum|analyze|reindex|cluster|listen|notify|lock|comment|prepare|execute|deallocate|pg_catalog|information_schema|pg_sleep|pg_read_file|pg_ls_dir|do)\b/iu

/** 语句安全校验：SELECT 单语句、无注释伪造、无副作用 token。返回脱敏文本用于日志。 */
export function validateReadonlyStatement(statement: string): string {
  if (typeof statement !== 'string' || statement.length === 0 || statement.length > 100_000 || statement.includes('\0')) {
    throw kindError('bad-response', 'postgres-statement-invalid')
  }
  const masked = maskSql(statement).trim()
  if (!/^select\b/iu.test(masked)) throw kindError('bad-response', 'postgres-select-required')
  if (masked.includes(';')) throw kindError('bad-response', 'postgres-single-statement-required')
  // token 校验同时作用于脱敏文本与原文：块注释被 maskSql 抹平后其内容不可见，
  // 但注释内容仍会被服务端解析——FORBIDDEN 词出现在注释里同样拒绝。
  if (FORBIDDEN_TOKENS.test(masked) || FORBIDDEN_TOKENS.test(statement)) {
    throw kindError('bad-response', 'postgres-forbidden-token')
  }
  return masked
}

/** 参数校验：仅标量；防对象/数组注入。 */
export function validateParams(params: readonly QueryParam[]): unknown[] {
  return params.map((param) => {
    if (param === null) return null
    const type = typeof param
    if (type === 'number' || type === 'string' || type === 'bigint') return param
    if (type === 'boolean') return param
    throw kindError('bad-response', 'postgres-param-type-denied')
  })
}

/** LIMIT 包装：n 已由 config clamp 校验（1..10000）。 */
export function wrapWithLimit(statement: string, maxRows: number): string {
  const n = Math.floor(maxRows)
  if (!Number.isSafeInteger(n) || n < 1 || n > 10_000) throw kindError('bad-response', 'postgres-max-rows-invalid')
  return `SELECT * FROM (${statement}) AS boss_agent_readonly LIMIT ${n}`
}

/**
 * 生效查询超时（R12）：`min(plan.timeoutMs, connection.queryTimeoutMs)`。
 * 连接级值是本连接允许的上限（调用方对这条连接的可信边界），计划只能更严，
 * 不允许把上限抬高——此前 plan.timeoutMs 从不读取，连接级配置也不生效，
 * 实际永远用 adapter 缺省的 10s。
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
  if (!Number.isSafeInteger(planned) || planned < 1) throw kindError('bad-response', 'postgres-max-rows-invalid')
  return Math.min(planned, Math.floor(connectionMaxRows), 10_000)
}

export async function executeReadonlyQuery(
  client: PoolClient,
  config: PostgresConnectionConfig,
  plan: ControlledQueryPlan,
): Promise<QueryResult> {
  // 校验走脱敏文本（token 检查同时作用于原文）；执行用原语句（与 mysql 的
  // mask/execute 分离口径一致——maskSql 会抹掉字符串/标识符，不能执行脱敏文本）。
  validateReadonlyStatement(plan.statement)
  const params = validateParams(plan.params)
  const maxRows = effectiveMaxRows(plan.maxRows, config.maxRows)
  const timeoutMs = effectiveQueryTimeout(plan.timeoutMs, config.queryTimeoutMs)
  const wrapped = wrapWithLimit(plan.statement, maxRows)

  const started = Date.now()
  try {
    // 会话级只读 + 语句超时（pg 的 SET 不支持绑定参数，内插的是已校验标识符/已 clamp 整数）
    await client.query('SET default_transaction_read_only = on').catch((error) => {
      throw classifyPostgresError(error)
    })
    // statement_timeout 由服务端执行：到期会真的取消这次查询（57014），
    // 连接随即可复用——不是只让调用方提前返回而后台继续跑。
    await client.query(`SET statement_timeout = ${Math.floor(timeoutMs)}`).catch((error) => {
      throw classifyPostgresError(error)
    })
    // 受控查询的表名不含 schema 限定（planner 只产裸表名）；search_path 指向
    // 连接声明的 schema，使 FROM "table" 命中目标 schema 而非缺省 public。
    await client.query(`SET search_path = ${assertIdentifier(config.schema)}`).catch((error) => {
      throw classifyPostgresError(error)
    })

    const result = await client.query(wrapped, params)
    const rows = result.rows as Record<string, unknown>[]
    const durationMs = Date.now() - started
    const truncated = rows.length >= maxRows
    return { rows, durationMs, truncated }
  } catch (error) {
    throw classifyPostgresError(error)
  }
}

/** maskSql：字符串/标识符/注释统一脱敏后再做 token 校验（防注释/字符串绕过）。 */
export function maskSql(sql: string): string {
  const output = [...sql]
  let state: 'normal' | 'single' | 'double' | 'dollar' | 'line' | 'block' = 'normal'
  let dollarTag = ''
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
    if (state === 'dollar') {
      // $tag$ ... $tag$ 段：遇到闭合 tag 前一律脱敏
      const rest = sql.slice(index)
      const close = rest.indexOf(`$${dollarTag}$`)
      if (close === -1) throw kindError('bad-response', 'postgres-unterminated-token')
      for (let i = index; i < index + close + dollarTag.length + 2; i += 1) output[i] = ' '
      index += close + dollarTag.length + 1
      state = 'normal'
      continue
    }
    if (state !== 'normal') {
      output[index] = ' '
      const closing = state === 'single' ? "'" : '"'
      if (char === closing) {
        if (next === closing) {
          // SQL 标准转义 '' / ""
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
    } else if (char === '$') {
      // 检查 $tag$ 开头（PostgreSQL dollar-quoting）
      const tagMatch = /^\$[a-z_][a-z0-9_]*\$|\$\$/iu.exec(sql.slice(index))
      if (tagMatch && tagMatch[0].length > 2) {
        dollarTag = tagMatch[0].slice(1, -1)
        state = 'dollar'
        continue
      }
      // 普通参数占位 $1 或标识符字符——保留
    } else if (char === "'" || char === '"') {
      output[index] = ' '
      state = char === "'" ? 'single' : 'double'
    }
  }
  if (state !== 'normal' && state !== 'line') throw kindError('bad-response', 'postgres-unterminated-token')
  return output.join('')
}
