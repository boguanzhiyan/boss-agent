import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'

export interface ResolvedReadOnlyTarget {
  readonly url: URL
  readonly address: string
  readonly family: number
}

export interface ReadOnlyHttpOptions {
  readonly allowlist: readonly string[]
  readonly allowPrivate?: boolean
  readonly timeoutMs?: number
  readonly maxBytes?: number
  readonly maxRedirects?: number
  readonly lookup?: (hostname: string) => Promise<readonly { address: string; family: number }[]>
}

export interface ReadOnlyHttpResult<T> {
  readonly data: T
  readonly status: number
  readonly finalUrl: string
  readonly redirects: number
  readonly pinnedAddress: string
}

const SENSITIVE_QUERY = /(?:password|passwd|secret|token|api[_-]?key|signature|credential)/iu
const FORBIDDEN_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'expect'])

export async function resolveReadOnlyTarget(
  input: string | URL,
  options: ReadOnlyHttpOptions,
): Promise<ResolvedReadOnlyTarget> {
  const url = new URL(input)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('http-protocol-denied')
  if (url.username || url.password || url.hash) throw new Error('http-url-secret-or-fragment-denied')
  for (const key of url.searchParams.keys()) {
    if (SENSITIVE_QUERY.test(key)) throw new Error('http-query-secret-denied')
  }
  const hostname = url.hostname.toLowerCase()
  if (!options.allowlist.map((entry) => entry.toLowerCase()).includes(hostname)) {
    throw new Error('http-target-not-allowlisted')
  }
  const lookup = options.lookup ?? (async (host: string) => dnsLookup(host, { all: true }))
  const addresses = await lookup(hostname)
  if (!Array.isArray(addresses) || addresses.length === 0) throw new Error('http-dns-empty')
  for (const entry of addresses) {
    if (!entry || isIP(entry.address) === 0 || (entry.family !== 4 && entry.family !== 6)) {
      throw new Error('http-dns-invalid')
    }
    if (options.allowPrivate !== true && isPrivateAddress(entry.address)) {
      throw new Error('http-private-address-denied')
    }
  }
  return { url, address: addresses[0]!.address, family: addresses[0]!.family }
}

export class ReadOnlyHttpClient {
  constructor(private readonly options: ReadOnlyHttpOptions) {
    if (options.allowlist.length === 0) throw new Error('http-allowlist-required')
  }

  async getJson<T>(
    input: string | URL,
    options: {
      headers?: Readonly<Record<string, string>>
      guard?: (value: unknown) => T
    } = {},
  ): Promise<ReadOnlyHttpResult<T>> {
    return this.execute(input, options.headers ?? {}, options.guard, 0)
  }

  private async execute<T>(
    input: string | URL,
    headers: Readonly<Record<string, string>>,
    guard: ((value: unknown) => T) | undefined,
    redirectCount: number,
  ): Promise<ReadOnlyHttpResult<T>> {
    const target = await resolveReadOnlyTarget(input, this.options)
    const normalizedHeaders: Record<string, string> = { accept: 'application/json' }
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase()
      if (FORBIDDEN_HEADERS.has(lower)) throw new Error('http-header-denied')
      normalizedHeaders[lower] = value
    }
    const response = await this.request(target, normalizedHeaders)
    const body = await readBody(response, this.options.maxBytes ?? 1_048_576)
    const status = response.statusCode ?? 0
    if ([301, 302, 303, 307, 308].includes(status)) {
      if (redirectCount >= (this.options.maxRedirects ?? 3)) throw new Error('http-redirect-limit')
      const location = response.headers.location
      if (!location) throw new Error('http-redirect-location-missing')
      const next = new URL(location, target.url)
      const sameOrigin = next.origin === target.url.origin
      return this.execute(next, sameOrigin ? headers : {}, guard, redirectCount + 1)
    }
    if (status < 200 || status >= 300) throw new Error(`http-read-status-${status}`)
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      throw new Error('http-json-response-invalid')
    }
    const data = guard ? guard(parsed) : parsed as T
    return {
      data,
      status,
      finalUrl: target.url.toString(),
      redirects: redirectCount,
      pinnedAddress: target.address,
    }
  }

  private request(target: ResolvedReadOnlyTarget, headers: Record<string, string>): Promise<IncomingMessage> {
    const timeoutMs = Math.min(Math.max(this.options.timeoutMs ?? 2000, 1), 30_000)
    const transport = target.url.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
      const request = transport(target.url, {
        method: 'GET',
        lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
        headers,
      }, resolve)
      request.setTimeout(timeoutMs, () => request.destroy(new Error('http-read-timeout')))
      request.once('error', (error) => {
        reject(new Error(error.message === 'http-read-timeout' ? 'http-read-timeout' : 'http-read-network-error'))
      })
      request.end()
    })
  }
}

async function readBody(response: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) {
      response.destroy()
      throw new Error('http-response-too-large')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return isPrivateIpv4(address)
  const parts = ipv6Parts(address)
  if (!parts) return true
  if (parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff) {
    return isPrivateIpv4(`${parts[6]! >> 8}.${parts[6]! & 255}.${parts[7]! >> 8}.${parts[7]! & 255}`)
  }
  if (parts.every((part) => part === 0) || parts.slice(0, 7).every((part) => part === 0)) return true
  if ((parts[0]! & 0xe000) !== 0x2000) return true
  if ((parts[0]! & 0xffc0) === 0xfe80 || (parts[0]! & 0xff00) === 0xff00 || (parts[0]! & 0xfe00) === 0xfc00) {
    return true
  }
  return parts[0] === 0x2002 || (parts[0] === 0x2001 && (parts[1] === 0x0db8 || (parts[1]! & 0xfe00) === 0))
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number)
  const [first, second, third] = parts
  return first === 0 || first === 10 || first === 127 || first! >= 224
    || (first === 169 && second === 254)
    || (first === 172 && second! >= 16 && second! <= 31)
    || (first === 192 && second === 168)
    || (first === 100 && second! >= 64 && second! <= 127)
    || (first === 192 && second === 0 && (third === 0 || third === 2))
    || (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100)))
    || (first === 203 && second === 0 && third === 113)
}

function ipv6Parts(address: string): number[] | null {
  if (address.includes('%')) return null
  const halves = address.toLowerCase().split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves[1] ? halves[1].split(':') : []
  const last = tail.at(-1) ?? head.at(-1)
  let ipv4Tail: number[] = []
  if (last?.includes('.')) {
    const fields = last.split('.')
    if (fields.length !== 4 || fields.some((part) => !/^\d{1,3}$/u.test(part) || Number(part) > 255)) return null
    const bytes = fields.map(Number)
    ipv4Tail = [(bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!]
    if (tail.includes(last)) tail.pop()
    else head.pop()
  }
  const groups = [...head, ...tail]
  if (groups.some((group) => !/^[a-f0-9]{1,4}$/u.test(group))) return null
  const missing = 8 - groups.length - ipv4Tail.length
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null
  return [
    ...head.map((group) => Number.parseInt(group, 16)),
    ...Array(missing).fill(0),
    ...tail.map((group) => Number.parseInt(group, 16)),
    ...ipv4Tail,
  ]
}
