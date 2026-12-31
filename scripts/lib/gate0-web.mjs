import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { evidence, failedEvidence, redactText, redactedHome, sourceEvidence } from './gate0-spike-lib.mjs'

const runtimeWrites = ['SpikeTempHome/**']

function cleanEnvironment(root, home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/(?:KEY|SECRET|TOKEN|PASSWORD|COOKIE|AUTHORIZATION)/iu.test(name) && !/^BOSS_AGENT_/u.test(name)))
  return {
    ...env,
    DSH_AGENTS_HOME: join(root, '.agents'),
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    NODE_NO_WARNINGS: '1',
    SSH_CONNECTION: '',
    SSH_TTY: '',
    TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'),
  }
}

export async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

export async function startWeb(root, home, port, additionalEnvironment = {}) {
  const harnessRoot = join(root, 'upstream/deepseek-harness')
  const require = createRequire(join(harnessRoot, 'package.json'))
  const tsxLoader = pathToFileURL(require.resolve('tsx')).href
  const child = spawn(process.execPath, [
    '--import', tsxLoader,
    join(harnessRoot, 'apps/cli/src/bin.ts'),
    'web', '--no-open', '--port', String(port),
  ], {
    cwd: harnessRoot,
    env: { ...cleanEnvironment(harnessRoot, home), ...additionalEnvironment },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const diagnostics = () => redactText(output)
    .replaceAll(harnessRoot, '<HarnessSource>')
    .replaceAll(home, '<SpikeTempHome>')
    .slice(-6000)
  const launchUrl = await new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback(value)
    }
    const timer = setTimeout(() => finish(reject, new Error(`dsh web readiness timeout:\n${diagnostics()}`)), 90_000)
    const append = chunk => {
      output = `${output}${String(chunk)}`.slice(-100_000)
      const match = /dsh web: (http:\/\/[^\s]+)/u.exec(output)
      if (match?.[1]) finish(resolve, match[1])
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.once('error', error => finish(reject, error))
    child.once('exit', code => finish(reject, new Error(`dsh web exited before readiness (${code}):\n${diagnostics()}`)))
  })
  return { child, launchUrl, diagnostics }
}

export async function stopWeb(running) {
  if (!running || running.child.exitCode !== null) return
  const exited = new Promise(resolve => running.child.once('exit', resolve))
  running.child.kill('SIGTERM')
  const forced = setTimeout(() => running.child.kill('SIGKILL'), 10_000)
  forced.unref()
  await exited
  clearTimeout(forced)
}

export function httpRequest(port, host, path, { method = 'GET', cookie, origin, fetchSite, body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method,
      headers: {
        host,
        ...cookie === undefined ? {} : { cookie },
        ...origin === undefined ? {} : { origin },
        ...fetchSite === undefined ? {} : { 'sec-fetch-site': fetchSite },
        ...payload === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.once('error', reject)
    req.end(payload)
  })
}

export async function remote(port, host, cookie, method, args, options = {}) {
  const rpcId = `gate0-${randomUUID()}`
  const response = await httpRequest(port, host, `/api/${method}`, {
    method: 'POST', cookie, origin: options.origin, fetchSite: options.fetchSite,
    body: { type: 'client-request', rpcId, method, payload: { args } },
  })
  if (response.status !== 200) return { httpStatus: response.status }
  const envelope = JSON.parse(response.body)
  const result = envelope.result
  if (!result?.ok) return { httpStatus: response.status, errorCode: result?.error?.code ?? 'unknown', errorMessage: result?.error?.message }
  return { httpStatus: response.status, value: result.value }
}

async function listFiles(root, directory = root, output = []) {
  if (output.length >= 200) return output
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await listFiles(root, path, output)
    else output.push(relative(root, path))
    if (output.length >= 200) break
  }
  return output.sort()
}

function cookiePayloadFields(setCookie) {
  const value = setCookie.split(';', 1)[0].split('=', 2)[1]
  const payload = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'))
  return Object.keys(payload).sort()
}

function runtimeFailure(ids, home, error, evidenceById = {}) {
  return ids.map(id => failedEvidence(id, error, {
    status: 'failed', home: redactedHome(home), writes: runtimeWrites,
    evidence: evidenceById[id] ?? [], conclusion: '临时 Web Runtime 未完成该探针，不能据此解锁实现。',
  }))
}

