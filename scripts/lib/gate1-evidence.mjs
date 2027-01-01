import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { HARNESS_COMMIT, HARNESS_TAG, redactText, redactValue } from './gate0-spike-lib.mjs'

const commonRequirements = {
  '001': ['REQ-BASE-001', 'REQ-BASE-002'],
  '002': ['REQ-GATE-004', 'REQ-GATE-005'],
  '003': ['REQ-GATE-004'],
  '004': ['REQ-AUTH-001', 'REQ-AUTH-002'],
  '005': ['REQ-AUTH-005', 'REQ-RUNTIME-001'],
  '006': ['REQ-AUTH-003'],
  '007': ['REQ-RUNTIME-001', 'REQ-RUNTIME-002'],
  '008': ['REQ-RUNTIME-002', 'REQ-RUNTIME-004', 'REQ-RUNTIME-005'],
  '009': ['REQ-AUTH-006', 'REQ-AUTH-007', 'REQ-DATA-005'],
  '010': ['REQ-DATA-007'],
  '011': ['REQ-DATA-004', 'REQ-P1-WEB-007', 'REQ-GATE-003'],
  '012': ['REQ-DATA-008', 'REQ-GATE-005'],
  '013': ['REQ-DATA-003', 'REQ-DATA-006', 'REQ-GATE-005'],
  '014': ['REQ-SHARED-005', 'REQ-P1-WEB-006', 'REQ-DESK-008'],
  '015': ['REQ-GATE-006'],
  '016': ['REQ-GATE-008', 'REQ-TOPO-007'],
}

const sharedRequirements = {
  '001': ['REQ-SHARED-001', 'REQ-SHARED-005'],
  '002': ['REQ-SHARED-002', 'REQ-TOPO-005'],
  '003': ['REQ-SHARED-003', 'REQ-SHARED-006'],
  '004': ['REQ-TOPO-006', 'REQ-SHARED-002'],
  '005': ['REQ-SHARED-004', 'REQ-SHARED-005'],
  '006': ['REQ-SHARED-004', 'REQ-SHARED-007', 'REQ-AUTH-008', 'REQ-GATE-003'],
  '007': ['REQ-SHARED-006', 'REQ-AUTH-008', 'REQ-GATE-003'],
  '008': ['REQ-GATE-005', 'REQ-GATE-007'],
  '009': ['REQ-RUNTIME-007'],
  '010': ['REQ-SHARED-002', 'REQ-P1-WEB-006'],
  '011': ['REQ-SHARED-002'],
  '012': ['REQ-P1-WEB-002', 'REQ-P1-WEB-006', 'REQ-DATA-007', 'REQ-DATA-008', 'REQ-AUTH-006'],
  '013': ['REQ-P1-WEB-003', 'REQ-P1-WEB-004', 'REQ-P1-WEB-005', 'REQ-P1-WEB-006', 'REQ-P1-WEB-007'],
}

const adaptedCommon = new Set(['003', '005', '011', '015', '016'])
const candidateSchemaFiles = [
  'scripts/lib/gate1-capability-policy.mjs',
  'scripts/lib/gate1-common.mjs',
  'scripts/lib/gate1-credential-store.mjs',
  'scripts/lib/gate1-gateway.mjs',
  'scripts/lib/gate1-owner-domain.mjs',
  'scripts/lib/gate1-session-adapter.mjs',
]

function scenario(id, topology, requirements, applicability) {
  return {
    id,
    topology,
    requirements,
    applicability,
    given: 'An isolated test tenant, test principals, SharedRuntimeHome and test Boss Agent DB.',
    when: `Execute ${id} with the fixed Harness and real test services.`,
    then: 'Observed results and negative cases satisfy the Gate 1 scenario contract.',
  }
}

const common = Object.entries(commonRequirements).map(([suffix, requirements]) =>
  scenario(`G1-COMMON-${suffix}`, 'common', requirements, adaptedCommon.has(suffix) ? 'adapted' : 'in-scope'))
const shared = Object.entries(sharedRequirements).map(([suffix, requirements]) =>
  scenario(`G1-SHARED-${suffix}`, 'shared-web', requirements, suffix === '011' ? 'not_applicable' : 'in-scope'))
const desktop = Array.from({ length: 13 }, (_, index) => {
  const suffix = String(index + 1).padStart(3, '0')
  return scenario(`G1-DESK-${suffix}`, 'desktop', ['REQ-TOPO-007'], 'deferred')
})

export const GATE1_SCENARIOS = Object.freeze([...common, ...shared, ...desktop])
export const GATE1_IDS = Object.freeze(GATE1_SCENARIOS.map(item => item.id))
export const GATE1_PHASE1_IDS = Object.freeze([...common, ...shared].map(item => item.id))

export function scenarioDefinition(id) {
  const definition = GATE1_SCENARIOS.find(item => item.id === id)
  if (!definition) throw new Error(`Unknown Gate 1 scenario: ${id}`)
  return definition
}

export function initialRecord(id) {
  const definition = scenarioDefinition(id)
  return {
    ...definition,
    status: definition.applicability === 'not_applicable' ? 'not_applicable' : 'not_tested',
    command: `node scripts/gate1-shared-web.mjs --only ${id}`,
    exitCode: null,
    testCounts: { passed: 0, failed: 0, blocked: 0 },
    runtimeGeneration: 'redacted',
    evidence: [],
    negativeCases: [],
    blocking: false,
    conclusion: definition.applicability === 'not_applicable'
      ? 'ADR-0005 selected the encrypted credential vault; authenticated IPC is not applicable.'
      : definition.applicability === 'deferred'
        ? 'Desktop is deferred for phase 1 and is not part of the shared-web Gate 1 result.'
        : 'Scenario has not been executed.',
    decisionRef: definition.applicability === 'not_applicable' ? 'docs/adr/0005-credential-boundaries.md' : null,
  }
}

