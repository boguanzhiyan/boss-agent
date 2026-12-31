/**
 * 连接器边界纯算法。
 *
 * 从演示数据源包抽取只读证明、注册标识/字段白名单、单 SELECT、DataScope 下推、
 * 范围过滤、状态机和结果完整性语义；不执行 SQL、不访问网络、不接触凭据。
 * 本模块属于 Gateway Connect 契约层：最终 DataScope 由 Gateway/治理链按用户下发，
 * 连接器只负责执行判定结果。
 */

import { Buffer } from 'node:buffer'

export class ConnectorQueryError extends Error {
  readonly code: 'invalid-query' | 'network-policy-violation' | 'invalid-upstream-response'
  constructor(code: ConnectorQueryError['code'], message: string) {
    super(message)
    this.name = 'ConnectorQueryError'
    this.code = code
  }
}

export interface SqlDialect {
  readonly name: string
  placeholder(index: number): string
  page(limit: number, offset: number): string
  quoteIdent(name: string): string
}

const limitOffset = (limit: number, offset: number) => `LIMIT ${limit} OFFSET ${offset}`
const offsetFetch = (limit: number, offset: number) => `OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`

const frozenDialect = (
  name: string,
  placeholder: (index: number) => string,
  page: (limit: number, offset: number) => string,
  quoteIdent: (name: string) => string,
): SqlDialect => Object.freeze({ name, placeholder, page, quoteIdent })

export const DIALECTS: Readonly<Record<string, SqlDialect>> = Object.freeze({
  postgres: frozenDialect('postgres', i => `$${i}`, limitOffset, n => `"${n}"`),
  gaussdb: frozenDialect('gaussdb', i => `$${i}`, limitOffset, n => `"${n}"`),
  mysql: frozenDialect('mysql', () => '?', limitOffset, n => `\`${n}\``),
  db2: frozenDialect('db2', () => '?', offsetFetch, n => `"${n}"`),
  oracle: frozenDialect('oracle', i => `:${i}`, offsetFetch, n => `"${n}"`),
  sqlite: frozenDialect('sqlite', () => '?', limitOffset, n => `"${n}"`),
})

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const SCOPE_VALUE = /^[A-Za-z0-9_-]{1,64}$/
const QUOTED_IDENT = /(?:"[A-Za-z_][A-Za-z0-9_]{0,63}"|`[A-Za-z_][A-Za-z0-9_]{0,63}`|\[[A-Za-z_][A-Za-z0-9_]{0,63}\])/g
const APPROVED_COUNT = /\bCOUNT\s*\(\s*\*\s*\)/gi
const APPROVED_SUM = /\bSUM\s*\(\s*(?:"[A-Za-z_][A-Za-z0-9_]{0,63}"|`[A-Za-z_][A-Za-z0-9_]{0,63}`|\[[A-Za-z_][A-Za-z0-9_]{0,63}\]|[A-Za-z_][A-Za-z0-9_]{0,63})\s*\)/gi
const APPROVED_IN = /\bIN\s*\(\s*(?:\?|\$\d+|:\d+)(?:\s*,\s*(?:\?|\$\d+|:\d+))*\s*\)/gi
const RESERVED_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor'])

export function assertRegisteredIdent(name: string, kind: string): void {
  if (!IDENT.test(name)) throw new ConnectorQueryError('invalid-query', `${kind} 标识符非法`)
}

