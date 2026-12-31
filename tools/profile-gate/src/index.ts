/**
 * 阶段二 2.4（部署期强校验，D-1）：生产 profile 装配门禁。
 *
 * 为什么需要它：`rejectDevelopmentCaller`（boss-agent-context-plugin）与
 * `allowedSources: ['trusted-entry']`（boss-agent-policy-plugin）都是**可选配置**——
 * 生产 profile 漏配即默认放行开发身份。本模块把"生产环境出现开发身份即拒绝"
 * 从"插件有开关"升级为"装配门禁可验证"：
 *
 *   ① cordis.patch.yml 规则（PG-*）：开发身份注入项与两道开关的显式性；
 *   ② 部署 env 规则（PE-*）：调试/管理面开关与开发占位凭证。
 *
 * cordis.yml 允许 `!!js` 标签（标准 YAML 解析器会被卡住），故本检查按
 * 键名扫描 + `- id:` 条目切分，不依赖 YAML 解析——规则刻意保持窄而硬。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface ProfileViolation {
  /** 稳定规则码（测试与部署门禁引用）。 */
  rule: string
  message: string
  /** 违规位置（行号，从 1 开始；无法定位时省略）。 */
  line?: number
}

export interface ProfileCheckResult {
  ok: boolean
  violations: ProfileViolation[]
}

/** 条目区间：cordis.patch.yml 的 insert 列表项（以 `- id:` 开头）。 */
interface EntrySpan {
  id: string
  startLine: number
  text: string
}

function splitEntries(content: string): EntrySpan[] {
  const lines = content.split('\n')
  const spans: EntrySpan[] = []
  let current: { id: string; startLine: number; lines: string[] } | null = null
  const flush = () => {
    if (current) {
      spans.push({ id: current.id, startLine: current.startLine, text: current.lines.join('\n') })
      current = null
    }
  }
  lines.forEach((line, idx) => {
    const m = /^\s*-\s+id:\s*(\S+)\s*$/.exec(line)
    if (m) {
      flush()
      current = { id: m[1]!, startLine: idx + 1, lines: [line] }
    } else if (current) {
      current.lines.push(line)
    }
  })
  flush()
  return spans
}

function lineOf(content: string, needle: string): number | undefined {
  const idx = content.split('\n').findIndex((l) => l.includes(needle))
  return idx >= 0 ? idx + 1 : undefined
}

const DEV_VALUE_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /dev-mock-key/, label: 'dev-mock-key 占位凭证' },
  { pattern: /dev-workbench-jwt-secret/, label: 'dev-workbench-jwt-secret 开发密钥' },
  { pattern: /REPLACE_WITH_[A-Z0-9_]+/, label: '未替换的占位符（REPLACE_WITH_*）' },
]

