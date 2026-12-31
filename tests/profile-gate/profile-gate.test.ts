import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkCordisPatch,
  checkEnvFile,
  checkProductionProfile,
} from '@boss-agent/profile-gate'

/**
 * 阶段二 2.4（D-1）：生产 profile 装配门禁规则验收。
 * 规则码稳定（PG-1/2/3、PE-1..4），部署门禁按码引用；规则刻意窄而硬——
 * 生产模板全过、开发 profile 与各类违规变体被精确拒绝。
 */
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const PROD_TEMPLATE = join(repoRoot, 'profiles/enterprise/profiles/boss-agent-production')
const DEV_PROFILE = join(repoRoot, 'profiles/development/profiles/boss-agent')

const VALID_PATCH = `- insert:
    - id: boss-agent-context-plugin
      name: ../../../../plugins/boss-agent-context-plugin/lib/index.js
      config:
        rejectDevelopmentCaller: true
    - id: boss-agent-policy-plugin
      name: ../../../../plugins/boss-agent-policy-plugin/lib/index.js
      config:
        allowedSources:
          - trusted-entry
    - id: boss-agent-audit-plugin
      name: ../../../../plugins/boss-agent-audit-plugin/lib/index.js
`

describe('profile-gate（2.4 装配门禁）', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('PG-1：developmentCaller 出现即拒绝（rejectDevelopmentCaller 键名不误伤）', () => {
    const bad = VALID_PATCH.replace(
      'rejectDevelopmentCaller: true',
      'rejectDevelopmentCaller: true\n        developmentCaller:\n          subject: dev-user\n          tenant: t-dev\n          permissions: [region:read]\n          source: development-config',
    )
    const violations = checkCordisPatch(bad)
    expect(violations.map((v) => v.rule)).toEqual(['PG-1'])
    expect(violations[0]!.message).toContain('developmentCaller')
    // rejectDevelopmentCaller: true 单独存在不构成违规
    expect(checkCordisPatch(VALID_PATCH)).toEqual([])
  })

  it('PG-2：缺 rejectDevelopmentCaller: true 拒绝（漏配默认放行即门禁失效）', () => {
    const bad = VALID_PATCH.replace('        rejectDevelopmentCaller: true\n', '')
    const violations = checkCordisPatch(bad)
    expect(violations.map((v) => v.rule)).toEqual(['PG-2'])
  })

  it('PG-3：allowedSources 缺失/放开/写错均拒绝；恰为 [trusted-entry] 通过', () => {
    // 缺失
    const missing = VALID_PATCH.replace('      config:\n        allowedSources:\n          - trusted-entry\n', '')
    expect(checkCordisPatch(missing).map((v) => v.rule)).toEqual(['PG-3'])
    // 放开（含 development-config）
    const loose = VALID_PATCH.replace('- trusted-entry', "- trusted-entry\n          - development-config")
    expect(checkCordisPatch(loose).map((v) => v.rule)).toEqual(['PG-3'])
    // 写错
    const wrong = VALID_PATCH.replace('- trusted-entry', '- development-config')
    expect(checkCordisPatch(wrong).map((v) => v.rule)).toEqual(['PG-3'])
  })

  it('PE-1..4：env 文件四类违规逐项拒绝；合规模板通过', () => {
    const bad = [
      'BOSS_AGENT_DEBUG_WORKFLOWS=on',
      'BOSS_AGENT_ADMIN_API=on',
      'BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true',
      'BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY=dev-mock-key',
      'BOSS_AGENT_WORKBENCH_JWT_KEYS={"k1":{"alg":"HS256","secret":"dev-workbench-jwt-secret-0123"}}',
      'BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY=REPLACE_WITH_REAL_KEY',
    ].join('\n')
    const violations = checkEnvFile(bad, 'prod.env')
    expect(violations.map((v) => v.rule)).toEqual(['PE-1', 'PE-2', 'PE-3', 'PE-4', 'PE-4', 'PE-4'])
    const ok = [
      'BOSS_AGENT_OPERATION_MODE=skeleton-acceptance',
      'BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY=real-key-123',
      '# BOSS_AGENT_DEBUG_WORKFLOWS=on（注释不算）',
    ].join('\n')
    expect(checkEnvFile(ok)).toEqual([])
  })

  it('生产模板（profiles/enterprise/profiles/boss-agent-production）通过全部规则', () => {
    const result = checkProductionProfile(PROD_TEMPLATE)
    expect(result.violations, JSON.stringify(result.violations, null, 2)).toEqual([])
    expect(result.ok).toBe(true)
  })

  it('开发 profile 按规则被拒绝（证明规则不是恒绿）', () => {
    const result = checkProductionProfile(DEV_PROFILE)
    expect(result.ok).toBe(false)
    const rules = result.violations.map((v) => v.rule)
    expect(rules).toContain('PG-1') // developmentCaller
    expect(rules).toContain('PG-2') // 无 rejectDevelopmentCaller
    expect(rules).toContain('PG-3') // 无 allowedSources
  })

  it('PG-0：目录缺 cordis.patch.yml 拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-empty-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'README.md'), 'empty', 'utf8')
    const result = checkProductionProfile(dir)
    expect(result.ok).toBe(false)
    expect(result.violations.map((v) => v.rule)).toEqual(['PG-0'])
  })

  it('PG-0+env：模板目录 + 合规 env 全过（checkProductionProfile 组合）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-ok-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'cordis.patch.yml'), VALID_PATCH, 'utf8')
    const env = join(dir, 'prod.env')
    writeFileSync(env, 'BOSS_AGENT_OPERATION_MODE=skeleton-acceptance\nBOSS_AGENT_CONNECTOR_INVENTORY_API_KEY=real\n', 'utf8')
    const result = checkProductionProfile(dir, env)
    expect(result.ok).toBe(true)
  })
})