/** 仅允许单条 SELECT；拒绝 DML、多语句、注释和任意函数/存储过程形态。 */
export function assertSingleSelect(text: string): void {
  const trimmed = text.trim()
  if (!/^SELECT\s/i.test(trimmed)) throw new ConnectorQueryError('invalid-query', '仅允许 SELECT')
  const withoutTrailing = trimmed.endsWith(';') ? trimmed.slice(0, -1) : trimmed
  if (withoutTrailing.includes(';')) throw new ConnectorQueryError('invalid-query', '禁止多语句')
  if (/--|\/\*/.test(withoutTrailing)) throw new ConnectorQueryError('invalid-query', '禁止 SQL 注释')
  const withoutQuotedIdents = withoutTrailing.replace(QUOTED_IDENT, 'IDENT')
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|EXEC(UTE)?|CALL|UNION)\b/i.test(withoutQuotedIdents)
    || /\b(pg_sleep|sleep|load_file|xp_cmdshell|information_schema|sysobjects)\b/i.test(withoutQuotedIdents)
    || /\bINTO\s+OUTFILE\b/i.test(withoutQuotedIdents)) {
    throw new ConnectorQueryError('invalid-query', '禁止 DML/函数/存储过程')
  }
  const withoutApprovedParens = withoutTrailing
    .replace(APPROVED_COUNT, '')
    .replace(APPROVED_SUM, '')
    .replace(APPROVED_IN, '')
  if (/[()]/.test(withoutApprovedParens)) throw new ConnectorQueryError('invalid-query', '仅允许受控聚合函数')
}

export interface QueryFieldSpec {
  readonly name: string
  readonly column?: string
  readonly filterable?: boolean
  readonly groupable?: boolean
  readonly aggregatable?: boolean
  readonly functions?: readonly ('count' | 'sum')[]
}

export interface QueryEntitySpec {
  readonly entity: string
  readonly table: string
  /** 数据查询必须显式登记范围字段；无范围字段的实体不得隐式绕过 DataScope。 */
  readonly scopeField?: string
  readonly fields: readonly QueryFieldSpec[]
}

export interface CompiledQuery {
  readonly text: string
  readonly params: readonly unknown[]
}

function assertEntitySpec(spec: QueryEntitySpec): void {
  if (!IDENT.test(spec.entity)) throw new ConnectorQueryError('invalid-query', '实体名非法')
  const tableParts = spec.table.split('.')
  if (tableParts.length === 0 || tableParts.length > 3 || tableParts.some(part => !IDENT.test(part))) {
    throw new ConnectorQueryError('invalid-query', '表名非法')
  }
  if (!Array.isArray(spec.fields) || spec.fields.length === 0) throw new ConnectorQueryError('invalid-query', '字段白名单不可为空')
  const names = new Set<string>()
  for (const field of spec.fields) {
    if (!IDENT.test(field.name) || (field.column !== undefined && !IDENT.test(field.column)) || names.has(field.name)) {
      throw new ConnectorQueryError('invalid-query', '字段白名单非法')
    }
    names.add(field.name)
  }
  if (spec.scopeField === undefined || !IDENT.test(spec.scopeField) || !names.has(spec.scopeField)) {
    throw new ConnectorQueryError('invalid-query', '实体未登记 DataScope 字段')
  }
}

function assertAllowedScopes(allowedScopes: readonly string[]): void {
  if (!Array.isArray(allowedScopes) || allowedScopes.length === 0) {
    throw new ConnectorQueryError('invalid-query', '数据范围为空，拒绝查询')
  }
  if (allowedScopes.some(value => typeof value !== 'string' || !SCOPE_VALUE.test(value))) {
    throw new ConnectorQueryError('invalid-query', 'DataScope 值非法')
  }
}

