import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { parseTestModel } from '../../scripts/lib/model-smoke.mjs'

it('loads application settings as data and respects the process environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-env-'))
  try {
    mkdirSync(join(dir, 'scripts'))
    copyFileSync(new URL('../../scripts/env-bridge.sh', import.meta.url), join(dir, 'scripts/env-bridge.sh'))
    writeFileSync(join(dir, '.env'), [
      'BOSS_AGENT_PROFILE=from-file',
      'DEEPSEEK_BASE_URL="literal $(echo expanded) # value"',
      'NODE_OPTIONS=ignored',
    ].join('\n'))
    const result = execFileSync('bash', ['--norc', '-c',
      'source ./scripts/env-bridge.sh && printf "%s\\n" "$BOSS_AGENT_PROFILE" "$BOSS_AGENT_EMBEDDING_BASE_URL" "${NODE_OPTIONS-unset}"',
    ], { cwd: dir, env: { HOME: dir, PATH: process.env.PATH, BOSS_AGENT_PROFILE: 'from-shell' }, encoding: 'utf8' })
    expect(result.trim()).toBe('from-shell\nliteral $(echo expanded) # value\nunset')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps the retail demo totals and quickstart answers consistent', () => {
  // Replay the portable tables and inserts only. MySQL handles grants in Docker.
  const seed = readFileSync(new URL('../../docker/mysql/seed.sql', import.meta.url), 'utf8')
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(seed.slice(seed.indexOf('CREATE TABLE'), seed.indexOf('REVOKE ALL')))
    expect(db.prepare(`
      SELECT o.id FROM orders o LEFT JOIN order_items i ON i.order_id = o.id
      GROUP BY o.id HAVING round(sum(i.quantity * i.unit_price), 2) IS NOT o.total_amount
    `).all()).toEqual([])
    expect(db.prepare(`
      SELECT count(*) AS orders, round(sum(total_amount), 2) AS total
      FROM orders JOIN customers ON customers.id = customer_id WHERE name = '王小明'
    `).get()).toEqual({ orders: 2, total: 259.8 })
  } finally {
    db.close()
  }
})

it('requires explicit credentials and a trusted transport for the opt-in model test', () => {
  const model = { BOSS_AGENT_TEST_LLM_MODEL: 'model', BOSS_AGENT_TEST_LLM_KEY: 'synthetic' }
  const parse = (endpoint: string) => parseTestModel({ ...model, BOSS_AGENT_TEST_LLM_BASE_URL: endpoint })
  expect(() => parseTestModel({})).toThrow()
  for (const endpoint of ['http://example.org', 'https://user:secret@example.org', 'https://example.org/?token=a']) {
    expect(() => parse(endpoint)).toThrow()
  }
  expect(parse('https://example.org/v1')).toMatchObject({ discover: false, onboarding: false })
  expect(parse('http://host.docker.internal:18555/v1').model).toBe('model')
})

it('preserves the model catalog and other user settings on a second start', () => {
  const home = mkdtempSync(join(tmpdir(), 'boss-profile-'))
  const patch = join(home, 'profiles/web/cordis.patch.yml')
  const initialize = () => execFileSync('bash', ['scripts/initialize-owner-profile.sh', home])
  try {
    initialize()
    const installed = readFileSync(patch, 'utf8')
    expect(installed).toContain(join(process.cwd(), 'plugins/boss-agent-web-ui/lib/index.js'))
    const edited = installed + '\n- id: llm-pi-ai\n  config:\n    providers:\n      smoke-provider: {}\n'
    writeFileSync(patch, edited)
    initialize()
    expect(readFileSync(patch, 'utf8')).toBe(edited)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