export async function runWebProbes(root, home) {
  const ids = ['G0-WEB-001', 'G0-WEB-002', 'G0-WEB-003', 'G0-WEB-005', 'G0-WEB-007']
  const records = []
  const port = await freePort()
  let running
  try {
    running = await startWeb(root, home, port)
    const launchUrl = new URL(running.launchUrl)
    const token = launchUrl.searchParams.get('token')
    if (!token) throw new Error('launch URL omitted process token')
    const web001 = evidence('G0-WEB-001', {
      home: redactedHome(home), writes: runtimeWrites,
      evidence: [{ kind: 'runtime', urlPresent: true, tokenLength: token.length, announcementCount: 1, stdoutPattern: 'dsh web: http://<loopback>/?token=<redacted>' }],
      conclusion: '固定版 stdout 能交付一次性启动 URL；采集缓冲和诊断输出均脱敏。',
    })
    records.push(web001)

    const exchange = await httpRequest(port, launchUrl.host, `${launchUrl.pathname}${launchUrl.search}`)
    const setCookieHeader = exchange.headers['set-cookie']
    const setCookie = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader
    if (exchange.status !== 303 || !setCookie) throw new Error('token exchange did not return 303 + Set-Cookie')
    const attributes = {
      httpOnly: /;\s*HttpOnly/iu.test(setCookie),
      sameSite: /;\s*SameSite=([^;]+)/iu.exec(setCookie)?.[1] ?? null,
      path: /;\s*Path=([^;]+)/iu.exec(setCookie)?.[1] ?? null,
      secure: /;\s*Secure/iu.test(setCookie),
      payloadFields: cookiePayloadFields(setCookie),
    }
    const cookie = setCookie.split(';', 1)[0]
    const web002 = evidence('G0-WEB-002', {
      home: redactedHome(home), writes: runtimeWrites,
      evidence: [{ kind: 'runtime', status: exchange.status, setCookiePresent: true, attributes }],
      conclusion: '一次性 token 已在内存中换成 authority 绑定的 HttpOnly cookie，证据未保存 cookie 值。',
    })
    records.push(web002)

    const origin = `http://${launchUrl.host}`
    const matrix = [
      ['loopback-without-cookie', launchUrl.host, { args: {} }, {}],
      ['valid-cookie', launchUrl.host, { args: {} }, { cookie }],
      ['same-origin', launchUrl.host, { args: {} }, { cookie, origin, fetchSite: 'same-origin' }],
      ['cross-origin', launchUrl.host, { args: {} }, { cookie, origin: 'https://invalid.example', fetchSite: 'cross-site' }],
      ['forged-host', `invalid.example:${port}`, { args: {} }, { cookie }],
      ['alternate-loopback-authority', `localhost:${port}`, { args: {} }, { cookie }],
    ]
    const hostResults = []
    for (const [name, host, args, options] of matrix) {
      const result = await remote(port, host, options.cookie, 'settings/describe', args, options)
      hostResults.push({ case: name, status: result.httpStatus })
    }
    const expected = [401, 200, 200, 403, 403, 401]
    if (hostResults.some((result, index) => result.status !== expected[index])) {
      throw new Error(`Host/Origin matrix mismatch: ${JSON.stringify(hostResults)}`)
    }
    const web003 = evidence('G0-WEB-003', {
      home: redactedHome(home), writes: runtimeWrites,
      evidence: [{ kind: 'runtime', matrix: hostResults }],
      conclusion: 'loopback、authority、Origin 与 sec-fetch-site 边界符合固定版预期；跨站与伪造 Host 被拒绝。',
    })
    records.push(web003)

    const presetResult = await remote(port, launchUrl.host, cookie, 'agentPresets/list', {})
    const created = await remote(port, launchUrl.host, cookie, 'session/create', {
      request: { sessionId: `gate0-${randomUUID()}`, cwd: home },
    })
    if (created.httpStatus !== 200 || !created.value?.sessionId) throw new Error(`session/create smoke failed: ${JSON.stringify(created)}`)
    const skillResult = await remote(port, launchUrl.host, cookie, 'skills/list', { request: { sessionId: created.value.sessionId } })
    if (presetResult.httpStatus !== 200 || !Array.isArray(presetResult.value?.presets)) throw new Error('agentPresets/list did not return a roster')
    if (skillResult.httpStatus !== 200 || !Array.isArray(skillResult.value?.skills)) throw new Error('skills/list did not return a catalog')
    const presetLock = await sourceEvidence(root, 'packages/preset/agent-preset-registry/src/index.ts', [
      /@Remote\('list'\)/u, /async select\(/u, /agent-preset\/locked/u, /This session has already started/u,
    ])
    const web005 = evidence('G0-WEB-005', {
      home: redactedHome(home), writes: runtimeWrites,
      evidence: [
        { kind: 'runtime', presetCount: presetResult.value.presets.length, sessionCreate: 'observed', skillCount: skillResult.value.skills.length },
        ...presetLock,
      ],
      conclusion: 'preset/skill 列表与临时 Session 创建可运行；源码确认首个 Turn 后 preset 锁定，未假设 DB 动态注册。',
    })
    records.push(web005)

    const credentialPath = join(home, '.credentials.yaml')
    const credentialMode = (await stat(credentialPath)).mode & 0o777
    const files = await listFiles(home)
    const web007 = evidence('G0-WEB-007', {
      home: redactedHome(home), writes: runtimeWrites,
      evidence: [
        { kind: 'runtime', credentialFilePresent: true, credentialMode: credentialMode.toString(8), files },
        ...await sourceEvidence(root, 'packages/client/connection/src/browser-auth.ts', [/AUTH_RECORD_KEY/u, /payload\.authority !== authority/u]),
      ],
      conclusion: '临时 Home 持有独立凭据、Profile 与 Session 文件；同 Home cookie 存续不等同 Boss Agent 代次授权。',
    })
    records.push(web007)
    const serialized = JSON.stringify(records)
    for (const secret of [running.launchUrl, token, setCookie, cookie]) {
      if (serialized.includes(secret)) throw new Error('runtime evidence retained a credential value')
    }
    return records
  } catch (error) {
    const missing = ids.filter(id => !records.some(record => record.id === id))
    return [...records, ...runtimeFailure(missing, home, error)]
  } finally {
    await stopWeb(running)
  }
}
