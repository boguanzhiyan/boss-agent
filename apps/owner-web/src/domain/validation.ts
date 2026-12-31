import { randomUUID } from 'node:crypto'

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const SENSITIVE_KEY = /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)/iu
const READ_ONLY_TOOLS = new Set(['connection.query', 'data.analyze'])

export function requiredIdentifier(value: unknown, code: string): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(code)
  return value
}

export function requiredText(value: unknown, code: string, maxLength = 4096): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new Error(code)
  }
  return value
}

/** 员工头像标识（mockup role-modal avatar 字段）：一个汉字、字母或图标。
 * 可选字段——未提供时回落空串，读取端以名称首字符兜底。 */
export function requiredAvatar(value: unknown): string {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw new Error('employee-avatar-invalid')
  const avatar = value.trim()
  if ([...avatar].length > 2) throw new Error('employee-avatar-invalid')
  return avatar
}

export function requiredKey(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN.test(value)) throw new Error('idempotency-key-required')
  return value
}

export function requiredVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error('resource-version-invalid')
  return value as number
}

export function stringList(value: unknown, code: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error(code)
  const result = value.map((entry) => {
    if (typeof entry !== 'string' || !TOKEN.test(entry)) throw new Error(code)
    return entry
  })
  if (new Set(result).size !== result.length) throw new Error(code)
  return result
}

export function readOnlyTools(value: unknown): readonly string[] {
  const tools = stringList(value, 'employee-tools-invalid')
  if (tools.some((tool) => !READ_ONLY_TOOLS.has(tool))) throw new Error('employee-write-tool-denied')
  return tools
}

export function safeConfiguration(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('connection-config-invalid')
  }
  assertSafeJson(value, 0)
  const serialized = JSON.stringify(value)
  if (Buffer.byteLength(serialized, 'utf8') > 32_768) throw new Error('connection-config-too-large')
  return structuredClone(value) as Readonly<Record<string, unknown>>
}

export function assertSafeJson(value: unknown, depth = 0): void {
  if (depth > 12) throw new Error('json-depth-denied')
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('json-value-invalid')
  if (Array.isArray(value)) {
    for (const entry of value) assertSafeJson(entry, depth + 1)
    return
  }
  if (typeof value !== 'object' || value === null) return
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) throw new Error(`secret-field-denied:${key}`)
    assertSafeJson(entry, depth + 1)
  }
}

export function parseJson<T>(value: string): T {
  return JSON.parse(value) as T
}

export function newId(): string {
  return randomUUID()
}
