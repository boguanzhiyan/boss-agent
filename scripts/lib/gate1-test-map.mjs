import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { initialRecord } from './gate1-evidence.mjs'

const exec = promisify(execFile)
const runtimeSuite = 'tests/scripts/gate1-shared-runtime.test.ts'
const vaultSuite = 'tests/scripts/gate1-credential-store.test.ts'
const connectorSuite = 'tests/scripts/gate1-connectors.test.ts'
const ownerSuite = 'tests/scripts/gate1-owner-domain.test.ts'
const commonSuite = 'tests/scripts/gate1-common.test.ts'
const sessionSuite = 'tests/scripts/gate1-session-ui.test.ts'
const browserSuite = 'tests/scripts/gate1-owner-browser.test.ts'

const mappings = {
  'G1-COMMON-001': [
    [commonSuite, 'G1-COMMON-001 verifies the fixed Harness, build hashes and forbidden dependency probes'],
  ],
  'G1-COMMON-002': [
    [commonSuite, 'G1-COMMON-002 keeps management, approvals, tasks and audit available while Harness is down'],
  ],
  'G1-COMMON-003': [
    [commonSuite, 'G1-COMMON-003 blocks AI independently for every missing common or shared readiness input'],
  ],
  'G1-COMMON-004': [
    [commonSuite, 'G1-COMMON-004 randomizes initialization, forces password change, locks failures and audits entry'],
  ],
  'G1-COMMON-005': [
    [commonSuite, 'G1-COMMON-005 denies non-Owner definitions, profile writes and plugin RPC with audit'],
  ],
  'G1-COMMON-006': [
    [commonSuite, 'G1-COMMON-006 permits assistant drafts but requires a human Owner actor for confirmation and enable'],
  ],
  'G1-COMMON-007': [
    [commonSuite, 'G1-COMMON-007 creates 100 definitions without changing shared Profile or preset artifacts'],
  ],
  'G1-COMMON-008': [
    [sessionSuite, 'G1-COMMON-008 projects the published default employee onto a real stable Harness preset'],
  ],
  'G1-COMMON-009': [
    [commonSuite, 'G1-COMMON-009 revalidates zero-cache revocation before sync and async dispatch with zero external calls'],
  ],
  'G1-COMMON-010': [
    [commonSuite, 'G1-COMMON-010 enforces Skill, Connection and Authorization switches independently'],
  ],
  'G1-COMMON-011': [
    [sessionSuite, 'G1-COMMON-011 and G1-SHARED-006 isolate two principals and two employees under real concurrent RPC'],
  ],
  'G1-COMMON-012': [
    [commonSuite, 'G1-COMMON-012 deduplicates duplicate and concurrent operations with scoped fingerprints'],
    [commonSuite, 'G1-COMMON-012 persists unknown outcomes, blocks silent replay and reconciles after reopen'],
  ],
  'G1-COMMON-013': [
    [sessionSuite, 'G1-COMMON-013 fences stale generation preserves Boss Agent facts and requires explicit reconciliation'],
  ],
  'G1-COMMON-014': [
    [commonSuite, 'G1-COMMON-014 redacts chat canaries and detects residual credential leaks without echoing secrets'],
    [ownerSuite, 'redacts pasted secrets before persistence and model entry'],
  ],
  'G1-COMMON-015': [
    [commonSuite, 'G1-COMMON-015 upgrades and rolls back contracts with a fresh runtime generation'],
  ],
  'G1-COMMON-016': [
    [commonSuite, 'G1-COMMON-016 checks ADR, scope, review, PR and deferred-topology consistency'],
  ],
  'G1-SHARED-001': [
    [runtimeSuite, 'keeps Harness cookie inside the vault and exposes only Boss Agent login state'],
  ],
  'G1-SHARED-002': [
    [runtimeSuite, 'restores the same cookie after gateway-only restart without changing runtime PID or generation'],
    [vaultSuite, 'stores only ciphertext and enforces caller, tenant, runtime and domain ACLs'],
    [vaultSuite, 'fails closed on ciphertext tampering, revocation and purge'],
    [vaultSuite, 'reunwraps DEKs on master rotation and survives gateway process reopen'],
  ],
  'G1-SHARED-003': [
    [runtimeSuite, 'fences old employee sessions after runtime restart and reconciles through new sessions'],
  ],
  'G1-SHARED-004': [
    [runtimeSuite, 'restores the same cookie after gateway-only restart without changing runtime PID or generation'],
  ],
  'G1-SHARED-005': [
    [sessionSuite, 'G1-SHARED-005 enforces mounted authority Host Origin CSRF and cross-site boundaries'],
  ],
  'G1-SHARED-006': [
    [sessionSuite, 'G1-COMMON-011 and G1-SHARED-006 isolate two principals and two employees under real concurrent RPC'],
    [runtimeSuite, 'enforces RPC allowlist, session ownership, response filtering and tenant isolation'],
    [runtimeSuite, 'rejects non-Owner roles, cross-origin calls and logout reuse'],
  ],
  'G1-SHARED-007': [
    [sessionSuite, 'G1-SHARED-007 binds request tickets to principal session turn call expiry and runtime generation'],
  ],
  'G1-SHARED-008': [
    [sessionSuite, 'G1-SHARED-008 recovers Boss Agent DB business facts when the native session files are lost'],
  ],
  'G1-SHARED-009': [
    [sessionSuite, 'G1-SHARED-009 serves the real native chat shell and assets with a temporary Owner slot and no Harness credential'],
  ],
  'G1-SHARED-010': [
    [vaultSuite, 'stores only ciphertext and enforces caller, tenant, runtime and domain ACLs'],
    [vaultSuite, 'fails closed on ciphertext tampering, revocation and purge'],
    [vaultSuite, 'reunwraps DEKs on master rotation and survives gateway process reopen'],
    [vaultSuite, 'uses independent vaults and keys for data-source and Harness credentials'],
    [vaultSuite, 'restores the previous master key state when rewrapping fails'],
  ],
  'G1-SHARED-012': [
    [connectorSuite, 'rechecks every redirect, pins DNS and returns traceable analysis'],
    [connectorSuite, 'rejects non-allowlisted hosts and rebinding to private addresses before connecting'],
    [connectorSuite, 'executes only one read-only SELECT and blocks writes and side-effect functions'],
    [ownerSuite, 'enforces connection authorization separation, confirmation once and idempotent enable'],
    [ownerSuite, 'expires confirmations across downtime and rejects snapshot or cross-principal replay'],
    [ownerSuite, 'uses zero authorization cache so every revocation denies the next call'],
    [ownerSuite, 'tests draft connections and reconciles duplicate enable across service instances'],
    [ownerSuite, 'records timeout outcomes as unknown and prevents silent retry or cross-tenant result access'],
  ],
  'G1-SHARED-013': [
    [browserSuite, 'G1-SHARED-013 completes connection employee publishing binding and analysis in a real browser'],
    [ownerSuite, 'publishes and binds versioned employees then persists analysis and recovers after reopen'],
    [ownerSuite, 'creates 100 employee definitions without changing the delivery profile'],
    [ownerSuite, 'redacts pasted secrets before persistence and model entry'],
  ],
}