/** 把治理链已判定的 allowedScopes 强制 AND 到 WHERE；值与用户筛选均参数化。 */
export function compileSelect(
  spec: QueryEntitySpec,
  query: {
    readonly operation: 'list' | 'count' | 'aggregate'
    readonly filters?: readonly { readonly field: string; readonly operator: 'eq' | 'gte' | 'lte'; readonly value: string | number }[]
    readonly groupBy?: readonly string[]
    readonly metrics?: readonly { readonly field: string; readonly function: 'count' | 'sum' }[]
    readonly limit?: number
    readonly offset?: number
  },
  scope: { readonly allowedScopes: readonly string[] },
  dialect: SqlDialect,
): CompiledQuery {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dialect.name) || !Object.values(DIALECTS).includes(dialect)) {
    throw new ConnectorQueryError('invalid-query', '方言未登记')
  }
  assertEntitySpec(spec)
  if (!['list', 'count', 'aggregate'].includes(query.operation)) throw new ConnectorQueryError('invalid-query', '查询操作非法')
  assertAllowedScopes(scope.allowedScopes)
  const filters = query.filters ?? []
  const groupBy = query.groupBy ?? []
  const metrics = query.metrics ?? []
  if (!Array.isArray(filters) || !Array.isArray(groupBy) || !Array.isArray(metrics)) throw new ConnectorQueryError('invalid-query', '查询结构非法')
  if (query.operation !== 'aggregate' && (groupBy.length > 0 || metrics.length > 0)) {
    throw new ConnectorQueryError('invalid-query', '仅聚合查询允许分组与指标')
  }
  const field = (name: string): string => {
    const found = spec.fields.find(item => item.name === name)
    if (!found) throw new ConnectorQueryError('invalid-query', `未注册字段：${name}`)
    assertRegisteredIdent(found.column ?? found.name, '列名')
    return dialect.quoteIdent(found.column ?? found.name)
  }
  const quoteTable = spec.table.split('.').map(part => dialect.quoteIdent(part)).join('.')
  const params: unknown[] = []
  const where: string[] = []
  for (const filter of filters) {
    const specField = spec.fields.find(item => item.name === filter.field)
    if (!specField?.filterable) throw new ConnectorQueryError('invalid-query', `字段 ${filter.field} 不支持筛选`)
    if (!['eq', 'gte', 'lte'].includes(filter.operator)) throw new ConnectorQueryError('invalid-query', '筛选操作符非法')
    if (typeof filter.value !== 'string' && !(typeof filter.value === 'number' && Number.isFinite(filter.value))) {
      throw new ConnectorQueryError('invalid-query', '筛选值非法')
    }
    params.push(filter.value)
    const op = filter.operator === 'eq' ? '=' : filter.operator === 'gte' ? '>=' : '<='
    where.push(`${field(filter.field)} ${op} ${dialect.placeholder(params.length)}`)
  }
  const placeholders = scope.allowedScopes.map(value => {
    params.push(value)
    return dialect.placeholder(params.length)
  })
  where.push(`${field(spec.scopeField!)} IN (${placeholders.join(', ')})`)
  const whereSql = ` WHERE ${where.join(' AND ')}`
  const countAlias = dialect.quoteIdent('count')
  if (query.operation === 'count') {
    return { text: assertSelect(`SELECT COUNT(*) AS ${countAlias} FROM ${quoteTable}${whereSql}`), params }
  }
  if (query.operation === 'aggregate') {
    for (const group of groupBy) {
      if (!spec.fields.find(item => item.name === group)?.groupable) throw new ConnectorQueryError('invalid-query', `字段 ${group} 不支持分组`)
    }
    const groups = groupBy.map(field)
    const seenAliases = new Set<string>()
    const metricSql = metrics.map(metric => {
      if (!spec.fields.some(item => item.name === metric.field)) throw new ConnectorQueryError('invalid-query', `未注册字段：${metric.field}`)
      if (metric.function === 'count') {
        if (seenAliases.has('count')) throw new ConnectorQueryError('invalid-query', '聚合别名重复')
        seenAliases.add('count')
        return `COUNT(*) AS ${countAlias}`
      }
      if (metric.function !== 'sum') throw new ConnectorQueryError('invalid-query', '聚合函数非法')
      const found = spec.fields.find(item => item.name === metric.field)
      if (!found?.aggregatable || !found.functions?.includes('sum')) throw new ConnectorQueryError('invalid-query', `字段 ${metric.field} 不支持 SUM`)
      const alias = `sum_${metric.field}`
      if (seenAliases.has(alias)) throw new ConnectorQueryError('invalid-query', '聚合别名重复')
      seenAliases.add(alias)
      return `SUM(${field(metric.field)}) AS ${dialect.quoteIdent(alias)}`
    })
    if (metricSql.length === 0) throw new ConnectorQueryError('invalid-query', '聚合必须提供 metrics')
    const select = [...groups, ...metricSql].join(', ')
    const groupSql = groups.length > 0 ? ` GROUP BY ${groups.join(', ')}` : ''
    return { text: assertSelect(`SELECT ${select} FROM ${quoteTable}${whereSql}${groupSql}`), params }
  }
  const limitInput = query.limit ?? 50
  const offsetInput = query.offset ?? 0
  if (!Number.isSafeInteger(limitInput) || !Number.isSafeInteger(offsetInput)) {
    throw new ConnectorQueryError('invalid-query', '分页参数非法')
  }
  const limit = Math.min(Math.max(1, limitInput), 200)
  const offset = Math.max(0, offsetInput)
  const columns = spec.fields.map(item => field(item.name)).join(', ')
  return {
    text: assertSelect(`SELECT ${columns} FROM ${quoteTable}${whereSql} ${dialect.page(limit, offset)}`),
    params,
  }
}

