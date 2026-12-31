import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  computeIntegrity,
  SkillService,
  validateManifest,
  type SkillFile,
} from '@boss-agent/skills'
import { BUILTIN_SKILL_PACKAGES, ONTOLOGY_GENERATION_SPEC_VERSION } from '@boss-agent/owner-web'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-skills-'))
  dirs.push(dir)
  return dir
}

function openService(options: { builtin?: typeof BUILTIN_SKILL_PACKAGES } = {}): {
  storage: BossAgentStorage
  service: SkillService
  root: string
} {
  const root = tempDir()
  const storage = BossAgentStorage.open(join(root, 'boss-agent.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const service = new SkillService({
    storage,
    storeRoot: join(root, 'store'),
    ...(options.builtin ? { builtin: options.builtin } : {}),
  })
  return { storage, service, root }
}

interface PackageOptions {
  skillId?: string
  name?: string
  version?: string
  description?: string
  body?: string
  requires?: string[]
  assets?: Record<string, string>
}

/** 在磁盘上生成一个契约完整的技能包目录。 */
function writePackage(dir: string, options: PackageOptions = {}): { integrity: string; body: string } {
  const name = options.name ?? options.skillId ?? 'boss-agent-demo-skill'
  const description = options.description ?? '演示技能说明'
  const body = options.body ?? 'Do the thing, with evidence.'
  const markdown = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
  const files: SkillFile[] = [
    { path: 'SKILL.md', bytes: Buffer.from(markdown, 'utf8') },
    ...Object.entries(options.assets ?? {}).map(([path, text]) => ({
      path,
      bytes: Buffer.from(text, 'utf8'),
    })),
  ]
  const integrity = computeIntegrity(files)
  const manifest = {
    skillId: options.skillId ?? name,
    name,
    version: options.version ?? '1.0.0',
    publisher: 'boss-agent-test',
    description,
    integrity,
    createdAt: '2026-11-24T00:00:00.000Z',
    ...(options.requires ? { requires: { capabilities: options.requires } } : {}),
  }
  mkdirSync(dir, { recursive: true })
  for (const file of files) {
    const target = join(dir, ...file.path.split('/'))
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, file.bytes)
  }
  writeFileSync(join(dir, 'skill.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return { integrity, body: markdown }
}

describe('@boss-agent/skills 包格式与完整性', () => {
  it('拒绝未知字段与非法清单值', () => {
    const base = {
      skillId: 'boss-agent-x', name: 'boss-agent-x', version: '1.0.0', publisher: 'p',
      description: 'd', integrity: 'a'.repeat(64), createdAt: '2026-11-24T00:00:00.000Z',
    }
    expect(() => validateManifest({ ...base, extra: true })).toThrow('skill-manifest-invalid')
    expect(() => validateManifest({ ...base, version: '1.0' })).toThrow('skill-manifest-invalid')
    expect(() => validateManifest({ ...base, integrity: 'zz' })).toThrow('skill-manifest-invalid')
    expect(validateManifest(base).displayName).toBe('boss-agent-x')
  })

  it('完整性算法与文件顺序无关且可复现', () => {
    const files: SkillFile[] = [
      { path: 'SKILL.md', bytes: Buffer.from('a') },
      { path: 'assets/b.md', bytes: Buffer.from('bb') },
    ]
    expect(computeIntegrity(files)).toBe(computeIntegrity([...files].reverse()))
    expect(computeIntegrity(files)).toMatch(/^[0-9a-f]{64}$/u)
    expect(computeIntegrity(files)).not.toBe(computeIntegrity([{ path: 'SKILL.md', bytes: Buffer.from('a') }]))
  })

  it('清单与 SKILL.md frontmatter 不一致时拒绝', () => {
    const { service, root } = openService()
    const dir = join(root, 'pkg')
    writePackage(dir)
    const json = JSON.parse(readFileSync(join(dir, 'skill.json'), 'utf8')) as {
      name: string
    }
    json.name = 'boss-agent-other'
    writeFileSync(join(dir, 'skill.json'), JSON.stringify(json))
    expect(() => service.install({
      tenantId: 'tenant-a', sourceDir: dir, source: 'imported', installedBy: 'owner', capabilities: [],
    })).toThrow('skill-name-mismatch')
  })
})

describe('@boss-agent/skills 安装、激活与撤销', () => {
  it('安装后默认激活，读取正文并可停用/启用', () => {
    const { service, root } = openService()
    const dir = join(root, 'pkg')
    const { body, integrity } = writePackage(dir)
    const installed = service.install({
      tenantId: 'tenant-a', sourceDir: dir, source: 'imported', installedBy: 'owner', capabilities: [],
    })
    expect(installed).toMatchObject({ installed: true, activated: true, contentSha256: integrity })
    expect(service.activeContent('tenant-a', 'boss-agent-demo-skill')?.body).toBe(body)

    service.disable('tenant-a', 'boss-agent-demo-skill', 'owner')
    expect(service.activeContent('tenant-a', 'boss-agent-demo-skill')).toBeUndefined()
    service.enable('tenant-a', 'boss-agent-demo-skill', 'owner')
    expect(service.activeContent('tenant-a', 'boss-agent-demo-skill')?.body).toBe(body)
  })

  it('升级移动激活指针，回滚移回旧版本', () => {
    const { service, root } = openService()
    const first = join(root, 'v1')
    const second = join(root, 'v2')
    writePackage(first, { version: '1.0.0', body: 'version one' })
    writePackage(second, { version: '2.0.0', body: 'version two' })
    service.install({ tenantId: 't', sourceDir: first, source: 'imported', installedBy: 'o', capabilities: [] })
    service.install({ tenantId: 't', sourceDir: second, source: 'imported', installedBy: 'o', capabilities: [] })
    expect(service.activeContent('t', 'boss-agent-demo-skill')?.version).toBe('2.0.0')

    const rolled = service.rollback('t', 'boss-agent-demo-skill', '1.0.0', 'o')
    expect(rolled.version).toBe('1.0.0')
    expect(service.activeContent('t', 'boss-agent-demo-skill')?.body).toContain('version one')
  })

  it('撤销即时生效并回收内容目录', () => {
    const { service, root } = openService()
    const dir = join(root, 'pkg')
    writePackage(dir)
    service.install({ tenantId: 't', sourceDir: dir, source: 'imported', installedBy: 'o', capabilities: [] })
    const result = service.revoke('t', 'boss-agent-demo-skill', 'o')
    expect(result).toEqual({ revokedVersions: ['1.0.0'], activationRemoved: true })
    expect(service.activeContent('t', 'boss-agent-demo-skill')).toBeUndefined()
    expect(service.list('t')[0]?.versions[0]?.status).toBe('revoked')
    // 终态不可复活：重新安装同版本被拒绝。
    expect(() => service.install({
      tenantId: 't', sourceDir: dir, source: 'imported', installedBy: 'o', capabilities: [],
    })).toThrow('skill-version-revoked')
  })

  it('缺能力拒绝安装并返回稳定错误码', () => {
    const { service, root } = openService()
    const dir = join(root, 'pkg')
    writePackage(dir, { requires: ['knowledge.search', 'not-in-this-deployment'] })
    expect(() => service.install({
      tenantId: 't', sourceDir: dir, source: 'imported', installedBy: 'o',
      capabilities: ['knowledge.search'],
    })).toThrow('skill-capability-required:not-in-this-deployment')
  })

  it('内容被篡改后读取失败关闭', () => {
    const { service, root } = openService()
    const dir = join(root, 'pkg')
    writePackage(dir)
    service.install({ tenantId: 't', sourceDir: dir, source: 'imported', installedBy: 'o', capabilities: [] })
    appendFileSync(join(root, 'store', 't', 'boss-agent-demo-skill', '1.0.0', 'SKILL.md'), '\nTampered.\n')
    expect(service.activeContent('t', 'boss-agent-demo-skill')).toBeUndefined()
  })

  it('拒绝符号链接与包目录缺失', () => {
    const { service, root } = openService()
    const dir = join(root, 'pkg')
    writePackage(dir)
    const outside = join(root, 'outside.md')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, join(dir, 'leak.md'))
    expect(() => service.install({
      tenantId: 't', sourceDir: dir, source: 'imported', installedBy: 'o', capabilities: [],
    })).toThrow('skill-package-symlink')
    expect(() => service.install({
      tenantId: 't', sourceDir: join(root, 'missing'), source: 'imported', installedBy: 'o', capabilities: [],
    })).toThrow('skill-package-not-found')
  })

  it('同名校验拒绝隐式顶替', () => {
    const { service, root } = openService()
    const first = join(root, 'a')
    const second = join(root, 'b')
    writePackage(first, { skillId: 'boss-agent-first', name: 'boss-agent-shared', version: '1.0.0' })
    writePackage(second, { skillId: 'boss-agent-second', name: 'boss-agent-shared', version: '1.0.0' })
    service.install({ tenantId: 't', sourceDir: first, source: 'imported', installedBy: 'o', capabilities: [] })
    expect(() => service.install({
      tenantId: 't', sourceDir: second, source: 'imported', installedBy: 'o', capabilities: [],
    })).toThrow('skill-name-conflict')
  })

  it('拒绝不带 boss-agent- 前缀的包名', () => {
    const { service, root } = openService()
    const dir = join(root, 'pkg')
    writePackage(dir, { name: 'demo-skill' })
    expect(() => service.install({
      tenantId: 't', sourceDir: dir, source: 'imported', installedBy: 'o', capabilities: [],
    })).toThrow('skill-name-prefix-required')
  })
})

