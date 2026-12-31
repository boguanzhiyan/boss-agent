#!/usr/bin/env node
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  GATE1_IDS, GATE1_PHASE1_IDS, GATE1_SCENARIOS, initialRecord,
  candidateFingerprint, scenarioDefinition, writeEvidenceBundle,
} from './lib/gate1-evidence.mjs'
import { redactText } from './lib/gate0-spike-lib.mjs'
import { executeScenarioTests, hasScenarioTests } from './lib/gate1-test-map.mjs'

export const BASE = fileURLToPath(new URL('../', import.meta.url))

function parseArgs(argv) {
  const options = { fullExecution: true, list: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--output') {
      options.output = argv[index + 1]
      index += 1
      if (!options.output) throw new Error('--output requires a new directory')
    } else if (arg === '--only') {
      options.only = argv[index + 1]
      index += 1
      scenarioDefinition(options.only)
      options.fullExecution = false
    } else if (arg === '--list') options.list = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write('Usage: node scripts/gate1-shared-web.mjs [--list] [--only <G1-ID>] [--output <new-directory>]\n')
    return
  }
  if (options.list) {
    process.stdout.write(`${GATE1_SCENARIOS.map(item => `${item.id}\t${item.applicability}`).join('\n')}\n`)
    return
  }
  const ids = options.only ? [options.only] : GATE1_IDS
  const records = []
  const testCache = new Map()
  for (const id of ids) {
    records.push(hasScenarioTests(id)
      ? await executeScenarioTests(BASE, id, testCache)
      : initialRecord(id))
  }
  const output = options.output === undefined
    ? await mkdtemp(join(tmpdir(), 'boss-agent-gate1-evidence-'))
    : resolve(options.output)
  const summary = await writeEvidenceBundle(output, records, {
    candidate: await candidateFingerprint(BASE),
    mode: options.only ? 'single-scenario' : 'full',
    fullExecution: options.fullExecution,
    selected: options.only ?? null,
    phase1Scenarios: GATE1_PHASE1_IDS.length,
  })
  process.stdout.write(`${output}\n${JSON.stringify(summary)}\n`)
  if (!summary.gate1Passed) process.exitCode = 2
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    process.stderr.write(`${redactText(error instanceof Error ? error.stack ?? error.message : String(error))}\n`)
    process.exitCode = 1
  })
}
