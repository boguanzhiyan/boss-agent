#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkHarnessBaseline } from './lib/gate1-source-check.mjs'
import { runStaticProbes } from './lib/gate0-static.mjs'
import { runWebProbes } from './lib/gate0-web.mjs'
import {
  HARNESS_COMMIT, HARNESS_TAG, PROBE_IDS, evidence, failedEvidence,
  redactText, redactValue, redactedHome, summarize,
} from './lib/gate0-spike-lib.mjs'

const BASE = fileURLToPath(new URL('../', import.meta.url))
const HARNESS = join(BASE, 'upstream/deepseek-harness')
const RUNTIME_WEB_IDS = ['G0-WEB-001', 'G0-WEB-002', 'G0-WEB-003', 'G0-WEB-005', 'G0-WEB-007']

function parseArgs(argv) {
  const options = { staticOnly: false, output: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--static-only') options.staticOnly = true
    else if (arg === '--output') {
      options.output = argv[index + 1]
      index += 1
      if (!options.output) throw new Error('--output requires a new directory')
    } else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

async function artifactProvenance(path) {
  try {
    return { path, sha256: await sha256(join(HARNESS, path)) }
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, status: 'not-built' }
    throw error
  }
}

async function configHashes(root, directory = root, result = {}) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await configHashes(root, path, result)
    else if (['cordis.patch.yml', 'package.json', 'pnpm-lock.yaml'].includes(entry.name)) {
      result[relative(root, path)] = await sha256(path)
    }
  }
  return result
}

async function baselineEvidence() {
  try {
    const { commit, tag, sourceState, submoduleClean, lockfileSha256 } = await checkHarnessBaseline(BASE)
    const artifacts = await Promise.all([
      'apps/cli/lib/bin.js',
      'apps/web/dist/index.html',
      'packages/client/ui-goal/lib/client.js',
    ].map(artifactProvenance))
    return evidence('G0-ENV-001', {
      status: 'observed',
      evidence: [
        { kind: 'git', commit, tag, submoduleClean, sourceState },
        { kind: 'provenance', lockfile: 'upstream/deepseek-harness/pnpm-lock.yaml', sha256: lockfileSha256 },
        ...artifacts.map(artifact => ({ kind: 'build-artifact', ...artifact })),
      ],
      conclusion: '固定版本与上游源码校验通过。',
    })
  } catch (error) {
    return failedEvidence('G0-ENV-001', error, { conclusion: '无法核验固定 Harness 基线。' })
  }
}

function redactionEvidence(id) {
  const canaries = {
    token: 'gate0-token-canary-DO-NOT-USE',
    cookie: 'gate0-cookie-canary-DO-NOT-USE',
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJnYXRlMCJ9.c2lnbmF0dXJl',
  }
  const raw = `dsh web: http://127.0.0.1/?token=${canaries.token}\ncookie: dsh-auth-abcd=${canaries.cookie}; HttpOnly\nAuthorization: Bearer ${canaries.jwt}`
  const collected = redactText(raw)
  const persisted = JSON.stringify(redactValue({ raw, authorization: `Bearer ${canaries.jwt}`, nested: { cookie: canaries.cookie } }))
  const leaked = Object.values(canaries).filter(canary => collected.includes(canary) || persisted.includes(canary))
  return evidence(id, {
    status: leaked.length ? 'failed' : 'observed',
    evidence: [{ kind: 'negative-case', cases: ['stdout-url', 'cookie-header', 'bearer-jwt', 'recursive-object'], leakedCanaryCount: leaked.length, collected, persisted: JSON.parse(persisted) }],
    conclusion: leaked.length ? '合成凭据未被完整脱敏。' : '采集、落盘和报告样本均未保留合成 token/cookie/JWT。',
  })
}