function assertSelect(text: string): string {
  assertSingleSelect(text)
  return text
}

export interface ReadOnlyProbe {
  accountReadOnly(): Promise<boolean>
  sessionReadOnly(): Promise<boolean>
  tablesReadOnly(tables: readonly string[]): Promise<boolean>
}

export interface ReadOnlyProof {
  readonly accountReadOnly: boolean
  readonly sessionReadOnly: boolean
  readonly tablesReadOnly: boolean
}

/** 三项均真才证明只读；探测异常一律 fail-closed。 */
export async function verifyReadOnly(probe: ReadOnlyProbe, tables: readonly string[]): Promise<ReadOnlyProof> {
  try {
    const [accountReadOnly, sessionReadOnly, tablesReadOnly] = await Promise.all([
      probe.accountReadOnly(), probe.sessionReadOnly(), probe.tablesReadOnly(tables),
    ])
    return { accountReadOnly, sessionReadOnly, tablesReadOnly }
  } catch {
    return { accountReadOnly: false, sessionReadOnly: false, tablesReadOnly: false }
  }
}

export function isReadOnlyProven(proof: ReadOnlyProof): boolean {
  return proof.accountReadOnly === true && proof.sessionReadOnly === true && proof.tablesReadOnly === true
}

type ParsedIp =
  | { readonly kind: 'ipv4'; readonly bytes: readonly number[] }
  | { readonly kind: 'ipv6'; readonly groups: readonly number[] }

function parseIpv4(text: string): readonly number[] | undefined {
  const parts = text.split('.')
  if (parts.length !== 4) return undefined
  const bytes: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0'))) return undefined
    const byte = Number(part)
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) return undefined
    bytes.push(byte)
  }
  return bytes
}

function parseIpv6(text: string): readonly number[] | undefined {
  let value = text.toLowerCase()
  value = value.replace(/^\[/, '').replace(/\]$/, '').split('%')[0]!
  if (!value.includes(':')) return undefined
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':')
    const ipv4 = parseIpv4(value.slice(lastColon + 1))
    if (lastColon < 0 || !ipv4) return undefined
    const hi = (ipv4[0]! * 256 + ipv4[1]!).toString(16)
    const lo = (ipv4[2]! * 256 + ipv4[3]!).toString(16)
    value = `${value.slice(0, lastColon)}:${hi}:${lo}`
  }
  if (value.includes(':::')) return undefined
  const halves = value.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] === '' ? [] : halves[0]!.split(':')
  const right = halves.length === 2 && halves[1] !== '' ? halves[1]!.split(':') : []
  const segments = [...left, ...right]
  if (segments.some(segment => !/^[0-9a-f]{1,4}$/.test(segment))) return undefined
  const missing = 8 - segments.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined
  const groups = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : segments
  if (groups.length !== 8) return undefined
  return groups.map(segment => Number.parseInt(segment, 16))
}

function parseIp(text: string): ParsedIp | undefined {
  if (text !== text.trim()) return undefined
  const ipv4 = parseIpv4(text)
  if (ipv4) return { kind: 'ipv4', bytes: ipv4 }
  const ipv6 = parseIpv6(text)
  return ipv6 ? { kind: 'ipv6', groups: ipv6 } : undefined
}

function ipv4FromGroups(hi: number, lo: number): readonly number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]
}

function isNonPublicIpv4([a, b, c]: readonly number[]): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
}

