#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { OwnerService } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { freePort, startWeb, stopWeb } from './lib/gate0-web.mjs'
import {
  assertNoSecretInV3,
  readRealLlmApproval,
  redactV3Text,
  v3CommandRecord,
  v3Index,
  v3SourceHashes,
} from './lib/owner-web-v3-evidence.mjs'

const BASE = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const readOption = name => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}
const outputValue = readOption('--output')
const output = outputValue ? resolve(outputValue) : ''
const realLlmRequested = args.includes('--real-llm')
let realLlmApproval
if (realLlmRequested) {
  realLlmApproval = readRealLlmApproval(process.env)
  if (process.env.BOSS_AGENT_REAL_LLM_SEPARATE_CONFIRMATION !== 'approved') {
    throw new Error('owner-real-llm-separate-confirmation-required')
  }
}
if (!output) throw new Error('Usage: node scripts/owner-web-production-smoke.mjs --output <new-directory> [--real-llm]')
if (args.some((value, index) => value.startsWith('--') && !['--output', '--real-llm'].includes(value)
  || (value === '--output' && index === args.indexOf('--output') && args[index + 1] === undefined))) {
  throw new Error('owner-smoke-argument-invalid')
}
if (realLlmRequested && !realLlmApproval) throw new Error('owner-real-llm-approval-required')
await mkdir(output, { recursive: false })
const directory = await mkdtemp(join(tmpdir(), 'boss-agent-owner-production-smoke-'))
const home = join(directory, 'SharedRuntimeHome')
const profileDir = join(home, 'profiles', 'web')
await mkdir(profileDir, { recursive: true })
const profileSource = join(BASE, 'profiles/owner-web/profiles/web')
await writeFile(join(profileDir, 'package.json'), await readFile(join(profileSource, 'package.json')))
await writeFile(join(profileDir, 'cordis.yml'), '[]\n')
await writeFile(join(profileDir, 'cordis.patch.yml'), [
  '- insert:',
  '    - id: boss-agent-owner-ui',
  `      name: ${JSON.stringify(join(BASE, 'plugins/boss-agent-web-ui/lib/index.js'))}`,
  '    - id: ui-settings-models',
  "      name: '@deepseek-ai/dsh-client-ui-settings-models'",
  '      config:',
  '        credentialOnboarding: false',
  '    - id: ui-settings-general',
  "      name: '@deepseek-ai/dsh-client-ui-settings-general'",
  '      config:',
  "        welcomeNoticeVersion: '2026-08-13.1'",
  '',
].join('\n'))
const sourcePath = join(directory, 'metrics.db')
const source = new DatabaseSync(sourcePath)
source.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20),(30)')
source.close()
const ownerPort = await freePort()
const env = {
  BOSS_AGENT_OPERATION_MODE: 'development',
  BOSS_AGENT_OWNER_HOST: '127.0.0.1',
  BOSS_AGENT_OWNER_PORT: String(ownerPort),
  BOSS_AGENT_OWNER_BUSINESS_DB: join(directory, 'owner.db'),
  BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB: join(directory, 'data-credentials.db'),
  BOSS_AGENT_OWNER_HARNESS_CREDENTIAL_DB: join(directory, 'harness-credentials.db'),
  BOSS_AGENT_OWNER_KMS_MODULE: join(BASE, 'tools/owner-development-kms/lib/index.js'),
  BOSS_AGENT_OWNER_RUNTIME_FILE: join(directory, 'runtime.json'),
  BOSS_AGENT_OWNER_HARNESS_HOME: home,
  BOSS_AGENT_OWNER_SQLITE_ROOTS: JSON.stringify([directory]),
  BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH: join(directory, 'development-kms.json'),
  BOSS_AGENT_OWNER_TOOL_BRIDGE_URL: `http://127.0.0.1:${ownerPort}`,
  BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN: randomBytes(32).toString('base64url'),
}
process.env.BOSS_AGENT_OPERATION_MODE = 'development'
process.env.BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH = env.BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH
const {
  loadOwnerWebConfig,
} = await import('@boss-agent/capability-api/lib/owner-config.js')
const { bootstrapHarnessRuntime, initializeOwner } = await import('@boss-agent/capability-api/lib/owner-bootstrap.js')
const { createMasterKeyProvider } = await import('@boss-agent/owner-development-kms')
const config = loadOwnerWebConfig(env, { defaultMigrationsDir: join(BASE, 'storage/migrations') })
const keys = await createMasterKeyProvider()
const initialPassword = initializeOwner(config, 'tenant-smoke', 'owner-smoke')
const storage = BossAgentStorage.open(config.businessDbPath)
const bootstrapOwners = new OwnerService(storage)
bootstrapOwners.changePassword('tenant-smoke', 'owner-smoke', initialPassword, 'synthetic-owner-password')
// TASK-OMU-12 双 Principal 引导（服务层直接落库，避免在 smoke 里驱动改密 UI）：
// 同租户 member-smoke（member）+ 第二租户 tenant-smoke-2 的 admin。临时密码立即改密，
// 清掉 must_change；明文密码只进 secrets 清单参与泄漏扫描，不进记录/截图/日志。
const smokeAdmin = { tenantId: 'tenant-smoke', userId: 'owner-smoke', role: 'admin' }
const memberInitial = bootstrapOwners.createPrincipal(smokeAdmin, {
  userId: 'member-smoke', role: 'member', displayName: 'Smoke Member',
}).initialPassword
bootstrapOwners.changePassword('tenant-smoke', 'member-smoke', memberInitial, 'synthetic-member-password')
const tenant2Initial = initializeOwner(config, 'tenant-smoke-2', 'owner-smoke-2')
bootstrapOwners.changePassword('tenant-smoke-2', 'owner-smoke-2', tenant2Initial, 'synthetic-owner2-password')
storage.close()
const records = []
const negativeCases = []
const pageErrors = []
const consoleErrors = []
// TASK-OMU-12：重启窗口的 URL 级诊断。Chrome 对 XHR/EventSource 的 503 与流截断
// 只给通用文案（不带 URL），控制台文本无法单独定性；这里保留响应/请求失败事件的
// URL、时间戳与窗口标志，门禁按场景打点窗口对账，不靠文案猜测。
const restartHttpDiagnostics = []
const requestFailedDiagnostics = []
let restartDisconnectExpected = false
const nativeHttpDiagnostics = []
const nativeHttpDiagnosticReads = []
const secrets = [
  initialPassword, 'synthetic-owner-password',
  memberInitial, 'synthetic-member-password',
  tenant2Initial, 'synthetic-owner2-password',
]
secrets.push(env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN)

/**
 * TASK-OMU-12：重启重连风暴打到 /api/remote.mux 的 fail-closed 403 语义码白名单。
 * 仅 handoff 生命周期（一次性 nonce 的 required/binding/replay/expired）与代次围栏
 * 属于重启窗口的预期拒绝；任何其他拒绝码（登录失效、Origin/CSRF、属主等）都是
 * 真实安全信号，不得借重启名义归类，控制台门禁保持失败。
 * 声明须位于主流程调用点之前（ESM const 存在 TDZ，函数声明提升不覆盖 const 依赖）。
 */
const RESTART_UPGRADE_DENY_CODES = new Set([
  'owner-client-handoff-required',
  'owner-client-handoff-binding-denied',
  'owner-client-handoff-replayed',
  'owner-client-handoff-expired',
  'runtime-generation-fenced',
])

/**
 * 场景时间线打点：与审计行 `at`（ISO 字符串）同一时钟，用于把每条升级拒绝
 * 归因到具体场景（member 禁用撤权窗口 / 网关重启窗口），不靠猜测定性。
 */
const timelineMarkers = []
function markTimeline(label) {
  timelineMarkers.push({ label, at: new Date().toISOString() })
}
function markerAt(label) {
  return timelineMarkers.find(marker => marker.label === label)?.at
}

/** 时间点是否落在任一重启打点窗口（网关单重启 / Harness+网关双重启）内。 */
function withinAnyRestartWindow(at) {
  return [
    ['gateway-restart-start', 'gateway-restart-done'],
    ['double-restart-start', 'double-restart-done'],
  ].some(([startLabel, endLabel]) => {
    const start = markerAt(startLabel)
    const end = markerAt(endLabel)
    return Boolean(start && end && at >= start && at <= end)
  })
}

