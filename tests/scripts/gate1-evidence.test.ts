import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GATE1_IDS, GATE1_PHASE1_IDS, initialRecord, scenarioDefinition,
  candidateFingerprint, summarize, writeEvidenceBundle,
} from '../../scripts/lib/gate1-evidence.mjs'
import { hasScenarioTests } from '../../scripts/lib/gate1-test-map.mjs'

const directories: string[] = []
const candidateSchemaFiles = [
  'scripts/lib/gate1-capability-policy.mjs',
  'scripts/lib/gate1-common.mjs',
  'scripts/lib/gate1-credential-store.mjs',
  'scripts/lib/gate1-gateway.mjs',
  'scripts/lib/gate1-owner-domain.mjs',
  'scripts/lib/gate1-session-adapter.mjs',
]
const requiredFingerprintFiles = [
  'package.json',
  'pnpm-lock.yaml',
  'scripts/gate1-shared-web.mjs',
  'scripts/lib/gate0-web.mjs',
  'scripts/lib/gate0-spike-lib.mjs',
  'packages/boss-agent-storage/src/index.ts',
  'packages/boss-agent-storage/lib/index.js',
  'packages/boss-agent-storage/package.json',
  ...candidateSchemaFiles,
]

async function createFingerprintFixture() {
  const root = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-fingerprint-'))
  directories.push(root)
  for (const path of requiredFingerprintFiles) {
    const target = join(root, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, `fixture: ${path}\n`)
  }
  await mkdir(join(root, 'tests/scripts'), { recursive: true })
  return root
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('Gate 1 scenario and evidence state machine', () => {
  it('registers common, shared and deferred desktop scenarios without status ambiguity', () => {
    expect(GATE1_IDS).toHaveLength(42)
    expect(GATE1_PHASE1_IDS).toHaveLength(29)
    expect(new Set(GATE1_IDS).size).toBe(42)
    expect(initialRecord('G1-SHARED-011')).toMatchObject({
      status: 'not_applicable',
      applicability: 'not_applicable',
      decisionRef: expect.stringContaining('0005'),
    })
    expect(initialRecord('G1-DESK-001')).toMatchObject({ status: 'not_tested', applicability: 'deferred' })
    expect(scenarioDefinition('G1-COMMON-011').applicability).toBe('adapted')
    expect(GATE1_PHASE1_IDS.filter(id => initialRecord(id).status !== 'not_applicable' && !hasScenarioTests(id))).toEqual([])
  })

  it('does not unlock production or report Gate 1 passed for missing, partial or failed runs', () => {
    const all = GATE1_PHASE1_IDS.map(initialRecord)
    expect(summarize(all)).toMatchObject({ status: 'not_tested', gate1Passed: false, productionImplementationUnlocked: false })
    const passed = all.map(record => record.status === 'not_applicable' ? record : { ...record, status: 'passed' })
    expect(summarize(passed)).toMatchObject({ status: 'passed', gate1Passed: true, productionImplementationUnlocked: false })
    expect(summarize(passed, { fullExecution: false })).toMatchObject({ status: 'not_tested', gate1Passed: false })
    const failed = passed.map(record => record.id === 'G1-SHARED-001' ? { ...record, status: 'failed' } : record)
    expect(summarize(failed)).toMatchObject({ status: 'blocked', gate1Passed: false })
  })

  it('writes redacted machine and human readable evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-test-'))
    directories.push(directory)
    const output = join(directory, 'evidence')
    const summary = await writeEvidenceBundle(output, [initialRecord('G1-SHARED-011')], { fullExecution: false })
    expect(summary.gate1Passed).toBe(false)
    const index = JSON.parse(await readFile(join(output, 'index.json'), 'utf8'))
    expect(index.evidence[0]).toMatchObject({ id: 'G1-SHARED-011', status: 'not_applicable' })
    expect(index.summary.productionImplementationUnlocked).toBe(false)
    expect(await readFile(join(output, 'README.md'), 'utf8')).toContain('LOCKED')
  })

  it('binds evidence to candidate source, configuration and schema fingerprints', async () => {
    const root = new URL('../../', import.meta.url).pathname
    const fingerprint = await candidateFingerprint(root)
    expect(fingerprint.sourceHash).toMatch(/^[a-f0-9]{64}$/u)
    expect(fingerprint.candidateSchemaVersion).toBe('gate1-candidate-schema-2')
    expect(fingerprint.candidateSchemaHash).toMatch(/^[a-f0-9]{64}$/u)
    expect(fingerprint.candidateSchemaFiles).toEqual(candidateSchemaFiles)
    expect(fingerprint.files.map((file: { path: string }) => file.path)).toContain('scripts/lib/gate1-owner-domain.mjs')
    expect(fingerprint.files.map((file: { path: string }) => file.path)).toContain('pnpm-lock.yaml')
    expect(fingerprint.files.map((file: { path: string }) => file.path)).toEqual(expect.arrayContaining([
      'scripts/lib/gate0-web.mjs',
      'scripts/lib/gate0-spike-lib.mjs',
      'packages/boss-agent-storage/src/index.ts',
      'packages/boss-agent-storage/lib/index.js',
      'packages/boss-agent-storage/package.json',
    ]))
  })

  it('changes the aggregate source hash when a runtime or storage dependency changes', async () => {
    const dependencies = [
      'scripts/lib/gate0-web.mjs',
      'scripts/lib/gate0-spike-lib.mjs',
      'packages/boss-agent-storage/src/index.ts',
      'packages/boss-agent-storage/lib/index.js',
      'packages/boss-agent-storage/package.json',
    ]
    for (const path of dependencies) {
      const root = await createFingerprintFixture()
      const before = await candidateFingerprint(root)
      await writeFile(join(root, path), `changed dependency: ${path}\n`)
      const after = await candidateFingerprint(root)
      expect(after.sourceHash, path).not.toBe(before.sourceHash)
    }
  })

  it('hashes every Gate 1 schema implementation as candidate-only schema evidence', async () => {
    const root = await createFingerprintFixture()
    const before = await candidateFingerprint(root)
    expect(before.candidateSchemaVersion).toBe('gate1-candidate-schema-2')
    expect(before.candidateSchemaHash).toMatch(/^[a-f0-9]{64}$/u)
    expect(before.candidateSchemaFiles).toEqual(candidateSchemaFiles)
    for (const path of candidateSchemaFiles) {
      const target = join(root, path)
      const original = await readFile(target, 'utf8')
      await writeFile(target, `${original}schema change\n`)
      const after = await candidateFingerprint(root)
      expect(after.candidateSchemaHash, path).not.toBe(before.candidateSchemaHash)
      expect(after.sourceHash, path).not.toBe(before.sourceHash)
      await writeFile(target, original)
    }
  })
})
