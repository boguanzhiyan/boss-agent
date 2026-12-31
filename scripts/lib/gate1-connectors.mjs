import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'

function privateIpv4(address) {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b, c] = parts
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)
}

function ipv6Parts(address) {
  if (address.includes('%')) return null
  const halves = address.toLowerCase().split('::')
  if (halves.length > 2) return null
  const parseGroups = value => value ? value.split(':') : []
  const head = parseGroups(halves[0])
  const tail = parseGroups(halves[1] ?? '')
  const last = tail.at(-1) ?? head.at(-1)
  let ipv4Tail = []
  if (last?.includes('.')) {
    const fields = last.split('.')
    if (fields.length !== 4 || fields.some(part => !/^\d{1,3}$/u.test(part) || Number(part) > 255)) return null
    const bytes = fields.map(Number)
    ipv4Tail = [(bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]]
    if (tail.includes(last)) tail.pop()
    else head.pop()
  }
  const groups = [...head, ...tail]
  if (groups.some(group => !/^[a-f0-9]{1,4}$/u.test(group))) return null
  const missing = 8 - groups.length - ipv4Tail.length
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null
  return [
    ...head.map(group => parseInt(group, 16)),
    ...Array(missing).fill(0),
    ...tail.map(group => parseInt(group, 16)),
    ...ipv4Tail,
  ]
}

function privateIp(address) {
  if (!address.includes(':')) return privateIpv4(address)
  const parts = ipv6Parts(address)
  if (!parts || parts.length !== 8) return true
  if (parts.slice(0, 5).every(part => part === 0) && parts[5] === 0xffff) {
    return privateIpv4(`${parts[6] >> 8}.${parts[6] & 255}.${parts[7] >> 8}.${parts[7] & 255}`)
  }
  if (parts.every(part => part === 0) || parts.slice(0, 7).every(part => part === 0)) return true
  if ((parts[0] & 0xe000) !== 0x2000) return true
  if ((parts[0] & 0xffc0) === 0xfe80 || (parts[0] & 0xff00) === 0xff00 || (parts[0] & 0xfe00) === 0xfc00) return true
  if (parts[0] === 0x2002 || (parts[0] === 0x2001 && (parts[1] === 0x0db8 || (parts[1] & 0xfe00) === 0))) return true
  return false
}

export async function resolveHttpTarget(input, options = {}) {
  const url = new URL(input)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('http-protocol-denied')
  if (url.username || url.password) throw new Error('http-userinfo-denied')
  const hostname = url.hostname.toLowerCase()
  if (!options.allowlist?.includes(hostname)) throw new Error('http-target-not-allowlisted')
  const lookup = options.lookup ?? dnsLookup
  const addresses = await lookup(hostname, { all: true })
  if (!Array.isArray(addresses) || addresses.length === 0) throw new Error('http-dns-empty')
  if (addresses.some(item => isIP(item.address) === 0)) throw new Error('http-dns-invalid')
  if (!options.allowPrivate && addresses.some(item => privateIp(item.address))) throw new Error('http-private-address-denied')
  const selected = addresses[0]
  if (isIP(selected.address) === 0) throw new Error('http-dns-invalid')
  return { url, address: selected.address, family: selected.family }
}

export async function readOnlyJson(input, options = {}) {
  const target = await resolveHttpTarget(input, options)
  const { url, address, family } = target
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest
  const response = await new Promise((resolve, reject) => {
    const request = transport(url, {
      method: 'GET',
      lookup: (_hostname, _options, callback) => callback(null, address, family),
      headers: { accept: 'application/json', ...(options.headers ?? {}) },
    }, resolve)
    request.setTimeout(options.timeoutMs ?? 2000, () => request.destroy(new Error('http-read-timeout')))
    request.once('error', reject)
    request.end()
  })
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > (options.maxBytes ?? 1024 * 1024)) {
      response.destroy()
      throw new Error('http-response-too-large')
    }
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks).toString('utf8')
  if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
    if ((options.redirects ?? 0) >= 3) throw new Error('http-redirect-limit')
    const location = response.headers.location
    if (!location) throw new Error('http-redirect-location-missing')
    const next = new URL(location, url)
    const sameOrigin = next.origin === url.origin
    return readOnlyJson(next, {
      ...options,
      redirects: (options.redirects ?? 0) + 1,
      headers: sameOrigin ? options.headers : undefined,
    })
  }
  if (response.statusCode < 200 || response.statusCode >= 300) throw new Error(`http-read-status-${response.statusCode}`)
  return {
    data: JSON.parse(body),
    status: response.statusCode,
    finalUrl: url.toString(),
    redirects: options.redirects ?? 0,
    pinnedAddress: address,
  }
}

function readOnlySql(sql) {
  const normalized = sql.replace(/--[^\r\n]*/gu, '').replace(/\/\*[\s\S]*?\*\//gu, '').trim()
  if (!/^select\b/iu.test(normalized)) throw new Error('sql-select-required')
  if (normalized.slice(0, -1).includes(';') || normalized.slice(0, -1).includes('\0')) throw new Error('sql-single-statement-required')
  if (/\b(?:load_extension|writefile|readfile|eval|fts3_tokenizer|pragma)\b/iu.test(normalized)) {
    throw new Error('sql-side-effect-function-denied')
  }
  return normalized
}

export function executeSqliteReadonly(dbPath, sql, options = {}) {
  const statement = readOnlySql(sql)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON')
    db.exec('BEGIN')
    try {
      const rows = db.prepare(statement).all(...(options.params ?? [])).slice(0, options.maxRows ?? 1000)
      db.exec('ROLLBACK')
      return rows.map(row => ({ ...row }))
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.close()
  }
}

export function analyzeRows(rows, field, provenance) {
  const values = rows.map(row => Number(row[field])).filter(Number.isFinite)
  if (values.length === 0) throw new Error('analysis-numeric-field-required')
  const total = values.reduce((sum, value) => sum + value, 0)
  return {
    count: values.length,
    sum: total,
    average: total / values.length,
    min: Math.min(...values),
    max: Math.max(...values),
    trend: values.at(-1) - values[0],
    provenance: {
      ...provenance,
      rowCount: rows.length,
      analyzedAt: new Date().toISOString(),
    },
  }
}