/** 只读对账：boss_agent_audit_events 中 native.stream.upgrade 的 AUTH_DENIED 按 deny_code 聚合，
 *  并保留逐行 seq/at/denyCode 明细，供场景窗口归因与 index.json 独立复核。 */
function countRestartUpgradeDenials(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare(
      `SELECT deny_code AS denyCode, COUNT(*) AS n
       FROM boss_agent_audit_events
       WHERE kind='AUTH_DENIED' AND tool_name='boss_agent_owner_native.stream.upgrade'
       GROUP BY deny_code`,
    ).all()
    const detail = db.prepare(
      `SELECT seq, at, deny_code AS denyCode
       FROM boss_agent_audit_events
       WHERE kind='AUTH_DENIED' AND tool_name='boss_agent_owner_native.stream.upgrade'
       ORDER BY seq`,
    ).all()
    const byCode = Object.fromEntries(rows.map(row => [row.denyCode, row.n]))
    const totalAllowed = rows
      .filter(row => RESTART_UPGRADE_DENY_CODES.has(row.denyCode))
      .reduce((sum, row) => sum + row.n, 0)
    return { byCode, totalAllowed, detail }
  } finally {
    db.close()
  }
}

/**
 * boss-agent-login-required 仅在 principal/disable 撤权窗口（禁用 RPC 发出 → member/tenant2
 * 浏览器上下文全部关闭）内可归类为预期 fail-closed：被禁用 principal 的会话行已随
 * 禁用事务删除，其页面内 WS 自动重连携带旧 cookie 打升级口，authenticate() 解析不到
 * 会话行即拒，与 smoke 显式断言的 stale cookie HTTP 401 同构。窗口外出现该码仍是
 * 真实认证异常，门禁判失败。
 */
function classifyUpgradeDenial(row) {
  if (RESTART_UPGRADE_DENY_CODES.has(row.denyCode)) return 'restart-handoff-fail-closed'
  if (row.denyCode === 'boss-agent-login-required') {
    const windowStart = markerAt('member-disable-start')
    const windowEnd = markerAt('dual-contexts-closed')
    if (windowStart && windowEnd && row.at >= windowStart && row.at <= windowEnd) {
      return 'revocation-stale-cookie-fail-closed'
    }
  }
  return 'unexplained'
}

/** Chrome 对 WS 升级被 403 拒绝的控制台文案形态（Node 测试侧为 unexpected-response 事件）。 */
function isRestartUpgrade403(message) {
  return message.includes('/api/remote.mux')
    && /Unexpected response code: 403/u.test(message)
}
let harness
let owner
let browser
let launchUrl = ''
let harnessGenerationBeforeGatewayRestart = ''
let harnessPidBeforeGatewayRestart = 0
let gatewayRestartRecord = null

async function startOwner() {
  const child = spawn(process.execPath, [join(BASE, 'apps/capability-api/lib/owner-main.js')], {
    cwd: BASE,
    env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Owner startup timeout: ${output}`)), 30_000)
    const append = chunk => {
      output += String(chunk)
      const match = /Owner Web \(development\) listening on (http:\/\/[^\s;]+)/u.exec(output)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`Owner exited before readiness (${code}): ${output}`))
    })
  })
  return {
    child,
    origin,
    // TASK-OMU-12：有界停止。SIGTERM 走应用层优雅关停（网关双闸门有界回收）；
    // 10s 宽限耗尽仍未退出则 SIGKILL 兜底，复刻 scripts/lib/gate0-web.mjs stopWeb，
    // 防止关停路径回归成无限等待时整个 smoke 挂死。forced.unref 不阻止进程退出。
    stop: async () => {
      if (child.exitCode !== null) return
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGTERM')
      const forced = setTimeout(() => child.kill('SIGKILL'), 10_000)
      forced.unref()
      await exited
      clearTimeout(forced)
    },
  }
}

async function ownerRpc(page, method, args) {
  return page.evaluate(async ({ method, args }) => {
    const csrf = document.cookie.split(';').map(value => value.trim())
      .find(value => value.startsWith('boss-agent-csrf='))?.slice('boss-agent-csrf='.length) ?? ''
    const response = await fetch(`/api/boss-agent/owner/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': csrf },
      body: JSON.stringify({ payload: { args } }),
    })
    return { status: response.status, body: await response.json() }
  }, { method, args })
}

async function nativeRpc(page, method, args = {}) {
  return page.evaluate(async ({ method, args }) => {
    const csrf = document.cookie.split(';').map(value => value.trim())
      .find(value => value.startsWith('boss-agent-csrf='))?.slice('boss-agent-csrf='.length) ?? ''
    const response = await fetch(`/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': csrf },
      body: JSON.stringify({
        type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args },
      }),
    })
    return { status: response.status, body: await response.json() }
  }, { method, args })
}

/**
 * 网关 owner RPC 成功解包：信封为 { result: { ok, value } }，失败抛错并带上完整响应，
 * 便于 smoke 日志定位。所有调用仍在已认证 Chrome 标签页内发出（真实 cookie jar + boss-agent-csrf）。
 */
async function ownerValue(page, method, args) {
  const result = await ownerRpc(page, method, args)
  if (result.status !== 200 || result.body.result?.ok !== true) {
    throw new Error(`owner RPC ${method} failed: ${JSON.stringify(result)}`)
  }
  return result.body.result.value
}

/**
 * 高风险写操作确认链，序列与 OwnerSection.confirm 完全一致：
 * confirmation/request → confirmation/approve，动作常量与
 * plugins/boss-agent-web-ui/src/client/contract.ts 的 OWNER_CONFIRMATION_ACTION 同源（手工对齐）。
 */
async function ownerConfirm(page, action, resourceId, resourceVersion, params) {
  const challenge = await ownerValue(page, 'confirmation/request', {
    action, resourceId, resourceVersion, params,
  })
  await ownerValue(page, 'confirmation/approve', {
    confirmationId: challenge.confirmation.confirmationId,
    nonce: challenge.nonce,
  })
  return challenge
}

/**
 * TASK-OMU-08 起 WS 升级必须携带一次性 handoff nonce（浏览器无法设头，走 query）。
 * 优先用调用方传入的 nonce；否则在当前标签页内调 butler/session 现场轮换一个，
 * 并忽略服务端升级后下发的首帧 boss-agent-handoff 轮换项（无对应业务 stream）。
 */
async function fetchHandoffNonce(page) {
  return page.evaluate(async () => {
    const csrf = document.cookie.split(';').map(value => value.trim())
      .find(value => value.startsWith('boss-agent-csrf='))?.slice('boss-agent-csrf='.length) ?? ''
    const response = await fetch('/api/boss-agent/owner/butler/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': csrf },
      body: JSON.stringify({ payload: { args: {} } }),
    })
    const body = await response.json().catch(() => ({}))
    return {
      status: response.status,
      nonce: typeof body?.handoff?.nonce === 'string' ? body.handoff.nonce : null,
      sessionId: body?.result?.value?.sessionId ?? null,
    }
  })
}

async function nativeWebSocketProbe(page, sessionId, options = {}) {
  const providedNonce = options.handoffNonce ?? null
  return page.evaluate(async ({ sessionId, providedNonce }) => {
    let nonce = providedNonce
    if (!nonce) {
      const csrf = document.cookie.split(';').map(value => value.trim())
        .find(value => value.startsWith('boss-agent-csrf='))?.slice('boss-agent-csrf='.length) ?? ''
      const rotated = await fetch('/api/boss-agent/owner/butler/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': csrf },
        body: JSON.stringify({ payload: { args: {} } }),
      })
      const rotatedBody = await rotated.json().catch(() => ({}))
      nonce = typeof rotatedBody?.handoff?.nonce === 'string' ? rotatedBody.handoff.nonce : null
    }
    if (!nonce) return { open: false, reason: 'handoff-nonce-unavailable' }
    const socket = new WebSocket(
      `ws://${location.host}/api/remote.mux?bossAgentHandoff=${encodeURIComponent(nonce)}`,
    )
    const result = await new Promise((resolve) => {
      let settled = false
      const finish = value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => finish({ open: false, reason: 'timeout' }), 5000)
      socket.onopen = () => socket.send(JSON.stringify({
        type: 'open', streamId: 'v3-owned-follow', endpoint: 'session/follow',
        payload: { args: { request: {
          address: { kind: 'session', sessionId }, assistantStream: true,
        } } },
      }))
      socket.onmessage = (event) => {
        const frame = JSON.parse(event.data)
        // 升级后首帧是 handoff 轮换项，与业务会话无关，显式忽略。
        if (frame.type === 'item' && frame.streamId === 'boss-agent-handoff') return
        if (frame.type === 'item' && frame.value?.type === 'snapshot') {
          finish({ open: true, frameType: frame.type, sessionScoped: true })
        } else if (frame.type === 'error' || frame.type === 'end') {
          finish({ open: false, reason: frame.error?.message ?? 'history-ended-before-snapshot' })
        }
      }
      socket.onerror = () => finish({ open: false, reason: 'socket-error' })
      socket.onclose = event => finish({
        open: false, reason: 'socket-closed', code: event.code, closeReason: event.reason,
      })
    })
    socket.close()
    return result
  }, { sessionId, providedNonce })
}