function isNonPublicIpv6([g0, g1, g2, g3, g4, g5, g6, g7]: readonly number[]): boolean {
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true
  if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0x0002 || g1 === 0 || (g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return true
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
  if (g0 === 0x0064 && g1 === 0xff9b) return true
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isNonPublicIpv4(ipv4FromGroups(g6, g7))
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isNonPublicIpv4(ipv4FromGroups(g6, g7))
  }
  if (g0 === 0x2002) return isNonPublicIpv4(ipv4FromGroups(g1, g2))
  return false
}

/** undefined 表示地址格式非法；调用方必须 fail-closed，不可当成公网地址放行。 */
function classifyIp(text: string): boolean | undefined {
  const parsed = parseIp(text)
  if (!parsed) return undefined
  return parsed.kind === 'ipv4' ? isNonPublicIpv4(parsed.bytes) : isNonPublicIpv6(parsed.groups)
}

function isForbiddenIpv4([a, b]: readonly number[]): boolean {
  return a === 0 || a === 127 || (a === 169 && b === 254)
}

/** loopback、未指定地址和链路本地/元数据地址不得借 IPv6 映射别名进入白名单。 */
function isForbiddenIp(text: string): boolean | undefined {
  const parsed = parseIp(text)
  if (!parsed) return undefined
  if (parsed.kind === 'ipv4') return isForbiddenIpv4(parsed.bytes)
  const [g0, g1, g2, g3, g4, g5, g6, g7] = parsed.groups
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true
  if (g0 === 0x0064 && g1 === 0xff9b) {
    return isForbiddenIpv4(ipv4FromGroups(g6, g7))
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0 || g5 === 0xffff)) {
    return isForbiddenIpv4(ipv4FromGroups(g6, g7))
  }
  if (g0 === 0x2002) return isForbiddenIpv4(ipv4FromGroups(g1, g2))
  return false
}

/** 仅 127/8 与 ::1 属于规范 loopback；IPv4 映射、NAT64、6to4 别名一律不按 loopback 放行。 */
function isCanonicalLoopbackIp(text: string): boolean {
  const parsed = parseIp(text)
  if (!parsed) return false
  if (parsed.kind === 'ipv4') return parsed.bytes[0] === 127
  const [g0, g1, g2, g3, g4, g5, g6, g7] = parsed.groups
  return g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1
}

/** 非规范 loopback 的禁止地址必须无条件拒绝，即使显式开启 allowLoopback。 */
function isNonLoopbackForbiddenIp(text: string): boolean | undefined {
  const forbidden = isForbiddenIp(text)
  if (forbidden === undefined) return undefined
  return forbidden && !isCanonicalLoopbackIp(text)
}

/** IP 字面量的规范表示，用于拒绝 DNS 解析结果指向另一地址。 */
function canonicalIp(text: string): string | undefined {
  const parsed = parseIp(text)
  if (!parsed) return undefined
  return parsed.kind === 'ipv4'
    ? parsed.bytes.join('.')
    : parsed.groups.map(group => group.toString(16)).join(':')
}

export interface NetworkPolicy {
  readonly mode: 'public' | 'intranet'
  readonly allowHosts: readonly string[]
  readonly allowPorts?: readonly number[]
  readonly requireHttps?: boolean
  /** loopback 默认拒绝；仅显式本机 mock 策略可开启。 */
  readonly allowLoopback?: boolean
  /** 把主机名解析为地址；由 Gateway/连接器装配层注入，本模块不做 DNS。 */
  readonly resolve?: (hostname: string) => Promise<readonly string[]>
}

