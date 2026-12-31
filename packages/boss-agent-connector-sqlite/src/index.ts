import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type SqliteScalar = null | number | bigint | string | Uint8Array

export interface SqliteReadOnlyOptions {
  readonly allowedRoots: readonly string[]
  readonly params?: readonly SqliteScalar[]
  readonly maxRows?: number
}

export function executeSqliteReadonly(
  dbPath: string,
  sql: string,
  options: SqliteReadOnlyOptions,
): Record<string, unknown>[] {
  const path = allowedDatabasePath(dbPath, options.allowedRoots)
  const statement = readOnlySelect(sql)
  const maxRows = options.maxRows ?? 1000
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 10_000) throw new Error('sql-max-rows-invalid')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.enableLoadExtension(false)
    db.exec('PRAGMA query_only=ON')
    db.exec('BEGIN')
    try {
      const rows = db.prepare(`SELECT * FROM (${statement}) AS boss_agent_readonly LIMIT ${maxRows}`)
        .all(...(options.params ?? [])) as Record<string, unknown>[]
      db.exec('ROLLBACK')
      return rows.map((row) => ({ ...row }))
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.close()
  }
}

export interface AnalysisProvenance {
  readonly connectionId: string
  readonly toolCallId: string
  readonly employeeDefinitionVersion?: number
  readonly queryStartedAt: string
}

export function analyzeNumericRows(
  rows: readonly Record<string, unknown>[],
  field: string,
  provenance: AnalysisProvenance,
  now: () => Date = () => new Date(),
): {
  count: number
  sum: number
  average: number
  min: number
  max: number
  trend: number
  provenance: AnalysisProvenance & { rowCount: number; analyzedAt: string }
} {
  const values = rows.map((row) => Number(row[field])).filter(Number.isFinite)
  if (values.length === 0) throw new Error('analysis-numeric-field-required')
  const sum = values.reduce((total, value) => total + value, 0)
  const average = sum / values.length
  const trend = values.at(-1)! - values[0]!
  if (![sum, average, trend].every(Number.isFinite)) throw new Error('analysis-number-overflow')
  return {
    count: values.length,
    sum,
    average,
    min: Math.min(...values),
    max: Math.max(...values),
    trend,
    provenance: {
      ...provenance,
      rowCount: rows.length,
      analyzedAt: now().toISOString(),
    },
  }
}

function allowedDatabasePath(dbPath: string, allowedRoots: readonly string[]): string {
  if (!isAbsolute(dbPath) || allowedRoots.length === 0) throw new Error('sqlite-path-not-allowed')
  const path = realpathSync(dbPath)
  for (const root of allowedRoots) {
    const rootPath = realpathSync(root)
    const rest = relative(rootPath, path)
    if (rest === '' || (!rest.startsWith('..') && !isAbsolute(rest))) return path
  }
  throw new Error('sqlite-path-not-allowed')
}

function readOnlySelect(sql: string): string {
  if (typeof sql !== 'string' || sql.length === 0 || sql.length > 100_000 || sql.includes('\0')) {
    throw new Error('sql-statement-invalid')
  }
  const masked = maskSql(sql).trim()
  if (!/^select\b/iu.test(masked)) throw new Error('sql-select-required')
  if (masked.includes(';')) throw new Error('sql-single-statement-required')
  if (/\b(?:load_extension|writefile|readfile|eval|fts3_tokenizer|pragma|attach|detach|vacuum|insert|update|delete|create|drop|alter|replace)\b/iu.test(masked)) {
    throw new Error('sql-side-effect-function-denied')
  }
  return sql.trim()
}

function maskSql(sql: string): string {
  const output = [...sql]
  let state: 'normal' | 'single' | 'double' | 'backtick' | 'bracket' | 'line' | 'block' = 'normal'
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
      const closing = state === 'single' ? "'" : state === 'double' ? '"' : state === 'backtick' ? '`' : ']'
      if (char === closing) {
        if (next === closing && state !== 'bracket') {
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
    } else if (char === '[') {
      output[index] = ' '
      state = 'bracket'
    }
  }
  if (state !== 'normal' && state !== 'line') throw new Error('sql-unterminated-token')
  return output.join('')
}
