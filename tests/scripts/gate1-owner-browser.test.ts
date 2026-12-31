import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileMasterKeyProvider, Gate1CredentialVault } from '../../scripts/lib/gate1-credential-store.mjs'
import { Gate1HarnessRuntime } from '../../scripts/lib/gate1-harness.mjs'
import { Gate1OwnerDomain } from '../../scripts/lib/gate1-owner-domain.mjs'
import { Gate1OwnerGateway } from '../../scripts/lib/gate1-owner-http.mjs'

const BASE = fileURLToPath(new URL('../../', import.meta.url))
const FIXTURES = fileURLToPath(new URL('../gate1/fixtures/', import.meta.url))

let directory: string
let vault: Gate1CredentialVault
let dataVault: Gate1CredentialVault
let domain: Gate1OwnerDomain
let runtime: Gate1HarnessRuntime
let gateway: Gate1OwnerGateway
let browser: import('playwright-core').Browser
let initialPassword: string
let sqlPath: string

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-owner-browser-'))
  sqlPath = join(directory, 'source.db')
  const source = new DatabaseSync(sqlPath)
  source.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20),(30)')
  source.close()
  const dataKeys = await FileMasterKeyProvider.create(join(directory, 'data-kms', 'master.json'))
  dataVault = Gate1CredentialVault.open(join(directory, 'data-credentials.db'), dataKeys, 'data-source')
  domain = Gate1OwnerDomain.open(join(directory, 'owner.db'), dataVault)
  initialPassword = domain.initializeOwner('tenant-browser', 'owner-browser').initialPassword
  domain.changePassword('tenant-browser', 'owner-browser', initialPassword, 'browser-owner-password')
  const harnessKeys = await FileMasterKeyProvider.create(join(directory, 'harness-kms', 'master.json'))
  vault = Gate1CredentialVault.open(join(directory, 'harness-credentials.db'), harnessKeys, 'harness-bridge')
  runtime = new Gate1HarnessRuntime(BASE, join(directory, 'SharedRuntimeHome'), vault)
  await runtime.start()
  gateway = new Gate1OwnerGateway(domain, runtime, {
    mount: '/boss-agent',
    session: { requirePublishedEmployee: true },
    ui: {
      slotHtml: await readFile(join(FIXTURES, 'owner-workflow.html'), 'utf8'),
      script: await readFile(join(FIXTURES, 'owner-workflow.js'), 'utf8'),
    },
  })
  await gateway.listen()
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await gateway?.close()
  await runtime?.stop()
  vault?.close()
  dataVault?.close()
  await rm(directory, { recursive: true, force: true })
}, 30_000)

describe('Gate 1 Owner browser business loop', () => {
  it('G1-SHARED-013 completes connection employee publishing binding and analysis in a real browser', async () => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(`${gateway.origin}/boss-agent/`, { waitUntil: 'domcontentloaded' })
    const login = await page.evaluate(async ({ origin }) => {
      const response = await fetch(`${origin}/boss-agent/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: 'tenant-browser', userId: 'owner-browser', password: 'browser-owner-password', role: 'employee' }),
      })
      return { status: response.status, body: await response.json() }
    }, { origin: gateway.origin })
    expect(login.status).toBe(200)
    expect(login.body.role).toBe('owner')
    await page.goto(`${gateway.origin}/boss-agent/`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('boss-agent-owner-workflow')
    await page.evaluate(({ csrf, dbPath, secret }) => {
      window.__gate1OwnerWorkflow = { csrf, dbPath, secret }
    }, { csrf: login.body.csrf, dbPath: sqlPath, secret: 'browser-data-source-canary' })
    await page.click('[data-action="run"]')
    await page.waitForSelector('boss-agent-owner-workflow[data-status="succeeded"]', { timeout: 60_000 })
    const result = JSON.parse(await page.locator('[data-role="result"]').textContent()!)
    expect(result).toMatchObject({ sum: 60, average: 20, employeeVersion: 2 })
    expect(result.runtimeCallId).not.toBe('forged-call')
    const html = await page.content()
    expect(html).not.toContain('browser-data-source-canary')
    expect(html).not.toContain(runtime.cookie())
    expect(html).not.toContain(new URL(runtime.running.launchUrl).searchParams.get('token')!)
    const storage = await page.evaluate(() => ({
      local: { ...localStorage },
      session: { ...sessionStorage },
      workflowInputPresent: '__gate1OwnerWorkflow' in window,
    }))
    expect(storage).toEqual({ local: {}, session: {}, workflowInputPresent: false })
    const cookies = await context.cookies()
    expect(cookies.some(cookie => cookie.name === 'boss-agent-session')).toBe(true)
    expect(cookies.some(cookie => cookie.name.startsWith('dsh-auth'))).toBe(false)
    const task = domain.storage.prepare('SELECT tenant_id,user_id,status FROM gate1_tasks WHERE task_id=?').get(result.runtimeCallId)
    expect(task).toMatchObject({ tenant_id: 'tenant-browser', user_id: 'owner-browser', status: 'succeeded' })
    await context.close()
  }, 120_000)
})
