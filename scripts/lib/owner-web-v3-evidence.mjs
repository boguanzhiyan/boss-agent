import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

const HASH_PATHS = [
  'apps/owner-web/src',
  'apps/capability-api/src/owner-config.ts',
  'apps/capability-api/src/owner-composition.ts',
  'apps/capability-api/src/owner-main.ts',
  'apps/capability-api/src/owner-bootstrap.ts',
  'packages/boss-agent-contracts/src/owner-web.ts',
  'plugins/boss-agent-web-ui/src/client',
  'profiles/owner-web',
  'scripts/owner-web-production-smoke.mjs',
  'storage/migrations',
  'tests/owner-web',
]

const SECRET_PATTERN = /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)/iu

export function emptyV3Proof() {
  return {
    model: null,
    requestIdHash: null,
    responseHash: null,
    redactedTranscript: null,
    configHash: null,
    humanApproval: null,
  }
}

export function redactV3Text(value) {
  return String(value)
    .replace(/(?:Bearer|bearer)\s+\S+/gu, 'Bearer [REDACTED]')
    .replace(/(dsh-auth|boss-agent-session|boss-agent-csrf)=[^;\s]+/giu, '$1=[REDACTED]')
    .replace(/(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)(["'\s:=]+)[^\s,;"'}]+/giu,
      (_match, separator) => `secret${separator}[REDACTED]`)
}

export function readRealLlmApproval(env = process.env) {
  const fields = [
    'BOSS_AGENT_REAL_LLM_APPROVED_BY',
    'BOSS_AGENT_REAL_LLM_APPROVED_AT',
    'BOSS_AGENT_REAL_LLM_APPROVAL_SCOPE',
    'BOSS_AGENT_REAL_LLM_APPROVAL_RECORD',
    'BOSS_AGENT_REAL_LLM_MODEL',
    'BOSS_AGENT_REAL_LLM_CONFIG_HASH',
  ]
  for (const field of fields) if (!env[field]) throw new Error(`owner-real-llm-approval-incomplete:${field}`)
  if (env.BOSS_AGENT_REAL_LLM_APPROVAL_SCOPE !== 'T1/T2-native-chat-candidate') {
    throw new Error('owner-real-llm-approval-scope-invalid')
  }
  if (!/^[a-f0-9]{64}$/iu.test(env.BOSS_AGENT_REAL_LLM_CONFIG_HASH)) {
    throw new Error('owner-real-llm-config-hash-invalid')
  }
  return {
    approvedBy: env.BOSS_AGENT_REAL_LLM_APPROVED_BY,
    approvedAt: env.BOSS_AGENT_REAL_LLM_APPROVED_AT,
    scope: env.BOSS_AGENT_REAL_LLM_APPROVAL_SCOPE,
    record: env.BOSS_AGENT_REAL_LLM_APPROVAL_RECORD,
    model: env.BOSS_AGENT_REAL_LLM_MODEL,
    configHash: env.BOSS_AGENT_REAL_LLM_CONFIG_HASH,
  }
}

export function assertNoSecretInV3(index, canaries = []) {
  const serialized = JSON.stringify(index)
  for (const canary of canaries) {
    if (canary && serialized.includes(canary)) throw new Error('owner-v3-secret-canary-detected')
  }
  const text = serialized.replaceAll('\\"', '"')
  const forbidden = [
    /["']?(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)["']?\s*[:=]\s*["']?(?!\[REDACTED\]|null|pending|required|not_|required_|hash|source|incomplete|denied|not_accepted)[^\s,;"'}]+/iu,
    /\bBearer\s+(?!\[REDACTED\])\S+/iu,
    /\b(?:dsh-auth|boss-agent-session|boss-agent-csrf)=(?!\[REDACTED\])\S+/iu,
  ]
  if (forbidden.some(pattern => pattern.test(text))) {
    throw new Error('owner-v3-secret-pattern-detected')
  }
  return 'passed'
}

export async function v3SourceHashes(root) {
  const files = []
  for (const path of HASH_PATHS) await collect(root, path, files)
  const entries = await Promise.all(files.sort().map(async (file) => ({
    path: file,
    sha256: createHash('sha256').update(await readFile(join(root, file))).digest('hex'),
  })))
  return Object.fromEntries(entries.map(({ path, sha256 }) => [path, sha256]))
}

export function v3CommandRecord(command, exitCode, testCount, negativeCases) {
  return { command, exitCode, testCount, negativeCases }
}

export function v3Index(options) {
  const proof = options.realLlmProof ?? emptyV3Proof()
  return {
    schema: 'boss-agent-web-ui-production-evidence/v3',
    topology: 'shared-web',
    role: 'owner',
    productionLaunchApproved: false,
    evidenceClass: options.realLlmRequested ? 'controlled-real-llm-candidate' : 'synthetic-candidate',
    humanAcceptance: 'not_accepted',
    nativeRealtime: options.nativeRealtime,
    nativeCordisPanel: options.nativeCordisPanel,
    v3Schema: proof,
    commands: options.commands,
    negativeCases: options.negativeCases,
    leakScan: options.leakScan,
    sourceHashes: options.sourceHashes,
    configHashes: options.configHashes,
    migrationHashes: options.migrationHashes,
    harnessCommit: options.harnessCommit,
    records: options.records,
    pageErrors: options.pageErrors,
    consoleErrorCategories: options.consoleErrorCategories,
    unexpectedConsoleErrors: options.unexpectedConsoleErrors,
    screenshots: options.screenshots,
    v2Superseded: false,
    t1: options.realLlmRequested ? options.t1 : 'NOT_RUN',
    t2: options.realLlmRequested ? options.t2 : 'NOT_RUN',
  }
}

async function collect(root, path, output) {
  const absolute = join(root, path)
  let info
  try { info = await stat(absolute) } catch { return }
  if (info.isFile()) {
    if (!SECRET_PATTERN.test(path)) output.push(relative(root, absolute).replaceAll('\\', '/'))
    return
  }
  if (!info.isDirectory()) return
  for (const entry of await readdir(absolute, { withFileTypes: true })) {
    await collect(root, join(path, entry.name), output)
  }
}