export function hasScenarioTests(id) {
  return Array.isArray(mappings[id])
}

async function runTest(root, file, title, cache) {
  const key = `${file}\0${title}`
  if (cache.has(key)) return cache.get(key)
  const directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-vitest-'))
  const reportPath = join(directory, 'report.json')
  const command = `pnpm exec vitest run ${file} -t ${JSON.stringify(title)} --reporter=json --outputFile=<report>`
  let exitCode = 0
  let diagnostic = ''
  try {
    await exec('pnpm', ['exec', 'vitest', 'run', file, '-t', title, '--reporter=json', `--outputFile=${reportPath}`], {
      cwd: root,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 180_000,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    })
  } catch (error) {
    exitCode = typeof error.code === 'number' ? error.code : 1
    diagnostic = String(error.stderr ?? error.message)
  }
  let assertions = []
  try {
    const report = JSON.parse(await readFile(reportPath, 'utf8'))
    assertions = report.testResults.flatMap(result => result.assertionResults)
  } catch (error) {
    exitCode ||= 1
    diagnostic = [diagnostic, `vitest-report-unavailable: ${error instanceof Error ? error.message : String(error)}`]
      .filter(Boolean).join('\n')
  }
  const assertion = assertions.find(item => item.title === title)
  await rm(directory, { recursive: true, force: true })
  const result = {
    command,
    exitCode,
    passed: exitCode === 0 && assertion?.status === 'passed',
    evidence: {
      kind: 'vitest',
      file,
      fullName: assertion?.fullName ?? title,
      status: assertion?.status ?? 'missing',
      durationMs: assertion?.duration ?? null,
      failureMessages: assertion?.failureMessages ?? [],
      diagnostic,
    },
  }
  cache.set(key, result)
  return result
}

export async function executeScenarioTests(root, id, cache = new Map()) {
  const tests = mappings[id]
  if (!tests) return initialRecord(id)
  const results = []
  for (const [file, title] of tests) results.push(await runTest(root, file, title, cache))
  const failed = results.filter(result => !result.passed)
  return {
    ...initialRecord(id),
    status: failed.length ? 'failed' : 'passed',
    command: results.map(result => result.command).join(' && '),
    exitCode: failed.length ? failed[0].exitCode : 0,
    testCounts: {
      passed: results.length - failed.length,
      failed: failed.length,
      blocked: 0,
    },
    evidence: results.map(result => result.evidence),
    negativeCases: ['See mapped Vitest assertions and redacted failure diagnostics.'],
    blocking: failed.length > 0,
    conclusion: failed.length
      ? `${failed.length}/${results.length} mapped tests failed; scenario is blocking.`
      : `${results.length} mapped tests passed against real candidate components.`,
  }
}