async function dependencyEvidence(home) {
  const forbidden = ['/tmp/dsh-tgz/', '/tmp/dsh-m7-packs/', '/.dsh/profiles/web/', '127.0.0.1:3080']
  const envHits = Object.entries(process.env)
    .filter(([, value]) => forbidden.some(fragment => value?.includes(fragment)))
    .map(([name]) => name)
  const inheritedHome = process.env.DSH_HOME
  const clean = envHits.length === 0 && home.startsWith(tmpdir()) && !forbidden.some(fragment => home.includes(fragment))
  return evidence('G0-ENV-003', {
    status: clean ? 'observed' : 'failed',
    evidence: [
      { kind: 'environment', forbiddenValueHitCount: envHits.length, inheritedHomeOverridden: inheritedHome !== home },
      { kind: 'source', submoduleEnhancements: 'covered-by-G0-ENV-001', runtimeEntry: 'upstream/deepseek-harness/apps/cli/src/bin.ts' },
    ],
    conclusion: clean ? '临时运行入口与环境未引用本机增强 Home、tgz、M7 包或 3080 实例。' : '检测到禁止依赖或临时 Home 路径异常。',
  })
}

async function securityEnvironmentEvidence() {
  const inheritedSensitiveNames = Object.keys(process.env).filter(name =>
    /(?:KEY|SECRET|TOKEN|PASSWORD|COOKIE|AUTHORIZATION)/iu.test(name) || /^BOSS_AGENT_/u.test(name))
  return evidence('G0-SEC-004', {
    evidence: [{ kind: 'environment', filteredInheritedVariableCount: inheritedSensitiveNames.length, productDbConnection: false, pluginManagerWrite: false, runtimeCredentialsPersistedByProbe: false }],
    conclusion: '运行子进程过滤敏感与 Boss Agent 环境变量；不连接产品 DB、不调用写型 plugin_manager。',
  })
}

async function writeBundle(output, records, context) {
  const ordered = PROBE_IDS.map(id => records.find(record => record.id === id)).filter(Boolean)
  const unexpected = records.filter(record => !PROBE_IDS.includes(record.id))
  if (unexpected.length || ordered.length !== records.length) throw new Error('unknown or duplicate Gate 0 evidence records')
  const summary = summarize(ordered)
  const files = []
  for (const record of ordered) {
    const filename = `${record.id}.json`
    await writeFile(join(output, filename), `${JSON.stringify(redactValue(record), null, 2)}\n`, { mode: 0o600 })
    files.push({ id: record.id, path: filename, status: record.status })
  }
  const index = redactValue({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    harness: { tag: HARNESS_TAG, commit: HARNESS_COMMIT },
    execution: context,
    summary,
    evidence: files,
    implementationUnlocked: false,
    nextDecisions: ['dual-topology-A/B/C', 'product-spec-and-ADR-review', 'dynamic-employee-projection', 'shared-path-credential-owner-if-in-scope'],
  })
  await writeFile(join(output, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 })
  const lines = [
    '# Gate 0 只读 Spike 证据', '',
    `- 固定基线：\`${HARNESS_TAG}\` / \`${HARNESS_COMMIT}\``,
    `- 执行模式：\`${context.mode}\``,
    `- 汇总结论：**${summary.status}**（observed=${summary.counts.observed}, failed=${summary.counts.failed}, blocked=${summary.counts.blocked}）`,
    `- Gate 0 完整：**${summary.gate0Complete ? 'yes' : 'no'}**；Gate 1：**NOT_RUN**；编码准入：**LOCKED**。`, '',
    '| ID | 拓扑 | 状态 | 结论 |', '|---|---|---|---|',
    ...ordered.map(record => `| ${record.id} | ${record.topology} | ${record.status} | ${record.conclusion.replaceAll('|', '\\|')} |`),
    '', '本证据只用于机制观察与后续人类决策，不授权产品代码、Profile、凭据仓、票据面或数据迁移实现。',
  ]
  await writeFile(join(output, 'README.md'), `${redactText(lines.join('\n'))}\n`, { mode: 0o600 })
  return { summary, ordered }
}