/** cordis.patch.yml 规则（PG-1..PG-3）。 */
export function checkCordisPatch(content: string, fileLabel = 'cordis.patch.yml'): ProfileViolation[] {
  const violations: ProfileViolation[] = []

  // PG-1：任何位置出现 developmentCaller ——生产 profile 禁止开发身份注入。
  // （rejectDevelopmentCaller 键名本身含 developmentCaller 子串，须排除。）
  content.split('\n').forEach((line, idx) => {
    if (/^\s*developmentCaller\s*:/.test(line)) {
      violations.push({
        rule: 'PG-1',
        message: `${fileLabel}: 出现 developmentCaller 开发身份注入配置（生产环境出现开发身份必须拒绝）`,
        line: idx + 1,
      })
    }
  })

  const entries = splitEntries(content)

  // PG-2：boss-agent-context-plugin 必须显式 rejectDevelopmentCaller: true。
  // 没有它就是"漏配默认放行"——开关存在不等于门禁生效。
  const contextEntry = entries.find((e) => e.id === 'boss-agent-context-plugin')
  if (contextEntry) {
    if (!/rejectDevelopmentCaller:\s*true/.test(contextEntry.text)) {
      violations.push({
        rule: 'PG-2',
        message: `${fileLabel}: boss-agent-context-plugin 缺少 rejectDevelopmentCaller: true（装配期强校验必须显式开启，漏配即默认放行开发身份）`,
        line: contextEntry.startLine,
      })
    }
  }

  // PG-3：boss-agent-policy-plugin 必须显式 allowedSources 且恰为 ['trusted-entry']。
  // 缺省 allowedSources 是不限制（开发语义），生产必须钉死可信入口。
  // 列表解析：收集 allowedSources: 之后连续的 `- item` 行（也支持行内 [...] 形式）。
  const policyEntry = entries.find((e) => e.id === 'boss-agent-policy-plugin')
  if (policyEntry) {
    const lines = policyEntry.text.split('\n')
    const keyIdx = lines.findIndex((l) => /allowedSources\s*:/.test(l))
    let sources: string[] | null = null
    if (keyIdx >= 0) {
      const inline = /allowedSources\s*:\s*\[(.*)\]/.exec(lines[keyIdx]!)
      if (inline) {
        sources = inline[1]!.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter((s) => s.length > 0)
      } else {
        sources = []
        for (let i = keyIdx + 1; i < lines.length; i++) {
          const m = /^\s*-\s*(\S+)\s*$/.exec(lines[i]!)
          if (!m) break
          sources.push(m[1]!.replace(/^['"]|['"]$/g, ''))
        }
      }
    }
    if (sources === null || sources.length !== 1 || sources[0] !== 'trusted-entry') {
      violations.push({
        rule: 'PG-3',
        message: `${fileLabel}: boss-agent-policy-plugin 的 allowedSources 必须显式为 ['trusted-entry']（缺省不限制属开发语义，生产治理必须只信可信入口）`,
        line: policyEntry.startLine,
      })
    }
  }

  return violations
}

/** 部署 env 文件规则（PE-1..PE-4）。 */
export function checkEnvFile(content: string, fileLabel = '.env'): ProfileViolation[] {
  const violations: ProfileViolation[] = []
  content.split('\n').forEach((rawLine, idx) => {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) return
    const eq = line.indexOf('=')
    const key = eq > 0 ? line.slice(0, eq).trim() : line
    const value = eq > 0 ? line.slice(eq + 1).trim() : ''

    if (key === 'BOSS_AGENT_DEBUG_WORKFLOWS' && value === 'on') {
      violations.push({ rule: 'PE-1', message: `${fileLabel}: BOSS_AGENT_DEBUG_WORKFLOWS=on（调试路由仅允许 development，skeleton/production 不得开启）`, line: idx + 1 })
    }
    if (key === 'BOSS_AGENT_ADMIN_API' && value === 'on') {
      violations.push({ rule: 'PE-2', message: `${fileLabel}: BOSS_AGENT_ADMIN_API=on（管理面仅允许 development，skeleton/production 不得开启）`, line: idx + 1 })
    }
    if (key === 'BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS' && value === 'true') {
      violations.push({ rule: 'PE-3', message: `${fileLabel}: BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true（skeleton-acceptance 明令禁止开发占位凭证）`, line: idx + 1 })
    }
    for (const { pattern, label } of DEV_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        violations.push({ rule: 'PE-4', message: `${fileLabel}: ${key} 的值含 ${label}`, line: idx + 1 })
        break
      }
    }
  })
  return violations
}

/**
 * 检查一个生产 profile 目录：cordis.patch.yml（如存在）+ 可选的 env 文件。
 * 任一规则违规即 not ok；全部违规一次性返回（门禁报告需要完整清单）。
 */
export function checkProductionProfile(profileDir: string, envFile?: string): ProfileCheckResult {
  const violations: ProfileViolation[] = []
  let patchContent: string | null = null
  try {
    patchContent = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
  } catch {
    // 无 patch 文件：意味着没有 Boss Agent 插件装配——PG-2/PG-3 的两道开关必然缺失
  }
  if (patchContent !== null) {
    violations.push(...checkCordisPatch(patchContent, join(profileDir, 'cordis.patch.yml')))
  } else {
    violations.push({
      rule: 'PG-0',
      message: `${profileDir}: 缺少 cordis.patch.yml（生产 profile 必须显式装配 Boss Agent 插件并开启两道开关）`,
    })
  }
  if (envFile !== undefined) {
    violations.push(...checkEnvFile(readFileSync(envFile, 'utf8'), envFile))
  }
  return { ok: violations.length === 0, violations }
}
