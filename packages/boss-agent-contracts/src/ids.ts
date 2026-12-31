import { createHash, randomBytes } from 'node:crypto'

/**
 * 时间有序标识符：48 位毫秒时间戳（base32）+ 10 字节随机。
 * 单进程单连接下单调概率足够，不依赖第三方包。
 */
export function timeOrderedId(now: number = Date.now()): string {
  const ts = now.toString(32).padStart(10, '0')
  const rand = randomBytes(10).toString('base64url').slice(0, 13)
  return `${ts}${rand}`
}

/** 对完整规范化参数计算 SHA-256（hex）。 */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex')
}

/** 稳定序列化：对象键排序，保证等价参数 hash 一致。 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`
}
