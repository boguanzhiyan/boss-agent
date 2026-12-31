#!/usr/bin/env node
/**
 * 阶段四关键安全/契约点的变异测试复现脚本。
 *
 * 对每个变异点：改一处生产代码 → 全量构建 → 跑目标测试，断言其"真红"
 * （exit 非 0 且不是 "No test files found" 式假失败）→ 还原 → 重建。
 * 全部变异后跑一次全量 pnpm test，断言与脚本开始时记录的基线一致。
 *
 * 用法：pnpm mutation:stage4        （可 tee 存证；脚本不自动写入 docs/）
 *
 * 安全：启动前预检受影响文件工作树干净；任何退出路径（含 Ctrl-C）都还原源码。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const MUTATIONS = [
  {
    name: '1. Resolver Token 防伪（TRUSTED_TOKENS）',
    file: 'domains/supply-chain/src/context.ts',
    find: 'if (!TRUSTED_TOKENS.has(token as object)) {',
    replace: 'if (false && !TRUSTED_TOKENS.has(token as object)) {',
    testFile: 'tests/supply-chain/domain.test.ts',
    testName: '冒充令牌',
  },
  {
    name: '2. 删除 PLANT_PATTERN 工厂格式校验',
    file: 'packages/boss-agent-governance/src/index.ts',
    find: 'if (plant === undefined || !PLANT_PATTERN.test(plant)) {',
    replace: 'if (plant === undefined) {',
    testFile: 'tests/governance/governance.service.test.ts',
    testName: '非法路径片段',
  },
  {
    name: '3. dataScopes 范围校验放行（越权工厂）',
    file: 'packages/boss-agent-governance/src/index.ts',
    find: "if (caller.dataScopes.length === 0 || !caller.dataScopes.includes(plant)) {",
    replace: "if (caller.dataScopes.length === 0 || false) {",
    testFile: 'tests/integration/stage4-chain.test.ts',
    testName: 'US-2 越权工厂',
  },
  {
    name: '4. 删除 waitBackoff 的 try/catch（退避取消裸抛）',
    file: 'packages/boss-agent-connector-http/src/index.ts',
    find: [
      '      try {',
      '        await this.backoff(attempt, combined)',
      "        return 'ready'",
      '      } catch {',
      "        return 'interrupted'",
      '      }',
    ].join('\n'),
    replace: ['      await this.backoff(attempt, combined)', "      return 'ready'"].join('\n'),
    testFile: 'tests/connector/http-client.test.ts',
    testName: '退避期间取消',
  },
  {
    name: '5. 删除错误信封 __bossAgentError 标记',
    file: 'plugins/boss-agent-supply-chain-tools/src/index.ts',
    find: 'super(JSON.stringify({ __bossAgentError: true, errorCode, connectorCall: meta }))',
    replace: 'super(JSON.stringify({ errorCode, connectorCall: meta }))',
    testFile: 'tests/integration/stage4-chain.test.ts',
    testName: '错误信封',
  },
]

const touchedFiles = [...new Set(MUTATIONS.map((m) => m.file))]
const originals = new Map()

function log(msg) {
  console.log(msg)
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: root, encoding: 'utf8', ...opts })
}

function assertCleanTree() {
  for (const file of touchedFiles) {
    const r = run('git', ['diff', '--quiet', '--', file])
    if (r.status !== 0) {
      throw new Error(`工作树不干净：${file} 有未提交改动。变异脚本只能在干净工作树上运行，请先提交或暂存。`)
    }
  }
}

function snapshot() {
  for (const file of touchedFiles) originals.set(file, readFileSync(resolve(root, file), 'utf8'))
}

function mutate(file, find, replace) {
  const path = resolve(root, file)
  const content = readFileSync(path, 'utf8')
  const occurrences = content.split(find).length - 1
  if (occurrences !== 1) {
    throw new Error(`${file}：变异锚点命中 ${occurrences} 次（要求恰好 1 次），源码可能已变更，请更新脚本。`)
  }
  writeFileSync(path, content.replace(find, replace))
}

function restoreSource() {
  // 幂等：直接用快照覆盖，不设"已还原"标志，避免任一路径跳过还原。
  for (const [file, content] of originals) writeFileSync(resolve(root, file), content)
}

function restoreAndRebuild() {
  restoreSource()
  // 还原源码后必须重建：否则 lib/ 仍是变异产物，后续变异与最终回归都会失真。
  const r = run('pnpm', ['-r', 'run', 'build'], { stdio: 'inherit' })
  if (r.status !== 0) log('警告：还原后重建失败，请手动执行 pnpm -r run build。')
}

function build() {
  const r = run('pnpm', ['-r', 'run', 'build'], { stdio: 'inherit' })
  if (r.status !== 0) throw new Error('构建失败')
}

function firstFailureLine(output) {
  const lines = `${output.stdout ?? ''}\n${output.stderr ?? ''}`.split('\n')
  return (
    lines.find((l) => /AssertionError|expected|FAIL|×/.test(l))?.trim()?.slice(0, 140) ??
    '（见上方原始输出）'
  )
}

function countPassed(output) {
  const m = /Tests\s+(\d+)\s+passed/.exec(`${output.stdout ?? ''}\n${output.stderr ?? ''}`)
  return m ? Number(m[1]) : null
}

process.on('SIGINT', () => {
  if (originals.size) restoreAndRebuild()
  log('\n已中断，源码已还原并重建。')
  process.exit(130)
})
process.on('exit', () => {
  if (originals.size) restoreSource()
})

try {
  assertCleanTree()
  snapshot()

  log('=== 基线：全量构建 + 全量测试 ===')
  build()
  const baseline = run('pnpm', ['exec', 'vitest', 'run'], { encoding: 'utf8' })
  const baselinePassed = countPassed({ stdout: baseline.stdout, stderr: baseline.stderr })
  if (baseline.status !== 0 || baselinePassed === null) {
    throw new Error('基线测试未通过，请先保证 pnpm test 全绿。')
  }
  log(`基线通过：${baselinePassed} tests passed\n`)

  const results = []
  for (const m of MUTATIONS) {
    log(`\n############################################################`)
    log(`## 变异: ${m.name}`)
    log(`## 文件: ${m.file}`)
    log(`## 目标: ${m.testFile} :: ${m.testName}`)
    log(`############################################################`)
    try {
      mutate(m.file, m.find, m.replace)
      build()
      const t = run(
        'pnpm',
        ['exec', 'vitest', 'run', m.testFile, '-t', m.testName],
        { encoding: 'utf8' },
      )
      const combined = `${t.stdout ?? ''}\n${t.stderr ?? ''}`
      const fakeRed = combined.includes('No test files found')
      const killed = t.status !== 0 && !fakeRed
      results.push({
        name: m.name,
        killed,
        detail: fakeRed
          ? '假红：No test files found（用例名可能已变更）'
          : killed
            ? firstFailureLine({ stdout: t.stdout, stderr: t.stderr })
            : '变异存活：目标测试仍然通过！',
      })
      log(killed ? `→ 被杀死：${results.at(-1).detail}` : `→ ${results.at(-1).detail}`)
    } finally {
      restoreAndRebuild()
    }
  }

  log('\n=== 还原后全量回归 ===')
  const final = run('pnpm', ['exec', 'vitest', 'run'], { encoding: 'utf8' })
  const finalPassed = countPassed({ stdout: final.stdout, stderr: final.stderr })
  if (final.status === 0) process.stdout.write(final.stdout)

  log('\n================ 变异测试汇总 ================')
  for (const r of results) log(`${r.killed ? '✓ 杀死' : '✗ 存活'}  ${r.name}\n         ${r.detail}`)
  const allKilled = results.every((r) => r.killed)
  const regressionOk = final.status === 0 && finalPassed === baselinePassed
  log(`\n基线 ${baselinePassed} → 回归 ${finalPassed}（${regressionOk ? '一致' : '不一致'}）`)

  if (!allKilled || !regressionOk) {
    log('\n结论：存在变异存活或回归不一致，见上表。')
    process.exitCode = 1
  } else {
    log(`\n结论：${results.length} 个变异全部被测试杀死，回归 ${finalPassed} 全绿。`)
  }
} catch (error) {
  if (originals.size) restoreAndRebuild()
  log(`\n变异脚本失败，源码已还原：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
