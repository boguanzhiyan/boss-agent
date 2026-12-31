import { describe, expect, it } from 'vitest'
import {
  PROBE_IDS, evidence, readUpstream, redactText,
  redactValue, redactedHome, sourceEvidence, summarize,
} from '../../scripts/lib/gate0-spike-lib.mjs'
import { runStaticProbes } from '../../scripts/lib/gate0-static.mjs'

const BASE = new URL('../../', import.meta.url).pathname

describe('Gate 0 evidence primitives', () => {
  it('redacts URL, cookie, bearer and JWT credentials without hiding metadata', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJnYXRlMCJ9.c2lnbmF0dXJl'
    const input = `http://127.0.0.1/?token=secret-token&x=1\ncookie: dsh-auth-abcd=secret-cookie; HttpOnly\nBearer ${jwt}`
    const output = redactText(input)
    expect(output).not.toContain('secret-token')
    expect(output).not.toContain('secret-cookie')
    expect(output).not.toContain(jwt)
    expect(output).toContain('x=1')
    const value = redactValue({ token: 'secret-token', tokenLength: 12, credentialMode: '600', nested: { authorization: `Bearer ${jwt}` } })
    expect(value).toEqual({ token: '<redacted>', tokenLength: 12, credentialMode: '600', nested: { authorization: '<redacted>' } })
  })

  it('defines every required probe and stable evidence metadata', () => {
    expect(PROBE_IDS).toHaveLength(25)
    expect(new Set(PROBE_IDS).size).toBe(25)
    for (const id of PROBE_IDS) {
      const record = evidence(id, { home: 'SpikeTempHome-test' })
      expect(record.id).toBe(id)
      expect(record.harness).toEqual({ tag: 'dsh-v0.1.7-rc.1', commit: '46a7f68' })
      expect(record.requirements.length).toBeGreaterThan(0)
      expect(record.redacted).toBe(true)
    }
    expect(redactedHome('/tmp/private-home')).toMatch(/^SpikeTempHome-[a-f0-9]{12}$/u)
    expect(redactedHome('/tmp/private-home')).not.toContain('/tmp/')
  })

  it('does not report Gate 0 complete with missing, failed or blocked records', () => {
    const complete = PROBE_IDS.map(id => evidence(id))
    expect(summarize(complete)).toMatchObject({ gate0Complete: true, status: 'observed', missing: [] })
    expect(summarize(complete.slice(1))).toMatchObject({ gate0Complete: false, status: 'blocked' })
    const failed = complete.map(record => record.id === PROBE_IDS[0] ? { ...record, status: 'failed' } : record)
    expect(summarize(failed)).toMatchObject({ gate0Complete: false, status: 'blocked' })
  })

  it('emits repo-relative source references with one-based lines', async () => {
    const [reference] = await sourceEvidence(BASE, 'apps/desktop/src/web-document.ts', [/authenticateWebHost/u])
    expect(reference.path).toBe('upstream/deepseek-harness/apps/desktop/src/web-document.ts')
    expect(reference.line).toBeGreaterThan(1)
    await expect(readUpstream(BASE, 'apps/desktop/src/web-document.ts')).resolves.toContain('WITHHELD_RESPONSE_HEADERS')
  })
})

describe('Gate 0 fixed-source probes', () => {
  it('observes all static mechanisms without modifying upstream', async () => {
    const records = await runStaticProbes(BASE)
    expect(records).toHaveLength(12)
    expect(records.map(record => record.id)).toEqual(expect.arrayContaining([
      'G0-WEB-004', 'G0-WEB-006', 'G0-SEC-001', 'G0-DESK-008',
    ]))
    expect(records.filter(record => record.status !== 'observed')).toEqual([])
  })
})
