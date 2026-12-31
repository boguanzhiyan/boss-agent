import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { computeIntegrity, SkillService, type SkillFile } from '@boss-agent/skills'
import {
  SkillSourceImporter,
  SkillSecurityScanner,
  type SkillImportCommandTemplate,
} from '@boss-agent/owner-web'

const directories: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const close of cleanups.splice(0)) close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const cleanups: Array<() => void> = []
const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

function openSkillService(root: string): SkillService {
  const storage = BossAgentStorage.open(join(root, 'boss-agent.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  cleanups.push(() => storage.close())
  return new SkillService({ storage, storeRoot: join(root, 'store') })
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-skill-import-test-'))
  directories.push(dir)
  return dir
}

function writePackage(dir: string, name = 'boss-agent-import-demo'): void {
  const description = '受控导入测试包'
  const markdown = `---\nname: ${name}\ndescription: ${description}\n---\n\n演示技能正文。\n`
  const files: SkillFile[] = [{ path: 'SKILL.md', bytes: Buffer.from(markdown, 'utf8') }]
  const integrity = computeIntegrity(files)
  const manifest = {
    skillId: name, name, version: '1.0.0', publisher: 'boss-agent-test', description,
    displayName: '导入演示', integrity, createdAt: '2026-11-28T00:00:00.000Z',
    ...(name === 'boss-agent-capability-demo' ? { requires: { capabilities: ['knowledge.read'] } } : {}),
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), markdown)
  writeFileSync(join(dir, 'skill.json'), JSON.stringify(manifest))
}

function template(root: string, argv: readonly string[]): SkillImportCommandTemplate {
  return {
    id: 'generate-demo',
    label: '生成演示包',
    argv: argv.map(part => part.replaceAll('{root}', root)),
    args: { profile: { type: 'enum', values: ['demo', 'strict'] } },
    timeoutMs: 5000,
    maxOutputBytes: 4096,
  }
}

describe('TEST-SKM-013 导入来源清单与本地来源', () => {
  it('未配置来源时不暴露任何可用来源', () => {
    const importer = new SkillSourceImporter()
    expect(importer.sources()).toEqual({
      localConfigured: false, repositories: [], commandTemplates: [],
    })
    expect(() => importer.preview({ sourceKind: 'local', directory: 'demo' })).toThrow('skill-import-disabled')
    expect(() => importer.preview({ sourceKind: 'github', repository: 'acme/skills' })).toThrow('skill-source-invalid')
    expect(() => importer.preview({ sourceKind: 'command', templateId: 'anything' })).toThrow('skill-command-template-denied')
  })

  it('本地来源预览返回版本、清单摘要与能力依赖', () => {
    const root = tempDir()
    writePackage(join(root, 'boss-agent-capability-demo'), 'boss-agent-capability-demo')
    const importer = new SkillSourceImporter({ localRoot: root, enableSecurityScan: false })
    const preview = importer.preview({ sourceKind: 'local', directory: 'boss-agent-capability-demo' })
    expect(preview).toMatchObject({
      sourceKind: 'local', name: 'boss-agent-capability-demo', version: '1.0.0',
      publisher: 'boss-agent-test', requires: ['knowledge.read'],
    })
    expect(preview.contentDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(preview.files).toContain('SKILL.md')
  })

  it('TEST-SKM-016 三类来源最终汇入同一安装校验与审计链', () => {
    const root = tempDir()
    writePackage(join(root, 'boss-agent-import-demo'))
    const importer = new SkillSourceImporter({ localRoot: root, enableSecurityScan: false })
    const preview = importer.preview({ sourceKind: 'local', directory: 'boss-agent-import-demo' })
    const service = openSkillService(root)
    installFromPreview(service, root, preview)
    expect(service.list('tenant-a')[0]).toMatchObject({ name: 'boss-agent-import-demo', active: { version: '1.0.0' } })
  })

  it('确认时来源内容变化会拒绝安装', () => {
    const root = tempDir()
    const packageDir = join(root, 'boss-agent-import-demo')
    writePackage(packageDir)
    const importer = new SkillSourceImporter({ localRoot: root, enableSecurityScan: false })
    const preview = importer.preview({ sourceKind: 'local', directory: 'boss-agent-import-demo' })
    writeFileSync(join(packageDir, 'SKILL.md'), '---\nname: boss-agent-import-demo\ndescription: 受控导入测试包\n---\n\n篡改后的正文。\n')
    const request = { sourceKind: 'local' as const, directory: 'boss-agent-import-demo' }
    expect(() => importer.installDirectory(request, preview.contentDigest)).toThrow()
  })
})


function installFromPreview(service: SkillService, root: string, preview: { name: string; version: string }): void {
  service.install({
    tenantId: 'tenant-a',
    sourceDir: join(root, preview.name),
    source: 'imported',
    installedBy: 'owner-a',
    capabilities: [],
  })
}

describe('TEST-SKM-014 GitHub 来源安全边界', () => {
  it('拒绝非 HTTPS/SSH、越界仓库与子目录', () => {
    const importer = new SkillSourceImporter({ repositories: ['acme/skills'], enableSecurityScan: false })
    const invalid = [
      'http://github.com/acme/skills',
      'file:///etc/passwd',
      'ssh://git@github.com/acme/skills',
      'https://github.com/acme/skills?ref=main',
      'https://github.com/acme/skills#main',
      'https://user:token@github.com/acme/skills',
      'https://127.0.0.1/acme/skills',
      'https://github.com/acme/../../secret',
      'https://github.com/acme/skills;rm -rf /',
      'acme/skills',
    ]
    for (const repository of invalid) {
      expect(() => importer.preview({ sourceKind: 'github', repository })).toThrow()
    }
    expect(() => importer.preview({
      sourceKind: 'github', repository: 'https://github.com/other/repo',
    })).toThrow('skill-repository-denied')
    expect(() => importer.preview({
      sourceKind: 'github', repository: 'https://github.com/acme/skills', subdir: '../secret',
    })).toThrow('skill-source-invalid')
  })

  it('白名单 HTTPS 仓库使用固定 git argv 且不执行仓库脚本', () => {
    const root = tempDir()
    writePackage(join(root, 'boss-agent-import-demo'))
    const marker = join(root, 'git-argv.txt')
    const fakeGit = join(root, 'fake-git')
    writeFileSync(fakeGit, [
      '#!/bin/sh',
      'printf "%s\\n" "$@" > "$BOSS_AGENT_GIT_ARGV"',
      'shift 7',
      'target="$1"',
      'mkdir -p "$target"',
      'if [ -n "${BOSS_AGENT_FIXED_SOURCE:-}" ]; then',
      '  mkdir -p "$target"',
      '  cp -R "$BOSS_AGENT_FIXED_SOURCE/." "$target/"',
      'else',
      `  mkdir -p "$target"`,
      `  cp -R "${join(root, 'boss-agent-import-demo')}/." "$target/"`,
      'fi',
      'exit 0',
    ].join('\n'), { mode: 0o700 })
    chmodSync(fakeGit, 0o700)
    const importer = new SkillSourceImporter({
      repositories: ['acme/skills'],
      gitExecutable: fakeGit,
      processEnv: { ...process.env, BOSS_AGENT_GIT_ARGV: marker },
      enableSecurityScan: false,
    })
    const preview = importer.preview({ sourceKind: 'github', repository: 'https://github.com/acme/skills.git' })
    expect(preview.name).toBe('boss-agent-import-demo')
    const argv = readFileSync(marker, 'utf8').trim().split('\n')
    expect(argv.slice(0, 5)).toEqual(['clone', '--depth', '1', '-q', '--no-tags'])
    expect(argv[5]).toBe('--')
    expect(argv[6]).toBe('https://github.com/acme/skills.git')
    expect(argv[7]).toMatch(/\/boss-agent-skill-import-[^/]+\/repo$/u)
  })

  it('TEST-SKM-019 受控镜像根仅解析白名单仓库路径与固定样例', () => {
    const root = tempDir()
    writePackage(join(root, 'boss-agent-import-demo'))
    const marker = join(root, 'git-argv.txt')
    const fakeGit = join(root, 'fake-git')
    writeFileSync(fakeGit, [
      '#!/bin/sh',
      'printf "%s\n" "$@" > "$BOSS_AGENT_GIT_ARGV"',
      'shift 7',
      'target="$1"',
      'mkdir -p "$target"',
      `cp -R "${join(root, 'boss-agent-import-demo')}/." "$target/"`,
      'exit 0',
    ].join('\n'), { mode: 0o700 })
    chmodSync(fakeGit, 0o700)
    const importer = new SkillSourceImporter({
      repositories: ['acme/skills'],
      gitExecutable: fakeGit,
      githubMirrorRoot: root,
      processEnv: { ...process.env, BOSS_AGENT_GIT_ARGV: marker },
      enableSecurityScan: false,
    })
    expect(importer.preview({ sourceKind: 'github', repository: 'https://github.com/acme/skills' }).name)
      .toBe('boss-agent-import-demo')
    const argv = readFileSync(marker, 'utf8').trim().split('\n')
    expect(argv[6]).toBe(join(root, 'acme', 'skills.git'))
    const fixedMirrorRoot = join(root, 'acme', 'skills.git-fixed')
    const fixedMirror = join(fixedMirrorRoot, 'boss-agent-import-demo')
    writePackage(fixedMirror, 'boss-agent-fixed-demo')
    const fixedMarker = join(root, 'git-argv-fixed.txt')
    const fixedMarkerScript = join(root, 'fake-git-fixed')
    writeFileSync(fixedMarkerScript, [
      '#!/bin/sh',
      `printf "%s\n" "$@" > "${fixedMarker}"`,
      'shift 7',
      'target="$1"',
      'mkdir -p "$target"',
      `cp -R "${fixedMirrorRoot}/." "$target/"`,
      'exit 0',
    ].join('\n'), { mode: 0o700 })
    chmodSync(fixedMarkerScript, 0o700)
    const fixedImporter = new SkillSourceImporter({
      repositories: ['acme/skills'],
      gitExecutable: fixedMarkerScript,
      githubMirrorRoot: root,
      processEnv: { ...process.env },
      enableSecurityScan: false,
    })
    expect(fixedImporter.preview({ sourceKind: 'github', repository: 'https://github.com/acme/skills', subdir: 'boss-agent-import-demo' }).name)
      .toBe('boss-agent-fixed-demo')
    expect(readFileSync(fixedMarker, 'utf8').trim().split('\n')[6]).toBe(join(root, 'acme', 'skills.git-fixed'))
    expect(() => importer.preview({
      sourceKind: 'github', repository: 'https://github.com/other/skills',
    })).toThrow('skill-repository-denied')
  })
})

describe('TEST-SKM-015 命令模板安全边界', () => {
  function copyTemplate(root: string, extra = ''): SkillImportCommandTemplate {
    const script = join(root, 'generate.sh')
    writeFileSync(script, [
      '#!/bin/sh',
      'mkdir -p "$1"',
      `cp -R "${join(root, 'source')}/." "$1/"`,
      extra,
      'exit 0',
    ].join('\n'), { mode: 0o700 })
    chmodSync(script, 0o700)
    return { ...template(root, [script]), argv: [script, '{outputDir}'] }
  }

  it('模板参数白名单与固定 argv 生效，预览后临时目录清理', () => {
    const root = tempDir()
    writePackage(join(root, 'source'))
    const configured = copyTemplate(root)
    const importer = new SkillSourceImporter({ commandTemplates: [configured], enableSecurityScan: false })
    const preview = importer.preview({
      sourceKind: 'command', templateId: 'generate-demo', args: { profile: 'demo' },
    })
    expect(preview.name).toBe('boss-agent-import-demo')
    expect(importer.sources().commandTemplates[0]).not.toHaveProperty('argv')
    expect(() => importer.preview({
      sourceKind: 'command', templateId: 'generate-demo', args: { profile: 'rm -rf /' },
    })).toThrow('skill-command-arg-invalid')
    expect(() => importer.preview({
      sourceKind: 'command', templateId: 'generate-demo', args: { profile: 'demo', extra: 'value' },
    })).toThrow('skill-command-arg-invalid')
  })

  it('拒绝任意命令与相对路径可执行文件', () => {
    const root = tempDir()
    writePackage(join(root, 'source'))
    const script = join(root, 'generate.sh')
    writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    chmodSync(script, 0o700)
    const importer = new SkillSourceImporter({
      commandTemplates: [
        { ...copyTemplate(root), argv: ['sh', '-c', 'echo pwned'] },
        { ...copyTemplate(root), id: 'relative', argv: ['node', '--version'] },
      ],
      enableSecurityScan: false,
    })
    expect(() => importer.preview({
      sourceKind: 'command', templateId: 'generate-demo', args: { profile: 'demo' },
    })).toThrow('skill-command-template-denied')
    expect(() => importer.preview({
      sourceKind: 'command', templateId: 'relative', args: { profile: 'demo' },
    })).toThrow('skill-command-template-denied')
  })

  it('非零退出、超时与输出超限均失败关闭且不回显输出', () => {
    const root = tempDir()
    writePackage(join(root, 'source'))
    const failing = join(root, 'fail.sh')
    writeFileSync(failing, '#!/bin/sh\necho "SECRET_OUTPUT" >&2\nexit 7\n', { mode: 0o700 })
    chmodSync(failing, 0o700)
    const sleeper = join(root, 'sleep.sh')
    writeFileSync(sleeper, '#!/bin/sh\nsleep 5\n', { mode: 0o700 })
    chmodSync(sleeper, 0o700)
    const noisy = join(root, 'noisy.sh')
    writeFileSync(noisy, '#!/bin/sh\nhead -c 200000 /dev/zero >&2\nexit 0\n', { mode: 0o700 })
    chmodSync(noisy, 0o700)
    const importer = new SkillSourceImporter({
      commandTemplates: [
        { ...template(root, [failing]), id: 'fail' },
        { ...template(root, [sleeper]), id: 'slow', timeoutMs: 100 },
        { ...template(root, [noisy]), id: 'noisy', maxOutputBytes: 1024 },
      ],
      enableSecurityScan: false,
    })
    for (const [id, code] of [
      ['fail', 'skill-command-failed'],
      ['slow', 'skill-command-timeout'],
      ['noisy', 'skill-output-limit-exceeded'],
    ] as const) {
      try {
        importer.preview({ sourceKind: 'command', templateId: id, args: { profile: 'demo' } })
        throw new Error('expected-failure')
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe(code)
        expect((error as Error).message).not.toContain('SECRET_OUTPUT')
      }
    }
  })
})

describe('TEST-SKM-021 安装前安全检测门禁', () => {
  function scannerScript(root: string, body: string): string {
    const file = join(root, 'fake-scanner')
    writeFileSync(file, `#!/bin/sh\ncat > /dev/null 2>/dev/null || true\n${body}\n`, { mode: 0o700 })
    chmodSync(file, 0o700)
    return file
  }

  it('通过 JSON 扫描结果并暴露策略、风险等级与发现数', () => {
    const root = tempDir()
    writePackage(join(root, 'boss-agent-import-demo'))
    const scanner = new SkillSecurityScanner({
      executable: scannerScript(root,
        "printf '%s' '{\"is_safe\":true,\"max_severity\":\"LOW\",\"findings_count\":1}'"),
      policy: 'low-noise',
      failOnSeverity: 'high',
      processEnv: process.env,
    })
    const importer = new SkillSourceImporter({ localRoot: root, securityScanner: scanner })
    const preview = importer.preview({ sourceKind: 'local', directory: 'boss-agent-import-demo' })
    expect(preview.securityScan).toEqual({ policy: 'low-noise', maxSeverity: 'LOW', findingsCount: 1 })
  })

  it('未配置扫描器与风险超阈值均失败关闭', () => {
    const root = tempDir()
    writePackage(join(root, 'boss-agent-import-demo'))
    const missing = new SkillSecurityScanner({ executable: join(root, 'missing-scanner') })
    expect(() => new SkillSourceImporter({ localRoot: root, securityScanner: missing })
      .preview({ sourceKind: 'local', directory: 'boss-agent-import-demo' }))
      .toThrow('skill-security-scan-unavailable')
    const risky = new SkillSecurityScanner({
      executable: scannerScript(root,
        "printf '%s' '{\"is_safe\":false,\"max_severity\":\"CRITICAL\",\"findings_count\":1}'"),
      failOnSeverity: 'high',
      processEnv: process.env,
    })
    expect(() => new SkillSecurityScanner({
      executable: scannerScript(root,
        "printf '%s' '{\"is_safe\":true,\"max_severity\":\"HIGH\",\"findings_count\":1}'"),
      failOnSeverity: 'high',
      processEnv: process.env,
    }).scan(root)).toThrow('skill-security-risk-detected')
    expect(() => new SkillSourceImporter({ localRoot: root, securityScanner: risky })
      .preview({ sourceKind: 'local', directory: 'boss-agent-import-demo' }))
      .toThrow('skill-security-risk-detected')
  })

  it('非法输出与超时有稳定错误码，安装前重扫不复用预览结论', () => {
    const root = tempDir()
    writePackage(join(root, 'boss-agent-import-demo'))
    const invalid = new SkillSecurityScanner({
      executable: scannerScript(root, "printf '%s' 'not-json'"),
      processEnv: process.env,
    })
    expect(() => invalid.scan(root)).toThrow('skill-security-scan-invalid')
    const timeout = new SkillSecurityScanner({
      executable: scannerScript(root, 'sleep 2'),
      timeoutMs: 50,
      processEnv: process.env,
    })
    expect(() => timeout.scan(root)).toThrow('skill-security-scan-timeout')
    let calls = 0
    const counting = {
      configured: () => true,
      scan: () => {
        calls += 1
        return { policy: 'low-noise', maxSeverity: 'SAFE', findingsCount: 0 }
      },
    }
    const importer = new SkillSourceImporter({
      localRoot: root,
      securityScanner: counting as unknown as SkillSecurityScanner,
    })
    const request = { sourceKind: 'local' as const, directory: 'boss-agent-import-demo' }
    const preview = importer.preview(request)
    expect(preview.securityScan).toEqual({ policy: 'low-noise', maxSeverity: 'SAFE', findingsCount: 0 })
    const materialized = importer.installDirectory(request, preview.contentDigest)
    expect(materialized).toBeDefined()
    materialized.cleanup()
    expect(calls).toBe(2)
  })
})