/** 公开面/内网白名单与私有地址判定；loopback 只允许显式本机 mock 策略。 */
export async function validateNetworkTarget(baseUrl: string, network: NetworkPolicy): Promise<URL> {
  let url: URL
  try { url = new URL(baseUrl) } catch { throw new ConnectorQueryError('network-policy-violation', 'baseUrl 非法') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConnectorQueryError('network-policy-violation', '仅允许 http/https')
  if (url.username || url.password || url.search || url.hash) throw new ConnectorQueryError('network-policy-violation', 'baseUrl 不得内嵌凭据、查询或片段')
  if (!['public', 'intranet'].includes(network.mode) || !Array.isArray(network.allowHosts)
    || (network.allowPorts !== undefined && !Array.isArray(network.allowPorts))) {
    throw new ConnectorQueryError('network-policy-violation', '网络策略非法')
  }
  const hostname = url.hostname
  const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(hostname)
  const forbiddenHost = isForbiddenIp(hostname)
  const forbiddenAlias = isNonLoopbackForbiddenIp(hostname)
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  const allowedPorts = network.allowPorts && network.allowPorts.length > 0 ? network.allowPorts : [80, 443]
  if (forbiddenAlias === true) {
    throw new ConnectorQueryError('network-policy-violation', 'loopback、链路本地和元数据别名仅允许规范 loopback 且显式本机 mock 策略')
  }
  if (loopback || (forbiddenHost === true && isCanonicalLoopbackIp(hostname))) {
    if (network.allowLoopback !== true || !network.allowHosts.includes(hostname) || !allowedPorts.includes(port)) {
      throw new ConnectorQueryError('network-policy-violation', 'loopback 仅允许显式本机 mock 策略')
    }
    return url
  }
  if (!network.allowHosts.includes(hostname)) throw new ConnectorQueryError('network-policy-violation', '主机未登记')
  if (!allowedPorts.includes(port)) throw new ConnectorQueryError('network-policy-violation', '端口不在白名单')
  if (network.mode === 'public' && network.requireHttps !== false && url.protocol !== 'https:') {
    throw new ConnectorQueryError('network-policy-violation', '公网连接必须 https')
  }
  const hostClass = classifyIp(hostname)
  if (network.mode === 'intranet' && hostClass !== true) {
    throw new ConnectorQueryError('network-policy-violation', '内网登记地址必须为私有 IP')
  }
  if (typeof network.resolve !== 'function') throw new ConnectorQueryError('network-policy-violation', '非 loopback 目标必须注入 DNS 解析钩子')
  const addresses = await network.resolve(hostname).catch(() => undefined)
  if (!Array.isArray(addresses) || addresses.length === 0) throw new ConnectorQueryError('network-policy-violation', '主机解析失败')
  const expected = canonicalIp(hostname)
  for (const address of addresses) {
    const nonPublic = classifyIp(address)
    const forbiddenAddress = isForbiddenIp(address)
    if (nonPublic === undefined || forbiddenAddress === undefined) throw new ConnectorQueryError('network-policy-violation', '主机解析结果非法')
    if (forbiddenAddress && network.mode === 'public') {
      throw new ConnectorQueryError('network-policy-violation', '公网域名解析到非公网地址')
    }
    if (forbiddenAddress && network.mode === 'intranet'
      && !(network.allowLoopback === true && isCanonicalLoopbackIp(address))) {
      throw new ConnectorQueryError('network-policy-violation', 'loopback、链路本地和元数据地址仅允许规范 loopback 且显式本机 mock 策略')
    }
    if (network.mode === 'public' && nonPublic) throw new ConnectorQueryError('network-policy-violation', '公网域名解析到非公网地址')
    if (network.mode === 'intranet' && !nonPublic) throw new ConnectorQueryError('network-policy-violation', '内网域名解析到公网地址')
    if (expected !== undefined && canonicalIp(address) !== expected) {
      throw new ConnectorQueryError('network-policy-violation', 'IP 目标解析结果与登记地址不一致')
    }
  }
  return url
}

/** 非 JSON 文本/超大响应拒绝；仅支持点号路径，避免原型链/任意索引读取。 */
export function extractRows(
  value: unknown,
  rowsPath: string,
  options: { readonly maxBytes?: number } = {},
): Record<string, unknown>[] | undefined {
  const maxBytes = options.maxBytes ?? 1_048_576
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new ConnectorQueryError('invalid-upstream-response', '响应上限非法')
  let data: unknown = value
  if (typeof data === 'string') {
    if (Buffer.byteLength(data, 'utf8') > maxBytes) throw new ConnectorQueryError('invalid-upstream-response', '响应超过上限')
    try { data = JSON.parse(data) as unknown } catch { throw new ConnectorQueryError('invalid-upstream-response', '响应不是合法 JSON') }
  } else {
    let encoded: string
    try { encoded = JSON.stringify(data) } catch { throw new ConnectorQueryError('invalid-upstream-response', '响应不是合法 JSON') }
    if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > maxBytes) {
      throw new ConnectorQueryError('invalid-upstream-response', '响应超过上限')
    }
  }
  const segments = rowsPath.split('.')
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(rowsPath)
    || segments.some(segment => RESERVED_PATH_SEGMENTS.has(segment))) {
    throw new ConnectorQueryError('invalid-upstream-response', 'rowsPath 非法')
  }
  let current: unknown = data
  for (const segment of segments) {
    if (current === null || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, segment)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  if (!Array.isArray(current)) return undefined
  return current.filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row))
}

