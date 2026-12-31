import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const HARNESS_TAG = 'dsh-v0.1.7-rc.1'
export const HARNESS_COMMIT = '46a7f68b0922371ce7144b668b90e377d8e799f4'

const definitions = {
  'G0-ENV-001': ['common', ['REQ-BASE-001']],
  'G0-ENV-002': ['common', ['REQ-GATE-002', 'REQ-TOPO-003']],
  'G0-ENV-003': ['common', ['REQ-BASE-002']],
  'G0-ENV-004': ['common', ['REQ-SHARED-005', 'REQ-DESK-008']],
  'G0-ENV-005': ['common', ['REQ-GATE-002']],
  'G0-ENV-006': ['common', ['REQ-GATE-001', 'REQ-GATE-002']],
  'G0-WEB-001': ['shared-web', ['REQ-SHARED-001', 'REQ-SHARED-005']],
  'G0-WEB-002': ['shared-web', ['REQ-SHARED-001', 'REQ-SHARED-003']],
  'G0-WEB-003': ['shared-web', ['REQ-SHARED-004', 'REQ-SHARED-005']],
  'G0-WEB-004': ['shared-web', ['REQ-RUNTIME-007', 'REQ-GATE-002']],
  'G0-WEB-005': ['shared-web', ['REQ-RUNTIME-003', 'REQ-RUNTIME-005', 'REQ-GATE-002']],
  'G0-WEB-006': ['shared-web', ['REQ-RUNTIME-001', 'REQ-AUTH-005']],
  'G0-WEB-007': ['shared-web', ['REQ-TOPO-003', 'REQ-TOPO-006', 'REQ-SHARED-003']],
  'G0-DESK-001': ['desktop', ['REQ-DESK-001', 'REQ-TOPO-001']],
  'G0-DESK-002': ['desktop', ['REQ-TOPO-004', 'REQ-DESK-002']],
  'G0-DESK-003': ['desktop', ['REQ-DESK-002', 'REQ-DESK-003']],
  'G0-DESK-004': ['desktop', ['REQ-DESK-003', 'REQ-TOPO-004']],
  'G0-DESK-005': ['desktop', ['REQ-TOPO-003', 'REQ-DESK-009']],
  'G0-DESK-006': ['desktop', ['REQ-RUNTIME-007', 'REQ-GATE-002']],
  'G0-DESK-007': ['desktop', ['REQ-DESK-004', 'REQ-DESK-008']],
  'G0-DESK-008': ['desktop', ['REQ-DESK-009', 'REQ-TOPO-003']],
  'G0-SEC-001': ['common', ['REQ-SHARED-003', 'REQ-TOPO-006']],
  'G0-SEC-002': ['common', ['REQ-SHARED-004']],
  'G0-SEC-003': ['common', ['REQ-SHARED-005']],
  'G0-SEC-004': ['common', ['REQ-BASE-002', 'REQ-GATE-002']],
}

export const PROBE_IDS = Object.freeze(Object.keys(definitions))

const sensitiveKey = /^(?:authorization|cookie|set-cookie|password|secret|token|api[_-]?key|private[_-]?key|hostCookie|credentialValue|credentialSecret)$/iu

export function redactText(value) {
  return String(value)
    .replace(/([?&]token=)[^\s&)"']+/giu, '$1<redacted>')
    .replace(/\b(dsh-auth-[A-Za-z0-9_-]+=)[^;\s]+/gu, '$1<redacted>')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/giu, '$1<redacted>')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '<redacted-jwt>')
    .replace(/((?:set-cookie|cookie|authorization)\s*[:=]\s*)[^\r\n]+/giu, '$1<redacted>')
}

export function redactValue(value, key = '') {
  if (sensitiveKey.test(key)) return '<redacted>'
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map(item => redactValue(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactValue(item, name)]))
  }
  return value
}

export function redactedHome(home) {
  return `SpikeTempHome-${createHash('sha256').update(home).digest('hex').slice(0, 12)}`
}

export function evidence(id, options = {}) {
  const definition = definitions[id]
  if (!definition) throw new Error(`Unknown Gate 0 probe: ${id}`)
  return {
    id,
    topology: definition[0],
    status: options.status ?? 'observed',
    requirements: definition[1],
    harness: { tag: HARNESS_TAG, commit: HARNESS_COMMIT.slice(0, 7) },
    home: options.home ?? 'not-applicable',
    evidence: options.evidence ?? [],
    redacted: true,
    writes: options.writes ?? [],
    conclusion: options.conclusion ?? '',
  }
}

export function failedEvidence(id, error, options = {}) {
  return evidence(id, {
    ...options,
    status: options.status ?? 'failed',
    evidence: [...options.evidence ?? [], { kind: 'diagnostic', message: redactText(error instanceof Error ? error.message : String(error)) }],
  })
}

export async function readUpstream(root, relativePath) {
  return readFile(join(root, 'upstream/deepseek-harness', relativePath), 'utf8')
}

export async function sourceEvidence(root, relativePath, patterns) {
  const text = await readUpstream(root, relativePath)
  return patterns.map(pattern => {
    const match = pattern.exec(text)
    if (!match) throw new Error(`${relativePath} missing expected mechanism ${pattern}`)
    const line = text.slice(0, match.index).split('\n').length
    return { kind: 'source', path: `upstream/deepseek-harness/${relativePath}`, line, mechanism: String(pattern) }
  })
}

export function summarize(records) {
  const counts = { observed: 0, failed: 0, blocked: 0 }
  for (const record of records) counts[record.status] += 1
  const missing = PROBE_IDS.filter(id => !records.some(record => record.id === id))
  return {
    counts,
    missing,
    status: missing.length || counts.failed || counts.blocked ? 'blocked' : 'observed',
    gate0Complete: !missing.length && records.every(record => record.status === 'observed'),
  }
}
