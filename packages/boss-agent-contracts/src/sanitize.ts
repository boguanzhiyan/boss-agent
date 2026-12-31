import { Buffer } from 'node:buffer'

/**
 * 审计文本清洗：脱敏凭据形态串并限制长度。
 * 用于 message / failure_reason 等来自工具错误文本的自由文本列。
 */

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /token=[A-Za-z0-9._~+/=-]{8,}/g, replacement: 'token=<redacted>' },
  { pattern: /\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, replacement: '$1-<redacted>' },
  { pattern: /\b(AKIA|GHp|ghp|xox[baprs]-)[A-Za-z0-9_-]{8,}\b/g, replacement: '<redacted>' },
  { pattern: /Bearer\s+[A-Za-z0-9._-]{8,}/g, replacement: 'Bearer <redacted>' },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: '<private-key-redacted>' },
]

export const AUDIT_TEXT_MAX_BYTES = 2048
const TRUNCATION_MARKER = '…<truncated>'

export function sanitizeAuditText(input: unknown, maxBytes: number = AUDIT_TEXT_MAX_BYTES): string | null {
  if (input === null || input === undefined) return null
  const text = typeof input === 'string' ? input : safeStringify(input)
  let cleaned = text
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement)
  }
  return truncateBytes(cleaned, maxBytes)
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** 按 UTF-8 字节截断并回退到最后一个完整字符边界。 */
export function truncateBytes(text: string, maxBytes: number): string {
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8')
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  if (maxBytes <= markerBytes) {
    // 预算容不下 marker 时，只保证不超长，不附加 marker。
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8').replace(/�+$/u, '')
  }
  const target = maxBytes - markerBytes
  const full = Buffer.from(text, 'utf8')
  let end = target
  // 仅当切点落在某多字节字符中间（target 处是续字节）时才回退。
  if (end < full.length && (full[end]! & 0xc0) === 0x80) {
    while (end > 0 && (full[end - 1]! & 0xc0) === 0x80) end--
    // end-1 是首字节；若该字符字节数未被完整保留，再退一个边界。
    const lead = full[end - 1]!
    const charLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2
    if (target - (end - 1) < charLen) end--
  }
  return full.subarray(0, end).toString('utf8') + TRUNCATION_MARKER
}