/**
 * 撤流观察用：打开一条长期持有的 member WS，直到被服务端 1008 关闭。
 * 返回 { ready, closed }，两者都是 Node 侧真实 Promise：ready 在 onopen 后 resolve，
 * closed 在 onclose resolve 关闭码/原因。注意不能从 page.evaluate 返回内嵌 Promise
 * 的对象——CDP 序列化会把 Promise 变成 {}，调用方将永远等不到真实关闭事件。
 * 关闭承诺挂在页面 window 上，由第二次 evaluate 承接。
 */
async function openRevocableSocket(page, sessionId) {
  const nonceResult = await fetchHandoffNonce(page)
  if (!nonceResult.nonce) throw new Error('member handoff nonce unavailable for revocable socket')
  const ready = page.evaluate(({ sessionId, nonce }) => new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `ws://${location.host}/api/remote.mux?bossAgentHandoff=${encodeURIComponent(nonce)}`,
    )
    window.__bossAgentRevocableSocketV3 = socket
    window.__bossAgentRevocableClosedV3 = new Promise(resolveClose => {
      socket.onclose = event => resolveClose({ code: event.code, reason: event.reason })
      socket.onerror = () => resolveClose({ code: -1, reason: 'socket-error' })
    })
    socket.onopen = () => {
      socket.send(JSON.stringify({
        type: 'open', streamId: 'v3-member-follow', endpoint: 'session/follow',
        payload: { args: { request: {
          address: { kind: 'session', sessionId }, assistantStream: true,
        } } },
      }))
      resolve(true)
    }
    socket.onerror = () => reject(new Error('revocable socket failed to open'))
  }), { sessionId, nonce: nonceResult.nonce })
  const closed = page.evaluate(() => window.__bossAgentRevocableClosedV3)
  return { ready, closed }
}

// The UI uses the deployment default. These fixtures exercise two explicit API tenants.
async function selectSmokeTenant(page, origin, tenantId) {
  await page.route(origin + '/login', route => {
    const request = route.request()
    if (request.method() !== 'POST') return route.continue()
    return route.continue({ postData: JSON.stringify({ ...request.postDataJSON(), tenantId }) })
  })
}

/** 在独立浏览器上下文（独立 cookie jar）完成 UI 登录，返回该上下文与页面。 */
async function loginContext(browser, origin, tenantId, userId, password) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } })
  const page = await context.newPage()
  const contextErrors = []
  page.on('pageerror', error => contextErrors.push(error.message))
  await page.goto(`${origin}/login`, { waitUntil: 'domcontentloaded' })
  await selectSmokeTenant(page, origin, tenantId)
  await page.locator('input[name="userId"]').fill(userId)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForURL(origin + '/')
  return { context, page, contextErrors }
}