export type DataSourceStatus = 'draft' | 'testing' | 'ready' | 'enabled' | 'disabled'
export const STATUS_TRANSITIONS: Readonly<Record<DataSourceStatus, readonly DataSourceStatus[]>> = Object.freeze({
  draft: ['testing'],
  testing: ['ready', 'draft'],
  ready: ['enabled', 'testing'],
  enabled: ['disabled'],
  disabled: ['testing'],
})

export function canTransition(from: DataSourceStatus, to: DataSourceStatus): boolean {
  return STATUS_TRANSITIONS[from]?.includes(to) === true
}

/** 下推优先；无登记范围字段、无法下推且无有限服务端过滤则拒绝，防止返回看似合理但越权的数据。 */
export function requiresScopePushdownOrFallback(input: {
  readonly scopeField?: string
  readonly scopePushdown?: { readonly param: string }
  readonly fallbackFilter?: { readonly maxRows: number; readonly maxBytes: number; readonly reason: string }
}): 'pushdown' | 'fallback' | 'reject' {
  if (input.scopeField === undefined || !IDENT.test(input.scopeField)) return 'reject'
  if (input.scopePushdown && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(input.scopePushdown.param)) return 'pushdown'
  if (input.fallbackFilter && Number.isSafeInteger(input.fallbackFilter.maxRows) && input.fallbackFilter.maxRows > 0
    && Number.isSafeInteger(input.fallbackFilter.maxBytes) && input.fallbackFilter.maxBytes > 0
    && input.fallbackFilter.reason.trim().length > 0) return 'fallback'
  return 'reject'
}

export function withScopePath(path: string, param: string, allowedScopes: readonly string[]): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(param)) throw new ConnectorQueryError('invalid-query', '下推参数名非法')
  assertAllowedScopes(allowedScopes)
  let url: URL
  try { url = new URL(path, 'https://boss-agent.invalid/') } catch { throw new ConnectorQueryError('invalid-query', '查询路径非法') }
  if (url.origin !== 'https://boss-agent.invalid' || url.hash) throw new ConnectorQueryError('network-policy-violation', '查询路径越出登记 origin')
  url.searchParams.set(param, [...allowedScopes].join(','))
  return `${url.pathname}${url.search}`
}

export function inScope(row: Record<string, unknown>, scopeField: string | undefined, allowedScopes: readonly string[]): boolean {
  if (!scopeField) return false
  if (!IDENT.test(scopeField)) throw new ConnectorQueryError('invalid-query', '范围字段非法')
  return Object.hasOwn(row, scopeField) && allowedScopes.includes(String(row[scopeField] ?? ''))
}

export function assertResultCompleteness(
  operation: 'count' | 'aggregate',
  rows: number,
  maxRows: number,
  completeness: { readonly truncated?: boolean; readonly hasMore?: boolean } = {},
): void {
  if (!Number.isSafeInteger(maxRows) || maxRows <= 0 || !Number.isSafeInteger(rows) || rows < 0) {
    throw new ConnectorQueryError('invalid-upstream-response', '完整性上限或行数非法')
  }
  if (operation === 'count' || operation === 'aggregate') {
    if (completeness.truncated === true || completeness.hasMore === true || rows >= maxRows) {
      throw new ConnectorQueryError('invalid-upstream-response', '数据量达到完整性上限或结果不完整，不支持统计/聚合')
    }
  }
}
