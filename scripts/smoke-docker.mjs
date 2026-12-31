// Exercise an empty installation with synthetic data. Only --real-model may use test credentials.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { freePort } from './lib/gate0-web.mjs'
import { checkModel, configureModel, readTestModel } from './lib/model-smoke.mjs'

const config = process.argv.includes('--real-model') ? readTestModel() : undefined
// Keep model credentials out of child processes, including Docker and Chrome.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('BOSS_AGENT_TEST_LLM_')) delete process.env[key]
}
const cwd = fileURLToPath(new URL('../', import.meta.url))
const port = await freePort()
const project = 'boss-preview-' + randomBytes(12).toString('hex')
const env = {
  ...process.env,
  COMPOSE_PATH_SEPARATOR: ':',
  COMPOSE_FILE: 'docker-compose.yml:docker/compose.smoke.yml',
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROJECT_NAME: project,
  BOSS_AGENT_PORT: String(port),
  BOSS_AGENT_OWNER_MYSQL_ALLOWED_HOSTS: 'demo-mysql',
  BOSS_AGENT_OWNER_MYSQL_ALLOW_PRIVATE: 'off',
  BOSS_AGENT_OWNER_POSTGRES_ALLOWED_HOSTS: '',
  BOSS_AGENT_OWNER_POSTGRES_ALLOW_PRIVATE: 'off',
  BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET: '',
}
function compose(...args) {
  return execFileSync('docker', ['compose', ...args], { cwd, env, encoding: 'utf8' }).trim()
}
const origin = 'http://127.0.0.1:' + port
const password = randomBytes(24).toString('base64url')
async function login(browser, initial, rows) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    await page.goto(origin + '/login')
    const user = page.locator('[name=userId]')
    if (initial) assert.equal(await user.inputValue(), 'owner')
    else await user.fill('owner')
    await page.locator('[name=password]').fill(initial || password)
    await page.locator('#login button').click()
    if (initial) {
      await page.locator('[name=nextPassword]').fill(password)
      await page.locator('#password button').click()
    }
    await page.getByRole('region', { name: '总览', exact: true }).waitFor({ timeout: 60_000 })
    if (config) {
      if (initial) await configureModel(page, config)
      else await checkModel(page, config, rows)
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('真实模型验收失败')) throw error
    throw Error(initial ? '首次登录或改密失败。' : '重启后登录失败。')
  } finally {
    await page.close()
  }
}

function checkDemo() {
  const grants = compose('exec', '-T', 'demo-mysql', 'sh', '-c',
    'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u demo retail -N -e "SHOW GRANTS"')
  assert.match(grants, /GRANT SELECT ON .retail.\.\* TO /)
  assert.ok(grants.split('\n').every(line => /^GRANT (SELECT|USAGE) ON /.test(line)))
  const result = compose('exec', '-T', 'app', 'node', '--input-type=module', '-e', `
    import { createMysqlAdapter } from '@boss-agent/connector-mysql'
    const adapter = createMysqlAdapter({ allowedHosts: ['demo-mysql'] })
    try {
      const health = await adapter.testConnection({
        host: 'demo-mysql', database: 'retail', user: 'demo', port: 3306,
      }, 'demo-pass')
      if (health.status !== 'up') throw Error(health.reasonCode || health.reason)
      const { rows } = await adapter.executeQuery({
        statement: 'SELECT o.id, o.total_amount FROM orders o JOIN customers c ON o.customer_id = c.id WHERE c.name = ? ORDER BY o.id',
        params: ['王小明'], maxRows: 5, timeoutMs: 5000,
      }, { tenant: 'tenant-local', subject: 'owner' })
      console.log(JSON.stringify(rows.map(row => [Number(row.id), Number(row.total_amount)])))
    } finally {
      await adapter.closePool()
    }
  `)
  const rows = JSON.parse(result)
  assert.deepEqual(rows, [[101, 61.8], [102, 198]])
  return rows
}

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
try {
  execFileSync('bash', ['deploy.sh'], { cwd, env, stdio: 'inherit' })
  assert.equal(compose('exec', '-T', 'app', 'find', '/app', '-type', 'd', '-path', '*/node_modules/extract-zip'), '')
  checkDemo()
  const initial = compose('exec', '-T', 'app', 'cat', '/app/.runtime/data/initial-password.txt')
  assert.ok(initial.length >= 12)
  await login(browser, initial)
  compose('stop', 'app')
  compose('up', '-d', '--wait', '--wait-timeout', '300')
  await login(browser, undefined, checkDemo())
  for (const service of ['app', 'demo-mysql']) {
    const restarts = execFileSync('docker', ['inspect', '--format', '{{.RestartCount}}', compose('ps', '-q', service)], { encoding: 'utf8' })
    assert.equal(Number(restarts), 0, service + ' restarted unexpectedly')
  }
  console.log('Docker 验收通过，首次改密、总览、只读订单查询和重启登录均正常。')
} finally {
  await browser.close()
  // Only volumes created under this invocation's random project are disposable.
  compose('down', '--volumes', '--rmi', 'local')
}