async function waitForTasks(page, employeeSessionId, count) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const recovered = await ownerRpc(page, 'business/recovery', { employeeSessionId })
    if (recovered.status === 200 && recovered.body.result.value.length === count) return recovered.body.result.value
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${count} business tasks`)
}

try {
  const harnessPort = await freePort()
  harness = await startWeb(BASE, home, harnessPort, {
    BOSS_AGENT_OWNER_TOOL_BRIDGE_URL: env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL,
    BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN: env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN,
  })
  launchUrl = harness.launchUrl
  secrets.push(launchUrl)
  await bootstrapHarnessRuntime(config, keys, launchUrl)
  owner = await startOwner()
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } })
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') {
      consoleErrors.push(`${restartDisconnectExpected ? 'restart-window: ' : ''}${message.text()}`)
    }
  })
  page.on('response', response => {
    if (response.url().includes('/api/dynamicCordisRunner/')) {
      nativeHttpDiagnosticReads.push(response.text().then(body => {
        if (response.status() >= 400) nativeHttpDiagnostics.push({ status: response.status(), body })
      }).catch(() => {}))
    }
    // 关停准入冻结（owner-gateway-closing）在重启窗口对新请求回 503，记录 URL 供对账。
    if (response.status() === 503) {
      restartHttpDiagnostics.push({
        url: response.url(),
        status: 503,
        at: new Date().toISOString(),
        restartWindow: restartDisconnectExpected,
      })
    }
  })
  page.on('requestfailed', request => {
    requestFailedDiagnostics.push({
      url: request.url(),
      errorText: request.failure()?.errorText ?? 'unknown',
      resourceType: request.resourceType(),
      frameUrl: request.frame()?.url() ?? '',
      at: new Date().toISOString(),
      restartWindow: restartDisconnectExpected,
    })
  })
  page.on('dialog', dialog => { void dialog.accept() })
  await page.goto(`${owner.origin}/login`, { waitUntil: 'domcontentloaded' })
  await selectSmokeTenant(page, owner.origin, 'tenant-smoke')
  await page.locator('input[name="userId"]').fill('owner-smoke')
  await page.locator('input[name="password"]').fill('synthetic-owner-password')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForURL(owner.origin + '/')
  // 登录后进入总览，手动切到 Boss Agent 才显示对话输入框。
  const overview = page.getByRole('region', { name: '总览', exact: true })
  await overview.waitFor({ timeout: 60_000 })
  await page.locator('[data-nav-key="owner-overview"][aria-current="page"]').waitFor()
  await page.locator('[data-nav-key="conversation"]').click()
  await overview.waitFor({ state: 'hidden' })
  const bootWorkspaceChip = page.locator('[aria-haspopup="menu"][aria-label="选择工作区"]').first()
  await bootWorkspaceChip.waitFor()
  const bootWorkspaceText = (await bootWorkspaceChip.textContent()) ?? ''
  // 期望串以生产事实源为准：session-adapter.ts 的默认工作区标题守卫与 rename
  // 请求均为「Boss Agent 默认工作区」（旧名「AI 贴身智能助手默认工作区」已随产品改名
  // 退役，见 owner-service.ts:400 称谓说明）。断言意图不变：chip 必须解析到具体
  // 默认工作区，停留在「选择工作区」选择器占位即失败。
  if (!bootWorkspaceText.includes('Boss Agent 默认工作区') || bootWorkspaceText.includes('选择工作区')) {
    throw new Error(`Auto butler workspace chip did not resolve: ${bootWorkspaceText}`)
  }
  if (await page.locator('[data-composer-input]').first().isEditable() === false) {
    throw new Error('Auto butler composer remained inert')
  }
  await page.getByRole('button', { name: '账户设置', exact: true }).click()
  const accountMenu = page.getByRole('region', { name: '设置', exact: true })
  await accountMenu.getByRole('button', { name: '用户管理', exact: true }).waitFor()
  await accountMenu.getByRole('button', { name: '登出', exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await accountMenu.waitFor({ state: 'hidden' })
  const butlerSessions = await ownerRpc(page, 'session/list', {})
  const butlerSession = butlerSessions.body.result.value.find(item => item.employeeDefinitionId === 'ai-butler'
    && typeof item.workspaceId === 'string')
  if (!butlerSession?.sessionId) throw new Error('Workspace-bound AI butler session was not created')
  const nativeSessionId = butlerSession.sessionId
  const nativeRealtime = await nativeWebSocketProbe(page, butlerSession.sessionId)
  if (!nativeRealtime.open) throw new Error(`Native realtime stream unavailable: ${nativeRealtime.reason}`)
  // 原生 API 经网关真实可用：fetch 全部在已认证 Chrome 标签页内发出，携带真实 cookie jar 与 boss-agent-csrf。
  // F3 根禁闭正路径（TEST-OMU-082）：外部 workspace/create 的 path 必须落在本 Principal 托管根内。
  const managedWorkspacePath = join(
    directory, 'Boss Agent-租户工作区', 'tenant-smoke', 'owner-smoke', 'native-workspace-check',
  )
  // harness workspace/create 的契约是「收养已存在目录」（realpath+stat，不存在即拒绝，
  // 见 upstream workspace 包 create()）；适配器内部路径同样先 ensureWorkspaceDirectory 再 RPC。
  // OMU 改造把正路径迁入托管根时漏了预建目录，本 mkdir 是补齐前置条件，断言强度不变。
  await mkdir(managedWorkspacePath, { recursive: true })
  const nativeWorkspace = await nativeRpc(page, 'workspace/create', { request: { path: managedWorkspacePath } })
  const nativeMode = await nativeRpc(page, 'agentPresets/select', {
    agentId: nativeSessionId, agentPreset: butlerSession.presetId,
  })
  const nativeModels = await nativeRpc(page, 'llm/listProviders')
  const nativePlugins = await nativeRpc(page, 'pluginInventory/list')
  for (const [name, result] of Object.entries({
    workspace: nativeWorkspace, mode: nativeMode, models: nativeModels, plugins: nativePlugins,
  })) {
    if (result.status !== 200 || result.body.result?.ok !== true) {
      throw new Error(`Native ${name} API failed: ${JSON.stringify(result)}`)
    }
  }
  if (!nativeWorkspace.body.result.value.workspace?.title) throw new Error('Workspace title was not preserved')
  // F3 根禁闭负路径：托管根外目录一律 403 native-workspace-path-denied，请求不到达 harness。
  const escapedWorkspace = await nativeRpc(page, 'workspace/create', {
    request: { path: join(directory, 'native-workspace-escape') },
  })
  if (escapedWorkspace.status !== 403
    || escapedWorkspace.body.error?.code !== 'native-workspace-path-denied') {
    throw new Error(`Managed-root escape was not denied: ${JSON.stringify(escapedWorkspace)}`)
  }
  negativeCases.push('PR-R1-NATIVE-002: external workspace/create outside managed roots is denied with native-workspace-path-denied')
  records.push({ id: 'PR-R1-NATIVE-001', status: 'passed', conclusion: '工作区、模式、模型和插件原生 API 经网关真实可用（标签页同源 fetch + 真实 cookie/CSRF）；workspace/create 正路径落在 F3 托管根内，托管根外路径被 403 拒绝。' })
  records.push({ id: 'PR-R1-BUTLER-001', status: 'passed', conclusion: '默认智能助手创建真实 EmployeeSession，原生聊天 stream 归属校验通过。' })
  records.push({ id: 'PROD-CHROME-001', status: 'passed', conclusion: '登录后默认显示总览，切换至 Boss Agent 后可使用对话输入框、查看工作区和打开账户设置。' })
  // ===== 管理链路经网关 owner RPC 驱动 =====
  // 调用序列与 plugins/boss-agent-web-ui/src/client/OwnerSection.tsx 完全一致；该 section 在 Owner
  // 皮肤下不可达（sidebar shadow 后 settings.section 不挂载），DOM 驱动改为标签页内同源 fetch，
  // 仍是真实浏览器、真实登录态证据。第 1 步：创建 sqlite 只读连接 → 确认启用 → 测试连接。
  await ownerValue(page, 'connection/create', {
    connectionId: 'metrics',
    type: 'sqlite',
    config: { dbPath: sourcePath, sql: 'SELECT amount FROM metrics ORDER BY amount' },
    idempotencyKey: randomUUID(),
  })
  let connections = await ownerValue(page, 'connection/list', {})
  let metrics = connections.find(item => item.connectionId === 'metrics')
  if (!metrics || metrics.status !== 'draft' || metrics.version !== 1) {
    throw new Error(`Connection draft v1 not found: ${JSON.stringify(metrics)}`)
  }
  const enableChallenge = await ownerConfirm(page, 'connection.enable', 'metrics', 1, {
    connectionId: 'metrics', version: 1, enabled: true,
  })
  await ownerValue(page, 'connection/enable', {
    connectionId: 'metrics',
    resourceVersion: 1,
    confirmationId: enableChallenge.confirmation.confirmationId,
    nonce: enableChallenge.nonce,
    idempotencyKey: randomUUID(),
  })
  connections = await ownerValue(page, 'connection/list', {})
  metrics = connections.find(item => item.connectionId === 'metrics')
  if (!metrics || metrics.status !== 'enabled' || metrics.version !== 1) {
    throw new Error(`Connection enabled v1 not found: ${JSON.stringify(metrics)}`)
  }
  const connectionTest = await ownerValue(page, 'connection/test', {
    connectionId: 'metrics', idempotencyKey: randomUUID(),
  })
  if (connectionTest.status !== 'succeeded'
    || connectionTest.response?.status !== 'ok'
    || connectionTest.response.rowCount !== 3) {
    throw new Error(`Connection test failed: ${JSON.stringify(connectionTest)}`)
  }
  // 第 2 步：创建员工（analysis 技能 + 两个只读工具 + metrics:read 范围）→ 发布 → 绑定连接（bind 产生 v2）。
  await ownerValue(page, 'employee/create', {
    employeeId: 'analyst',
    name: 'Analyst',
    persona: 'Synthetic read-only analyst',
    skills: ['analysis'],
    tools: ['connection.query', 'data.analyze'],
    scopes: ['metrics:read'],
    idempotencyKey: randomUUID(),
  })
  let employees = await ownerValue(page, 'employee/list', {})
  let analyst = employees.find(item => item.employeeId === 'analyst' && item.version === 1)
  if (!analyst || analyst.status !== 'draft') {
    throw new Error(`Employee draft v1 not found: ${JSON.stringify(analyst)}`)
  }
  const publishChallenge = await ownerConfirm(page, 'employee.publish', 'analyst', 1, {
    employeeId: 'analyst', version: 1, publish: true,
  })
  await ownerValue(page, 'employee/publish', {
    employeeId: 'analyst',
    resourceVersion: 1,
    confirmationId: publishChallenge.confirmation.confirmationId,
    nonce: publishChallenge.nonce,
    idempotencyKey: randomUUID(),
  })
  employees = await ownerValue(page, 'employee/list', {})
  analyst = employees.find(item => item.employeeId === 'analyst' && item.version === 1)
  if (!analyst || analyst.status !== 'published') {
    throw new Error(`Employee published v1 not found: ${JSON.stringify(analyst)}`)
  }
  const bindParams = {
    employeeId: 'analyst', fromVersion: 1, connectionId: 'metrics', connectionVersion: 1,
  }
  const bindChallenge = await ownerConfirm(page, 'employee.connection.bind', 'analyst', 1, bindParams)
  await ownerValue(page, 'employee/bind', {
    ...bindParams,
    resourceVersion: 1,
    confirmationId: bindChallenge.confirmation.confirmationId,
    nonce: bindChallenge.nonce,
    idempotencyKey: randomUUID(),
  })
  employees = await ownerValue(page, 'employee/list', {})
  analyst = employees.find(item => item.employeeId === 'analyst' && item.version === 2)
  if (!analyst || analyst.status !== 'published' || !analyst.connectionIds.includes('metrics')) {
    throw new Error(`Bound employee v2 not found: ${JSON.stringify(analyst)}`)
  }
  // 第 3 步：投影员工会话（employee/project → session/create），拿 EmployeeSession 与原生会话映射。
  await ownerValue(page, 'employee/project', {
    employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
  })
  const employeeSession = await ownerValue(page, 'session/create', {
    employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
  })
  const employeeSessionId = employeeSession.employeeSessionId
  if (!employeeSessionId || !employeeSession.sessionId) {
    throw new Error(`EmployeeSession was not created: ${JSON.stringify(employeeSession)}`)
  }
  const mappings = await ownerValue(page, 'session/list', {})
  const nativeMapping = mappings.find(item => item.employeeSessionId === employeeSessionId && item.sessionId)
  if (!nativeMapping) {
    throw new Error('Native Session mapping was not persisted')
  }
  const projectionResponse = await fetch(`${env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL}/internal/boss-agent/runtime/projection`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sessionId: nativeMapping.sessionId }),
  })
  const projectionBody = await projectionResponse.json()
  if (projectionResponse.status !== 200
    || projectionBody.result?.value?.snapshot?.persona !== 'Synthetic read-only analyst') {
    throw new Error(`Native runtime projection failed: ${projectionResponse.status}`)
  }
  const nativeSkills = await nativeRpc(page, 'skills/list', {
    request: { sessionId: nativeMapping.sessionId },
  })
  if (nativeSkills.status !== 200
    || !nativeSkills.body.result?.value?.skills?.some(skill => skill.name === 'analysis')) {
    const names = nativeSkills.body.result?.value?.skills?.map(skill => skill.name) ?? []
    throw new Error(`Native Skill projection failed: ${nativeSkills.status}; names=${JSON.stringify(names)}\n${harness.diagnostics()}`)
  }
  records.push({
    id: 'PR-R1-RUNTIME-PROJECTION-001',
    status: 'passed',
    conclusion: '真实固定 Harness 按 EmployeeSession 读取版本化 persona，并在原生 skills/list 中返回 Boss Agent analysis Skill。',
  })
  // 第 4 步：未授权先 fail-closed（技能开关未写入，首个拒绝码 capability-skill-denied）；
  // grant 事务一次写入技能开关 + 能力策略 + 查询审批，之后分析成功且统计值精确。
  const analysisInput = idempotencyKey => ({
    employeeSessionId, connectionId: 'metrics', scope: 'metrics:read', field: 'amount', idempotencyKey,
  })
  const expectAnalysis60 = (operation, label) => {
    const stats = operation?.response?.analysis
    const provenance = operation?.response?.provenance
    if (operation?.status !== 'succeeded' || !stats
      || stats.sum !== 60 || stats.count !== 3 || stats.average !== 20
      || stats.min !== 10 || stats.max !== 30) {
      throw new Error(`Analysis ${label} stats mismatch: ${JSON.stringify(operation)}`)
    }
    if (provenance.connectionId !== 'metrics' || provenance.connectionVersion !== 1
      || provenance.employeeDefinitionVersion !== 2) {
      throw new Error(`Analysis ${label} provenance mismatch: ${JSON.stringify(operation)}`)
    }
  }
  const deniedSkill = await ownerRpc(page, 'analysis/execute', analysisInput(randomUUID()))
  if (deniedSkill.status !== 403 || deniedSkill.body.error?.code !== 'capability-skill-denied') {
    throw new Error(`Expected capability-skill-denied before grant: ${JSON.stringify(deniedSkill)}`)
  }
  negativeCases.push('PR-R1-AUTHZ-002: analysis/execute before grant is denied with capability-skill-denied')
  const grantResult = await ownerValue(page, 'authorization/grant', {
    employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read',
  })
  if (grantResult.status !== 'approved' || !grantResult.skills.includes('analysis')) {
    throw new Error(`Grant did not activate the analysis skill: ${JSON.stringify(grantResult)}`)
  }
  const firstAnalysis = await ownerValue(page, 'analysis/execute', analysisInput(randomUUID()))
  expectAnalysis60(firstAnalysis, 'first')
  const secondAnalysis = await ownerValue(page, 'analysis/execute', analysisInput(randomUUID()))
  expectAnalysis60(secondAnalysis, 'second')
  await waitForTasks(page, employeeSessionId, 2)
  const concurrentInput = {
    employeeSessionId, connectionId: 'metrics', scope: 'metrics:read', field: 'amount',
    idempotencyKey: 'browser-concurrent-analysis',
  }
  const concurrent = await Promise.all([
    ownerRpc(page, 'analysis/execute', concurrentInput),
    ownerRpc(page, 'analysis/execute', concurrentInput),
  ])
  if (concurrent.some(result => result.status !== 200 || result.body.result.value.status !== 'succeeded')) {
    throw new Error(`Concurrent analysis failed: ${JSON.stringify(concurrent)}`)
  }
  await waitForTasks(page, employeeSessionId, 3)
  const deniedForgedIdentity = await page.evaluate(async ({ sessionId }) => {
    const csrf = document.cookie.split(';').map(value => value.trim())
      .find(value => value.startsWith('boss-agent-csrf='))?.slice('boss-agent-csrf='.length) ?? ''
    const response = await fetch('/api/skills/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': csrf },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'forged-identity-negative', method: 'skills/list',
        payload: { args: { request: { sessionId }, tenantId: 'tenant-other', userId: 'owner-other' } },
      }),
    })
    const body = await response.json().catch(() => ({}))
    return { status: response.status, code: body?.error?.code ?? null }
  }, { sessionId: nativeSessionId })
  if (deniedForgedIdentity.status !== 403 || deniedForgedIdentity.code !== 'native-rpc-identity-forged') {
    throw new Error(`Forged native RPC identity was not denied: ${JSON.stringify(deniedForgedIdentity)}`)
  }
  negativeCases.push('PR-R1-RPC-001: forged tenant/user identity denied')
  records.push({ id: 'PROD-CHROME-002', status: 'passed', conclusion: '真实 Chrome 标签页内经网关 owner RPC 完成连接/员工/发布/绑定/授权全链，两次分析均得到 sum=60（count=3、avg=20、min/max=10/30）。' })
  records.push({ id: 'PROD-IDEMPOTENCY-001', status: 'passed', conclusion: '浏览器并发同幂等键请求只新增一个业务任务。' })
  // 第 5 步：撤销查询审批（kind=approval）→ 后续分析 fail-closed，不新增任务且留拒绝审计。
  const revokeResult = await ownerValue(page, 'authorization/revoke', {
    employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read', kind: 'approval',
  })
  if (revokeResult.revoked !== true) {
    throw new Error(`Approval revoke did not change a row: ${JSON.stringify(revokeResult)}`)
  }
  const deniedApproval = await ownerRpc(page, 'analysis/execute', analysisInput(randomUUID()))
  if (deniedApproval.status !== 403 || deniedApproval.body.error?.code !== 'capability-approval-denied') {
    throw new Error(`Expected capability-approval-denied after revoke: ${JSON.stringify(deniedApproval)}`)
  }
  const deniedRecovery = await ownerRpc(page, 'business/recovery', { employeeSessionId })
  if (deniedRecovery.body.result.value.length !== 3) throw new Error('Denied execution created a duplicate task')
  const auditStorage = BossAgentStorage.open(config.businessDbPath)
  const deniedAudit = auditStorage.prepare(
    "SELECT COUNT(*) AS count FROM boss_agent_audit_events WHERE deny_code='capability-approval-denied'",
  ).get()
  auditStorage.close()
  if (deniedAudit.count < 1) throw new Error('Denied browser execution did not leave an audit event')
  records.push({ id: 'PROD-AUTHZ-001', status: 'passed', conclusion: '撤销审批后浏览器查询 fail-closed，未新增任务且留有拒绝审计。' })
  // 第 6 步：编辑产生 draft v3 并发布；既有 EmployeeSession 仍固定 v2 定义与投影。
  employees = await ownerValue(page, 'employee/list', {})
  analyst = employees.find(item => item.employeeId === 'analyst' && item.version === 2)
  if (!analyst) throw new Error('Published employee v2 disappeared before v3 update')
  await ownerValue(page, 'employee/update', {
    employeeId: 'analyst',
    resourceVersion: 2,
    name: analyst.name,
    persona: 'Synthetic read-only analyst v3',
    skills: analyst.skills,
    tools: analyst.tools,
    scopes: analyst.scopes,
    idempotencyKey: randomUUID(),
  })
  employees = await ownerValue(page, 'employee/list', {})
  const draftV3 = employees.find(item => item.employeeId === 'analyst' && item.version === 3)
  if (!draftV3 || draftV3.status !== 'draft') {
    throw new Error(`Employee draft v3 not found: ${JSON.stringify(draftV3)}`)
  }
  const publishV3Challenge = await ownerConfirm(page, 'employee.publish', 'analyst', 3, {
    employeeId: 'analyst', version: 3, publish: true,
  })
  await ownerValue(page, 'employee/publish', {
    employeeId: 'analyst',
    resourceVersion: 3,
    confirmationId: publishV3Challenge.confirmation.confirmationId,
    nonce: publishV3Challenge.nonce,
    idempotencyKey: randomUUID(),
  })
  employees = await ownerValue(page, 'employee/list', {})
  const publishedV3 = employees.find(item => item.employeeId === 'analyst' && item.version === 3)
  if (!publishedV3 || publishedV3.status !== 'published') {
    throw new Error(`Employee published v3 not found: ${JSON.stringify(publishedV3)}`)
  }
  const historicalProjection = await fetch(`${env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL}/internal/boss-agent/runtime/projection`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sessionId: nativeMapping.sessionId }),
  })
  const historicalProjectionBody = await historicalProjection.json()
  if (historicalProjection.status !== 200
    || historicalProjectionBody.result?.value?.employeeDefinitionVersion !== 2
    || historicalProjectionBody.result?.value?.snapshot?.persona !== 'Synthetic read-only analyst') {
    throw new Error(`Historical EmployeeSession version drifted: ${historicalProjection.status}`)
  }
  records.push({ id: 'PROD-EMPLOYEE-VERSION-001', status: 'passed', conclusion: 'Owner 经网关创建并发布 v3，既有 EmployeeSession 仍固定使用 v2 定义与投影。' })
  // 真实产品面截图：AI 专家卡（analyst 已发布 v3）与企业系统卡（metrics enabled）。
  // 侧栏展开态按钮无 aria-label（标签在内部 span），折叠态才带 aria-label；
  // 用 role+精确可访问名同时覆盖两种态，exact 排除「进入 AI 专家」等同子串按钮。
  await page.getByRole('button', { name: 'AI 专家', exact: true }).first().click()
  await page.locator('article[data-employee-id="analyst"]').first().waitFor({ timeout: 30_000 })
  await page.screenshot({ path: join(output, 'owner-experts.png'), fullPage: true })
  await page.getByRole('button', { name: '企业系统', exact: true }).first().click()
  await page.locator('article[data-connection-id="metrics"]').first().waitFor({ timeout: 30_000 })
  await page.screenshot({ path: join(output, 'owner-systems.png'), fullPage: true })
  // ===== TASK-OMU-12 双 Principal / 双租户 HTTP+WS 归属过滤与断流原因码证据 =====
  const dualContexts = []
  const memberLogin = await loginContext(browser, owner.origin, 'tenant-smoke', 'member-smoke', 'synthetic-member-password')
  dualContexts.push(memberLogin.context)
  const { page: memberPage } = memberLogin

  // member 对话/读面正路径：native session/list 200，且 butler/session 现场轮换 handoff nonce。
  const memberNativeList = await nativeRpc(memberPage, 'session/list', { _request: {} })
  if (memberNativeList.status !== 200 || memberNativeList.body.result?.ok !== true) {
    throw new Error(`Member native session/list not available: ${JSON.stringify(memberNativeList)}`)
  }
  const memberHandoff = await fetchHandoffNonce(memberPage)
  if (memberHandoff.status !== 200 || !memberHandoff.nonce || !memberHandoff.sessionId) {
    throw new Error(`Member handoff nonce not issued: ${JSON.stringify(memberHandoff)}`)
  }
  records.push({
    id: 'PR-R1-DUAL-MEMBER-READ-001',
    status: 'passed',
    conclusion: 'member 登录后 native 对话面 session/list 200，butler/session 在响应体下发一次性 handoff nonce（无 handoff cookie）。',
  })

  // member 越权 admin-only 写/管理面：稳定 403 owner-current-principal-required，且不到达 harness。
  const memberAdminDenied = await ownerRpc(memberPage, 'principal/list', {})
  if (memberAdminDenied.status !== 403
    || memberAdminDenied.body.error?.code !== 'owner-current-principal-required') {
    throw new Error(`Member admin-only call was not denied: ${JSON.stringify(memberAdminDenied)}`)
  }
  negativeCases.push('PR-R1-DUAL-001: member principal/list 403 owner-current-principal-required')

  // HTTP 归属过滤：member 的 owner 会话映射不得包含 admin 的 native 会话 id。
  const memberMappings = await ownerRpc(memberPage, 'session/list', {})
  if (memberMappings.status !== 200) throw new Error(`Member owner session/list failed: ${JSON.stringify(memberMappings)}`)
  if (memberMappings.body.result.value.some(item => item.sessionId === nativeSessionId)) {
    throw new Error('Member owner session/list leaked an admin-owned native session id')
  }
  negativeCases.push('PR-R1-DUAL-002: member HTTP session/list excludes admin-owned session')

  // WS 归属：member 用自己的 nonce 跟随自己的智能助手会话成功；跟随 admin 会话被整值/授权拒绝。
  const memberOwnSocket = await nativeWebSocketProbe(
    memberPage, memberHandoff.sessionId, { handoffNonce: memberHandoff.nonce },
  )
  if (!memberOwnSocket.open) throw new Error(`Member own WS stream unavailable: ${JSON.stringify(memberOwnSocket)}`)
  const memberCrossSocket = await nativeWebSocketProbe(memberPage, nativeSessionId)
  if (memberCrossSocket.open) throw new Error(`Member WS follow of admin session was not denied: ${JSON.stringify(memberCrossSocket)}`)
  negativeCases.push('PR-R1-DUAL-003: member WS denied when following admin-owned session')

  // 断流原因码：admin 禁用 member → member 持有的 WS 以 1008/native-stream-revoked 关闭，
  // 旧 cookie 后续请求 401 boss-agent-login-required，审计留 principal-disabled。
  const revocable = await openRevocableSocket(memberPage, memberHandoff.sessionId)
  await revocable.ready
  markTimeline('member-disable-start')
  const disableMember = await ownerRpc(page, 'principal/disable', { userId: 'member-smoke' })
  if (disableMember.status !== 200) throw new Error(`Admin disable member failed: ${JSON.stringify(disableMember)}`)
  markTimeline('member-disable-done')
  const memberClose = await revocable.closed
  if (memberClose.code !== 1008 || memberClose.reason !== 'native-stream-revoked') {
    throw new Error(`Member WS revocation close mismatch: ${JSON.stringify(memberClose)}`)
  }
  const memberStale = await ownerRpc(memberPage, 'session/list', {})
  if (memberStale.status !== 401 || memberStale.body.error?.code !== 'boss-agent-login-required') {
    throw new Error(`Stale member cookie was not fail-closed: ${JSON.stringify(memberStale)}`)
  }
  const dualAudit = BossAgentStorage.open(config.businessDbPath)
  const revokeRow = dualAudit.prepare(
    "SELECT COUNT(*) AS count FROM boss_agent_audit_events WHERE tool_name='boss_agent_owner_native.stream.revoke' AND deny_code='principal-disabled'",
  ).get()
  dualAudit.close()
  if (revokeRow.count < 1) throw new Error('Member disable did not leave a native.stream.revoke principal-disabled audit event')
  negativeCases.push('PR-R1-DUAL-004: disabled member WS 1008 native-stream-revoked + stale cookie 401 + audit principal-disabled')
  records.push({
    id: 'PR-R1-DUAL-REVOKE-001',
    status: 'passed',
    conclusion: 'admin 禁用 member 后，member WS 以 1008/native-stream-revoked 断流，旧 cookie 后续请求 fail-closed 401，断流审计原因码 principal-disabled。',
  })
  await memberPage.screenshot({ path: join(output, 'owner-dual-member.png'), fullPage: true })

  // 跨租户：tenant-smoke-2 admin 独立登录，看不到 tenant-smoke 的任何会话/Principal。
  const tenant2Login = await loginContext(browser, owner.origin, 'tenant-smoke-2', 'owner-smoke-2', 'synthetic-owner2-password')
  dualContexts.push(tenant2Login.context)
  const { page: tenant2Page } = tenant2Login
  const tenant2Mappings = await ownerRpc(tenant2Page, 'session/list', {})
  if (tenant2Mappings.status !== 200) throw new Error(`Tenant-2 session/list failed: ${JSON.stringify(tenant2Mappings)}`)
  if (tenant2Mappings.body.result.value.some(item => item.sessionId === nativeSessionId)) {
    throw new Error('Cross-tenant session/list leaked tenant-smoke session id')
  }
  const tenant2Principals = await ownerRpc(tenant2Page, 'principal/list', {})
  if (tenant2Principals.status !== 200) throw new Error(`Tenant-2 principal/list failed: ${JSON.stringify(tenant2Principals)}`)
  const tenant2UserIds = tenant2Principals.body.result.value.map(item => item.userId)
  if (tenant2UserIds.includes('owner-smoke') || tenant2UserIds.includes('member-smoke')) {
    throw new Error(`Cross-tenant principal/list leaked tenant-smoke principals: ${JSON.stringify(tenant2UserIds)}`)
  }
  const tenant2CrossSocket = await nativeWebSocketProbe(tenant2Page, nativeSessionId)
  if (tenant2CrossSocket.open) throw new Error(`Cross-tenant WS follow was not denied: ${JSON.stringify(tenant2CrossSocket)}`)
  negativeCases.push('PR-R1-DUAL-005: tenant-2 cannot see or follow tenant-smoke sessions/principals')
  await tenant2Page.screenshot({ path: join(output, 'owner-dual-tenant2.png'), fullPage: true })
  for (const context of dualContexts) await context.close()
  markTimeline('dual-contexts-closed')

  // ISSUE-OMU-014：member 数据工具端到端只读在批次 1 有两层 fail-closed 阻断，本 smoke 不尝试、
  // 不伪造通过，按裁决标 NOT_RUN/blocked-by-ISSUE-OMU-014（开通随批次 2 跨用户授权裁决）。
  records.push({
    id: 'PR-R1-DUAL-ISSUE014-001',
    status: 'NOT_RUN',
    conclusion: 'member 数据工具（data-query/data-analyze 经内部桥）端到端正路径 blocked-by-ISSUE-OMU-014，批次 1 不宣称可用。',
  })

  harnessPidBeforeGatewayRestart = harness.child.pid ?? 0
  harnessGenerationBeforeGatewayRestart = (await readRuntimeDescriptor()).runtimeGeneration
  restartDisconnectExpected = true
  markTimeline('gateway-restart-start')
  await owner.stop()
  owner = await startOwner()
  await page.goto(owner.origin, { waitUntil: 'domcontentloaded' })
  restartDisconnectExpected = false
  markTimeline('gateway-restart-done')
  const afterGatewayRestart = await ownerRpc(page, 'session/list', {})
  if (afterGatewayRestart.status !== 200) throw new Error('Gateway-only restart did not restore Owner session')
  if ((await readRuntimeDescriptor()).runtimeGeneration !== harnessGenerationBeforeGatewayRestart
    || harness.child.pid !== harnessPidBeforeGatewayRestart) {
    throw new Error('Gateway-only restart changed Harness PID or runtime generation')
  }
  gatewayRestartRecord = { harnessPidUnchanged: true, runtimeGenerationUnchanged: true, cookieRestoredFromVault: true }
  negativeCases.push('PR-R1-RESTART-001: Harness PID/runtimeGeneration unchanged after gateway-only restart')
  records.push({ id: 'PR-R1-GATEWAY-RESTART-001', status: 'passed', conclusion: '仅重启 Owner 网关时保持 Harness PID/代次，并从加密凭据仓恢复 cookie。' })
  restartDisconnectExpected = true
  markTimeline('double-restart-start')
  await owner.stop()
  await stopWeb(harness)
  const nextHarnessPort = await freePort()
  harness = await startWeb(BASE, home, nextHarnessPort, {
    BOSS_AGENT_OWNER_TOOL_BRIDGE_URL: env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL,
    BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN: env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN,
  })
  launchUrl = harness.launchUrl
  secrets.push(launchUrl)
  await bootstrapHarnessRuntime(config, keys, launchUrl)
  owner = await startOwner()
  await page.goto(owner.origin, { waitUntil: 'domcontentloaded' })
  await overview.waitFor({ timeout: 60_000 })
  restartDisconnectExpected = false
  markTimeline('double-restart-done')
  const staleGenerationHistory = await nativeWebSocketProbe(page, nativeSessionId)
  if (!staleGenerationHistory.open) {
    throw new Error(`Owned history was not readable after Harness restart: ${JSON.stringify(staleGenerationHistory)}`)
  }
  negativeCases.push('PR-R1-HISTORY-RESTART-001: owned read-only history survives generation fence')
  const nativeSessionsAfterRestart = await nativeRpc(page, 'session/list', { _request: {} })
  const reconciled = await ownerRpc(page, 'session/reconcile', { employeeSessionId })
  if (reconciled.status !== 200) {
    const diagnostic = {
      reconciled,
      nativeSessionsAfterRestart,
      expectedNativeSessionId: nativeMapping.sessionId,
      employeeSessionId,
    }
    await writeFile(join(output, 'reconcile-failure.json'), `${JSON.stringify(diagnostic, null, 2)}\n`)
    throw new Error(`Session reconcile failed: ${JSON.stringify(diagnostic)}`)
  }
  const recovered = await ownerRpc(page, 'business/recovery', { employeeSessionId })
  const task = recovered.body.result.value[0]
  if (recovered.status !== 200 || task.status !== 'succeeded' || JSON.parse(task.resultJson).analysis.sum !== 60) {
    throw new Error(`Business recovery failed: ${JSON.stringify(recovered)}`)
  }
  await page.screenshot({ path: join(output, 'owner-recovered.png'), fullPage: true })
  records.push({ id: 'PROD-RESTART-001', status: 'passed', conclusion: 'Harness 与 Owner 双重启后完成代次重建、Session reconcile 和 Boss Agent DB 结果恢复。' })
  if (pageErrors.length) throw new Error(`Browser page errors: ${pageErrors.join('; ')}`)
  // TASK-OMU-12：WS 升级拒绝审计对账。两类场景的浏览器重连被 fail-closed 403 拒绝，
  // 服务端对每次拒绝逐行落 AUTH_DENIED 审计：
  //  A. 重启窗口（含代次轮换后的退避结算期）——handoff 一次性 nonce 失效或代次围栏，
  //     语义码见 RESTART_UPGRADE_DENY_CODES；
  //  B. principal/disable 撤权窗口——被禁用 principal 的会话行已随禁用事务删除，
  //     其页面内 WS 自动重连携带旧 cookie 打升级口，authenticate() 无会话行可解析，
  //     boss-agent-login-required 与 smoke 显式断言的 stale cookie HTTP 401 同构；该码仅在
  //     member-disable-start → dual-contexts-closed 打点窗口内可归类。
  // 逐行按场景窗口归因，任何解释不了的审计行（含窗口外的 boss-agent-login-required）直接失败；
  // 控制台 403 只有在能与可解释审计行对账（控制台条数 ≤ 审计行数）时才归类为预期，
  // 无审计背书仍判失败，不放宽门禁，防止真实安全事件被场景噪音掩盖。
  const upgradeDenyAudit = countRestartUpgradeDenials(config.businessDbPath)
  const upgradeDenyClassifications = upgradeDenyAudit.detail.map(row => ({
    ...row,
    classification: classifyUpgradeDenial(row),
  }))
  const unexplainedDenials = upgradeDenyClassifications
    .filter(row => row.classification === 'unexplained')
  if (unexplainedDenials.length) {
    throw new Error(`Unexplained native.stream.upgrade audit denials: ${JSON.stringify(unexplainedDenials)}; markers: ${JSON.stringify(timelineMarkers)}`)
  }
  const revocationDenyCount = upgradeDenyClassifications
    .filter(row => row.classification === 'revocation-stale-cookie-fail-closed').length
  let upgradeDenyBudget = upgradeDenyClassifications.length
  // 重启窗口内的 503（关停准入冻结）与流截断（SSE/分块响应随有界关停被切断）必须有
  // URL 级网络事件背书；窗口外出现同类事件按真实缺陷判失败。
  // 事件时刻标志与打点窗口取 OR：浏览器异步事件可能在打点边界外交付，
  // 两个信号都逐条落 index.json 可复核；两者皆无才按窗口外事件处理。
  const inRestartScenario = row => row.restartWindow || withinAnyRestartWindow(row.at)
  const windowed503 = restartHttpDiagnostics
    .filter(row => inRestartScenario(row))
  const windowedChunkCuts = requestFailedDiagnostics
    .filter(row => inRestartScenario(row)
      && row.errorText === 'net::ERR_INCOMPLETE_CHUNKED_ENCODING')
  const outsideWindow503 = restartHttpDiagnostics
    .filter(row => !inRestartScenario(row))
  // net::ERR_ABORTED 是浏览器侧取消（导航/视图切换中断在途 XHR/fetch），非服务端失败：
  // 仅 xhr/fetch 资源类型可归为客户端取消并逐条留痕；其余错误码在窗口外一律判失败。
  // Playwright request.failure().errorText 携带完整 net:: 前缀，按完整串精确匹配。
  const isClientAbort = row => row.errorText === 'net::ERR_ABORTED'
    && (row.resourceType === 'xhr' || row.resourceType === 'fetch')
  const clientAbortedRequests = requestFailedDiagnostics
    .filter(row => !inRestartScenario(row) && isClientAbort(row))
  const outsideWindowFailures = requestFailedDiagnostics
    .filter(row => !inRestartScenario(row) && !isClientAbort(row))
  if (outsideWindow503.length || outsideWindowFailures.length) {
    throw new Error(`Network failures outside restart windows: 503=${JSON.stringify(outsideWindow503)} failed=${JSON.stringify(outsideWindowFailures)}`)
  }
  const consoleErrorCategories = {}
  const unexpectedConsoleErrors = []
  for (const message of consoleErrors) {
    const category = expectedConsoleCategory(message)
    if (category) {
      consoleErrorCategories[category] = (consoleErrorCategories[category] ?? 0) + 1
    } else if (isRestartUpgrade403(message) && upgradeDenyBudget > 0) {
      upgradeDenyBudget -= 1
      consoleErrorCategories['upgrade-403-audit-backed'] =
        (consoleErrorCategories['upgrade-403-audit-backed'] ?? 0) + 1
    } else if (/status of 503/u.test(message) && windowed503.length > 0) {
      windowed503.shift()
      consoleErrorCategories['restart-admission-freeze-503'] =
        (consoleErrorCategories['restart-admission-freeze-503'] ?? 0) + 1
    } else if (message.includes('ERR_INCOMPLETE_CHUNKED_ENCODING') && windowedChunkCuts.length > 0) {
      windowedChunkCuts.shift()
      consoleErrorCategories['restart-stream-cut'] =
        (consoleErrorCategories['restart-stream-cut'] ?? 0) + 1
    } else {
      unexpectedConsoleErrors.push(message)
    }
  }
  if (unexpectedConsoleErrors.length) {
    await Promise.all(nativeHttpDiagnosticReads)
    throw new Error(`Unexpected browser errors: ${unexpectedConsoleErrors.join('; ')}; native HTTP diagnostics: ${JSON.stringify(nativeHttpDiagnostics)}; upgrade deny audit: ${JSON.stringify(upgradeDenyAudit.byCode)}; restart 503: ${JSON.stringify(restartHttpDiagnostics)}; request failed: ${JSON.stringify(requestFailedDiagnostics)}`)
  }
  const sourceHashes = await v3SourceHashes(BASE)
  const configHashes = {
    ownerWebProfile: await sha256(join(BASE, 'profiles/owner-web/profiles/web/package.json')),
    ownerUiBundle: await sha256(join(BASE, 'plugins/boss-agent-web-ui/lib/client.js')),
  }
  const migrationHashes = Object.fromEntries(await Promise.all(
    (await readdir(join(BASE, 'storage/migrations'))).filter(name => name.endsWith('.sql'))
      .sort().map(async name => [name, await sha256(join(BASE, 'storage/migrations', name))]),
  ))
  const commands = [
    v3CommandRecord(process.argv.join(' '), null, records.length, negativeCases.length),
    v3CommandRecord('pnpm test', null, null, 'see manual candidate handoff'),
    v3CommandRecord('bash scripts/check-boundaries.sh', null, null, 'see manual candidate handoff'),
  ]
  const index = {
    ...v3Index({
      realLlmRequested,
      nativeRealtime: nativeRealtime.open ? 'opened_owned_stream' : 'not_tested',
      nativeCordisPanel: 'ownership_filtered',
      realLlmProof: realLlmRequested ? {
        model: realLlmApproval.model,
        requestIdHash: null,
        responseHash: null,
        redactedTranscript: redactV3Text('T1/T2 remain NOT_RUN until separate controlled human acceptance'),
        configHash: realLlmApproval.configHash,
        humanApproval: {
          approvedBy: realLlmApproval.approvedBy,
          approvedAt: realLlmApproval.approvedAt,
          scope: realLlmApproval.scope,
          record: realLlmApproval.record,
        },
      } : undefined,
      commands,
      negativeCases,
      leakScan: 'pending_real_execution',
      sourceHashes,
      configHashes,
      migrationHashes,
      harnessCommit: '46a7f68b0922371ce7144b668b90e377d8e799f4',
      records,
      pageErrors,
      consoleErrorCategories,
      unexpectedConsoleErrors,
      screenshots: [
        'owner-experts.png', 'owner-systems.png', 'owner-recovered.png',
        'owner-dual-member.png', 'owner-dual-tenant2.png',
      ],
      t1: 'NOT_RUN',
      t2: 'NOT_RUN',
    }),
    gatewayRestart: gatewayRestartRecord,
    // TASK-OMU-12：member 数据工具端到端受 ISSUE-OMU-014 两层 fail-closed 阻断，批次 1 如实不跑。
    issueOmu014MemberDataTools: 'NOT_RUN blocked-by-ISSUE-OMU-014',
    // TASK-OMU-12：WS 升级 403 对账证据——按码聚合、撤权窗口 boss-agent-login-required
    // 计数、逐行场景归因与场景打点，剩余预算=可解释审计行-控制台 403 条数（≥0 表示
    // 每条控制台 403 均有审计行背书），让“预期 fail-closed”可在 index.json 独立复核。
    // 注：v3Index 为固定键白名单，任务级扩展字段按 gatewayRestart 先例挂在白名单外。
    restartUpgradeDenyAudit: {
      byCode: upgradeDenyAudit.byCode,
      restartWindowAllowed: upgradeDenyAudit.totalAllowed,
      revocationLoginFailClosed: revocationDenyCount,
      remainingBudget: upgradeDenyBudget,
      timeline: upgradeDenyClassifications,
      markers: timelineMarkers,
    },
    // TASK-OMU-12：重启窗口 URL 级网络诊断——准入冻结 503 与分块流截断的
    // 实际 URL/时间戳，全部须落在重启场景内（场景外即门禁失败）；
    // clientAborted 为导航/视图切换导致的浏览器侧 XHR/fetch 取消，逐条留痕复核。
    restartNetworkDiagnostics: {
      http503: restartHttpDiagnostics,
      requestFailed: requestFailedDiagnostics,
      clientAborted: clientAbortedRequests,
    },
  }
  index.leakScan = assertNoSecretInV3(index, secrets)
  await writeFile(join(output, 'index.json'), `${JSON.stringify(index, null, 2)}\n`)
  process.stdout.write(`${output}\n${JSON.stringify({ passed: records.length, consoleErrorCategories })}\n`)
} finally {
  await browser?.close()
  await owner?.stop()
  await stopWeb(harness)
  await rm(directory, { recursive: true, force: true })
}

async function readRuntimeDescriptor() {
  return JSON.parse(await readFile(env.BOSS_AGENT_OWNER_RUNTIME_FILE, 'utf8'))
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function expectedConsoleCategory(message) {
  if (message.startsWith('restart-window: ')
    && /ERR_CONNECTION_(?:REFUSED|RESET)|ERR_SOCKET_NOT_CONNECTED|syncing inspect providers failed: Error: .*Failed to fetch|dynamicCordisRunner\/inventory failed: Failed to fetch|\/api\/remote\.mux.*Unexpected response code: 503/u.test(message)) {
    return 'restart-disconnect'
  }
  if (/Failed to load resource: the server responded with a status of (?:400|401|403)/u.test(message)) {
    return 'expected-http-denial'
  }
  if (/syncInspectManifest failed|reading the Cordis inventory failed/u.test(message) && message.includes('HTTP 403')) {
    return 'native-cordis-fail-closed'
  }
  if (message.includes('/api/remote.mux') && message.includes('404')) return 'native-realtime-deferred'
  if (message.includes('/api/remote.mux') && message.includes('ERR_CONNECTION_REFUSED')) return 'restart-disconnect'
  return undefined
}