describe('内置技能包', () => {
  it('播种幂等、自动激活且 specVersion 与引擎常量一致', () => {
    const { service } = openService({ builtin: BUILTIN_SKILL_PACKAGES })
    service.seedBuiltin('tenant-a')
    service.seedBuiltin('tenant-a')
    const list = service.list('tenant-a')
    expect(list).toHaveLength(5)
    const ontology = list.find(skill => skill.name === 'boss-agent-ontology-generation')
    expect(ontology?.active).toMatchObject({ version: '1.0.0', enabled: true })
    expect(ontology?.versions).toHaveLength(1)
    expect(ontology?.versions[0]?.source).toBe('builtin')
    expect(ontology?.versions[0]?.specVersion).toBe(ONTOLOGY_GENERATION_SPEC_VERSION)
    expect(ontology?.versions[0]).toMatchObject({
      displayName: '业务本体生成规范',
      description: expect.stringContaining('业务语义本体'),
      tags: ['ontology', 'integration'],
    })

    const content = service.activeContent('tenant-a', 'boss-agent-ontology-generation')
    expect(content?.body).toContain('# 业务本体生成规范')
    expect(content?.body).toContain('foreign_key')

    const officeSkills = [
      ['boss-agent-meeting-minutes', '# 会议纪要整理', '负责人'],
      ['boss-agent-weekly-report', '# 工作周报撰写', '统计口径'],
      ['boss-agent-business-email', '# 商务邮件写作', '不得声称已经发送'],
      ['boss-agent-document-brief', '# 文档解读与摘要', '原文未说明'],
    ] as const
    for (const [name, heading, constraint] of officeSkills) {
      const installed = list.find(skill => skill.name === name)
      expect(installed?.active).toMatchObject({ version: '1.0.0', enabled: true })
      expect(installed?.versions[0]?.source).toBe('builtin')
      const officeContent = service.activeContent('tenant-a', name)
      expect(officeContent?.body).toContain(heading)
      expect(officeContent?.body).toContain(constraint)
    }
  })

  it('内置包内容哈希与清单一致（黄金哈希）', () => {
    const { service } = openService({ builtin: BUILTIN_SKILL_PACKAGES })
    // seedBuiltin 内部用 packageFromFiles 重算哈希，不一致会直接抛错。
    expect(() => service.seedBuiltin('tenant-a')).not.toThrow()
  })
})