async function assertBundleRedacted(output) {
  for (const name of await readdir(output)) {
    const text = await readFile(join(output, name), 'utf8')
    if (/[?&]token=(?!<redacted>)/iu.test(text)
      || /\bdsh-auth-[A-Za-z0-9_-]+=(?!<redacted>)[^;\s]+/u.test(text)
      || /\bBearer\s+(?!<redacted>)[A-Za-z0-9._~+\/-]+/iu.test(text)
      || /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/u.test(text)) {
      throw new Error(`evidence leak scan failed: ${name}`)
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write('Usage: node scripts/gate0-spike.mjs [--static-only] [--output <new-directory>]\n')
    return
  }
  const output = options.output === undefined
    ? await mkdtemp(join(tmpdir(), 'boss-agent-gate0-evidence-'))
    : resolve(options.output)
  if (options.output !== undefined) await mkdir(output, { recursive: false, mode: 0o700 })
  const home = await mkdtemp(join(tmpdir(), 'boss-agent-gate0-home-'))
  const records = [await baselineEvidence()]
  const upstreamBefore = records[0].evidence.find(item => item.kind === 'git')?.sourceState
  const profilesBefore = await configHashes(join(BASE, 'profiles'))
  records.push(evidence('G0-ENV-002', {
    home: redactedHome(home), writes: ['SpikeTempHome/**', 'gate0-evidence/**'],
    evidence: [{ kind: 'filesystem', mode: ((await stat(home)).mode & 0o777).toString(8), isolated: true, cleanup: 'pending' }],
    conclusion: '一次性 SpikeTempHome 已隔离创建，完成后强制清理。',
  }))
  records.push(await dependencyEvidence(home))
  records.push(redactionEvidence('G0-ENV-004'))
  records.push(redactionEvidence('G0-SEC-003'))
  records.push(await securityEnvironmentEvidence())
  try {
    records.push(...await runStaticProbes(BASE))
    if (options.staticOnly) {
      for (const id of RUNTIME_WEB_IDS) {
        records.push(evidence(id, {
          status: 'blocked', home: redactedHome(home),
          conclusion: '--static-only 未启动临时 Web Runtime；完整 Gate 0 仍未执行。',
        }))
      }
    } else {
      records.push(...await runWebProbes(BASE, home))
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
  const env002 = records.find(record => record.id === 'G0-ENV-002')
  env002.evidence[0].cleanup = 'completed'
  env002.conclusion = '一次性 SpikeTempHome 以 0700 创建并已在探针结束后删除。'
  const upstreamAfter = (await baselineEvidence()).evidence.find(item => item.kind === 'git')?.sourceState
  const profilesAfter = await configHashes(join(BASE, 'profiles'))
  const readOnly = upstreamBefore !== undefined && upstreamBefore === upstreamAfter
    && JSON.stringify(profilesBefore) === JSON.stringify(profilesAfter)
  records.push(evidence('G0-ENV-005', {
    status: readOnly ? 'observed' : 'failed',
    evidence: [{ kind: 'filesystem-diff', upstreamBefore, upstreamAfter, deliveryProfileHashesUnchanged: JSON.stringify(profilesBefore) === JSON.stringify(profilesAfter), productDbWrites: false, pluginManagerWrites: false }],
    writes: ['SpikeTempHome/**', 'gate0-evidence/**'],
    conclusion: readOnly ? '上游源码与交付态 Profile 未变化；写入仅限临时 Home 与证据目录。' : '检测到上游或交付态 Profile 变化。',
  }))
  records.push(evidence('G0-ENV-006', {
    evidence: [{ kind: 'index', format: 'json+markdown', requirementsLinked: true, outputFiles: PROBE_IDS.length + 2 }],
    writes: ['gate0-evidence/**'], conclusion: '每条探针均输出机器可读 JSON，并由 index.json/README.md 汇总。',
  }))
  const { summary } = await writeBundle(output, records, { mode: options.staticOnly ? 'static-only' : 'full', home: redactedHome(home) })
  await assertBundleRedacted(output)
  process.stdout.write(`${output}\n${JSON.stringify(summary)}\n`)
  if (summary.status !== 'observed') process.exitCode = 2
}

main().catch(error => {
  process.stderr.write(`${redactText(error instanceof Error ? error.stack ?? error.message : String(error))}\n`)
  process.exitCode = 1
})