export async function candidateFingerprint(root) {
  const fixtureFiles = []
  async function collectFixtures(directory) {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await collectFixtures(path)
      else if (entry.isFile()) fixtureFiles.push(relative(root, path))
    }
  }
  await collectFixtures(join(root, 'tests/gate1/fixtures'))
  const paths = [
    'package.json', 'pnpm-lock.yaml', 'scripts/gate1-shared-web.mjs',
    'scripts/lib/gate0-web.mjs', 'scripts/lib/gate0-spike-lib.mjs',
    'packages/boss-agent-storage/src/index.ts', 'packages/boss-agent-storage/lib/index.js', 'packages/boss-agent-storage/package.json',
    ...(await readdir(join(root, 'scripts/lib'))).filter(name => /^gate1-.*\.mjs$/u.test(name)).map(name => `scripts/lib/${name}`),
    ...(await readdir(join(root, 'tests/scripts'))).filter(name => /^gate1-.*\.test\.ts$/u.test(name)).map(name => `tests/scripts/${name}`),
    ...fixtureFiles,
  ].sort()
  const files = []
  const aggregate = createHash('sha256')
  for (const path of paths) {
    const contents = await readFile(join(root, path))
    const sha256 = createHash('sha256').update(contents).digest('hex')
    files.push({ path: relative(root, join(root, path)), sha256 })
    aggregate.update(path).update('\0').update(contents).update('\0')
  }
  const schemaAggregate = createHash('sha256')
  for (const path of candidateSchemaFiles) {
    const contents = await readFile(join(root, path))
    schemaAggregate.update(path).update('\0').update(contents).update('\0')
  }
  return {
    algorithm: 'sha256',
    sourceHash: aggregate.digest('hex'),
    candidateSchemaVersion: 'gate1-candidate-schema-2',
    candidateSchemaHash: schemaAggregate.digest('hex'),
    candidateSchemaFiles: [...candidateSchemaFiles],
    files,
  }
}

export function summarize(records, { fullExecution = true } = {}) {
  const counts = { not_tested: 0, passed: 0, failed: 0, blocked: 0, not_applicable: 0 }
  for (const record of records) {
    if (!(record.status in counts)) throw new Error(`Unknown Gate 1 status: ${record.status}`)
    counts[record.status] += 1
  }
  const byId = new Map(records.map(record => [record.id, record]))
  const missing = GATE1_PHASE1_IDS.filter(id => !byId.has(id))
  const failed = records.some(record => record.status === 'failed' || record.status === 'blocked')
  const phase1Complete = fullExecution && missing.length === 0 && GATE1_PHASE1_IDS.every(id => {
    const record = byId.get(id)
    return record && (record.status === 'passed'
      || (record.applicability === 'not_applicable' && record.status === 'not_applicable'))
  })
  return {
    counts,
    missing,
    status: failed ? 'blocked' : phase1Complete ? 'passed' : 'not_tested',
    gate1Passed: phase1Complete && !failed,
    productionImplementationUnlocked: false,
    productionApprovalRequired: true,
  }
}

export async function writeEvidenceBundle(output, records, context = {}) {
  await mkdir(output, { recursive: false, mode: 0o700 })
  const { candidate, ...execution } = context
  const files = []
  for (const record of records) {
    const filename = `${record.id}.json`
    await writeFile(join(output, filename), `${JSON.stringify(redactValue(record), null, 2)}\n`, { mode: 0o600 })
    files.push({ id: record.id, path: filename, status: record.status, applicability: record.applicability })
  }
  const summary = summarize(records, { fullExecution: context.fullExecution ?? true })
  const index = redactValue({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    harness: { tag: HARNESS_TAG, commit: HARNESS_COMMIT },
    candidate: candidate ?? null,
    execution,
    summary,
    evidence: files,
  })
  await writeFile(join(output, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 })
  const lines = [
    '# Gate 1 shared-web evidence', '',
    `- Status: **${summary.status}**`,
    `- Gate 1 passed: **${summary.gate1Passed ? 'yes' : 'no'}**`,
    '- Production implementation: **LOCKED; separate human approval required after Gate 1.**', '',
    '| ID | Applicability | Status | Conclusion |', '|---|---|---|---|',
    ...records.map(record => `| ${record.id} | ${record.applicability} | ${record.status} | ${record.conclusion.replaceAll('|', '\\|')} |`),
    '',
  ]
  await writeFile(join(output, 'README.md'), `${redactText(lines.join('\n'))}\n`, { mode: 0o600 })
  await assertBundleRedacted(output)
  return summary
}

export async function assertBundleRedacted(output) {
  for (const name of await readdir(output)) {
    const text = await readFile(join(output, name), 'utf8')
    if (/[?&]token=(?!<redacted>)/iu.test(text)
      || /\bdsh-auth-[A-Za-z0-9_-]+=(?!<redacted>)[^;\s]+/u.test(text)
      || /\bBearer\s+(?!<redacted>)[A-Za-z0-9._~+\/-]+/iu.test(text)
      || /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/u.test(text)) {
      throw new Error(`Gate 1 evidence leak scan failed: ${name}`)
    }
  }
}
