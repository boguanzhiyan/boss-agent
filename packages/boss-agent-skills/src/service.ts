import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BossAgentStorage } from '@boss-agent/storage'
import { SkillError } from './errors.js'
import {
  collectPackageFiles,
  computeIntegrity,
  DEFAULT_SKILL_LIMITS,
  hashedFiles,
  type SkillFile,
  type SkillPackageLimits,
} from './integrity.js'
import {
  assertInstallableName,
  SKILL_NAME_PATTERN,
  SKILL_VERSION_PATTERN,
  type SkillManifest,
} from './manifest.js'
import { loadSkillPackage, packageFromFiles, type SkillPackage } from './package.js'

/**
 * 技能安装/激活/撤销服务（ADR-0009 §2.2、§2.4）。
 *
 * 包内容落 `storeRoot/<tenantId>/<skillId>/<version>/`，元数据落
 * `boss_agent_skills` / `boss_agent_skill_activations`，两者以内容哈希绑定。
 * 读取侧（activeContent）在每次读取时重算哈希并比对，任何不一致都返回
 * undefined——失败关闭，绝不返回半份内容或旧版本正文。
 *
 * 本包不依赖任何 @deepseek-ai/* 包；DSH 适配只在插件里。
 */

const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

export type SkillSource = 'builtin' | 'imported' | 'market'

interface SkillRow {
  tenant_id: string
  skill_id: string
  version: string
  name: string
  publisher: string
  source: string
  manifest_json: string
  content_sha256: string
  status: string
  installed_by: string
  installed_at: string
  revoked_at: string | null
}

interface ActivationRow {
  tenant_id: string
  name: string
  skill_id: string
  version: string
  enabled: number
  updated_by: string
  updated_at: string
}

export interface BuiltinSkillPackage {
  /** 包内全部文件（含根 `skill.json`），完整性由服务在播种时重算校验。 */
  readonly files: readonly SkillFile[]
}

export interface SkillServiceOptions {
  readonly storage: BossAgentStorage
  /** 包内容根目录；按租户分目录。 */
  readonly storeRoot: string
  readonly limits?: SkillPackageLimits
  readonly builtin?: readonly BuiltinSkillPackage[]
  readonly now?: () => string
}

export interface InstallSkillInput {
  readonly tenantId: string
  readonly sourceDir: string
  readonly source: Exclude<SkillSource, 'builtin'>
  readonly installedBy: string
  /** 调用主体当前具备的能力；缺任一声明能力即拒绝安装（§2.4）。 */
  readonly capabilities: readonly string[]
  /** 默认 true：安装成功后自动激活租户级版本（§2.5）。 */
  readonly activate?: boolean
}

export interface InstalledSkill {
  readonly skillId: string
  readonly name: string
  readonly version: string
  readonly contentSha256: string
  /** false = 同一版本同内容重装（幂等）。 */
  readonly installed: boolean
  readonly activated: boolean
}

export interface SkillVersionView {
  readonly skillId: string
  readonly version: string
  readonly name: string
  readonly publisher: string
  readonly source: SkillSource
  readonly status: 'installed' | 'revoked'
  readonly contentSha256: string
  readonly installedBy: string
  readonly installedAt: string
  readonly revokedAt: string | null
  readonly requires: readonly string[]
  /** 清单中的人读名称；旧数据缺失时回退技能标识。 */
  readonly displayName: string
  /** 清单中的用途说明，供管理列表直接展示，避免逐包 inspect。 */
  readonly description: string
  readonly tags: readonly string[]
  readonly specVersion?: string
}

export interface SkillActivationView {
  readonly name: string
  readonly skillId: string
  readonly version: string
  readonly enabled: boolean
  readonly updatedBy: string
  readonly updatedAt: string
}

export interface SkillSummary {
  readonly name: string
  readonly active: SkillActivationView | null
  readonly versions: readonly SkillVersionView[]
}

export interface SkillContent {
  readonly skillId: string
  readonly name: string
  readonly version: string
  readonly contentSha256: string
  /** `SKILL.md` 原文。 */
  readonly body: string
  readonly manifest: SkillManifest
}

export interface SkillInspection {
  readonly manifest: SkillManifest
  readonly contentSha256: string
  readonly files: readonly { readonly path: string; readonly bytes: number }[]
  /** 正文摘要（前 1200 字符），不返回连接配置或秘密。 */
  readonly excerpt: string
}

export interface RevokeSkillResult {
  readonly revokedVersions: readonly string[]
  readonly activationRemoved: boolean
}

export class SkillService {
  private readonly storage: BossAgentStorage
  private readonly storeRoot: string
  private readonly limits: SkillPackageLimits
  private readonly builtin: readonly BuiltinSkillPackage[]
  private readonly now: () => string
  private readonly seeded = new Set<string>()

  constructor(options: SkillServiceOptions) {
    this.storage = options.storage
    this.storeRoot = options.storeRoot
    this.limits = options.limits ?? DEFAULT_SKILL_LIMITS
    this.builtin = options.builtin ?? []
    this.now = options.now ?? (() => new Date().toISOString())
  }

  /** 内置包播种（§2.2）：仅当 `(tenant, skillId, version)` 不存在时写入。 */
  seedBuiltin(tenantId: string): void {
    assertTenant(tenantId)
    if (this.builtin.length === 0 || this.seeded.has(tenantId)) return
    for (const builtin of this.builtin) {
      // packageFromFiles 每次都重算哈希：内置包内容与清单不一致是代码缺陷，
      // 必须在第一次使用就暴露，而不是等到读取侧失败关闭时才发现。
      const pkg = packageFromFiles(builtin.files)
      const manifest = pkg.manifest
      if (this.row(tenantId, manifest.skillId, manifest.version)) continue
      if (this.nameConflict(tenantId, manifest.name, manifest.skillId)) continue
      this.commitInstall(tenantId, pkg, 'builtin', 'system:builtin', [], true)
    }
    this.seeded.add(tenantId)
  }

  install(input: InstallSkillInput): InstalledSkill {
    const tenantId = assertTenant(input.tenantId)
    const pkg = loadSkillPackage(input.sourceDir, this.limits)
    return this.commitInstall(
      tenantId, pkg, input.source, input.installedBy,
      input.capabilities, input.activate !== false,
    )
  }

  list(tenantId: string): SkillSummary[] {
    const tenant = assertTenant(tenantId)
    const rows = this.storage.prepare<SkillRow>(
      'SELECT * FROM boss_agent_skills WHERE tenant_id=? ORDER BY name, installed_at, version',
    ).all(tenant)
    const activations = this.storage.prepare<ActivationRow>(
      'SELECT * FROM boss_agent_skill_activations WHERE tenant_id=?',
    ).all(tenant)
    const byName = new Map<string, SkillVersionView[]>()
    for (const row of rows) {
      const list = byName.get(row.name) ?? []
      list.push(versionView(row))
      byName.set(row.name, list)
    }
    return [...byName.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, versions]) => {
        const activation = activations.find((row) => row.name === name)
        return { name, active: activation ? activationView(activation) : null, versions }
      })
  }

  inspect(tenantId: string, name: string, version?: string): SkillInspection {
    const tenant = assertTenant(tenantId)
    if (!SKILL_NAME_PATTERN.test(name)) throw new SkillError('skill-name-invalid')
    const target = version ?? this.activation(tenant, name)?.version
    if (!target) throw new SkillError('skill-not-installed')
    if (!SKILL_VERSION_PATTERN.test(target)) throw new SkillError('skill-version-invalid')
    const row = this.rowsByName(tenant, name).find((item) => item.version === target)
    if (!row) throw new SkillError('skill-not-installed')
    const pkg = loadSkillPackage(this.storePath(tenant, row.skill_id, row.version), this.limits)
    return {
      manifest: pkg.manifest,
      contentSha256: pkg.integrity,
      files: pkg.files.map((file) => ({ path: file.path, bytes: file.bytes.byteLength })),
      excerpt: pkg.body.slice(0, 1200),
    }
  }

  enable(tenantId: string, name: string, actor: string): SkillActivationView {
    return this.setEnabled(tenantId, name, actor, true)
  }

  disable(tenantId: string, name: string, actor: string): SkillActivationView {
    return this.setEnabled(tenantId, name, actor, false)
  }

  /** 回滚：把激活指针移回指定已安装版本；不改变 enabled（§2.2）。 */
  rollback(tenantId: string, name: string, version: string, actor: string): SkillActivationView {
    const tenant = assertTenant(tenantId)
    if (!SKILL_NAME_PATTERN.test(name)) throw new SkillError('skill-name-invalid')
    if (!SKILL_VERSION_PATTERN.test(version)) throw new SkillError('skill-version-invalid')
    return this.storage.transaction((tx) => {
      const activation = this.activation(tenant, name)
      if (!activation) throw new SkillError('skill-activation-not-found')
      const target = this.row(tenant, activation.skill_id, version)
      if (!target || target.status !== 'installed') throw new SkillError('skill-version-not-installed')
      const at = this.now()
      tx.prepare(
        'UPDATE boss_agent_skill_activations SET version=?, updated_by=?, updated_at=? WHERE tenant_id=? AND name=?',
      ).run(version, actor, at, tenant, name)
      return { ...activationView(activation), version, updatedBy: actor, updatedAt: at }
    })
  }

  /** 撤销：该 skillId 全部版本置 revoked（终态），删除激活行并回收内容目录。 */
  revoke(tenantId: string, skillId: string, _actor: string): RevokeSkillResult {
    const tenant = assertTenant(tenantId)
    if (!SKILL_NAME_PATTERN.test(skillId)) throw new SkillError('skill-id-invalid')
    const result = this.storage.transaction((tx) => {
      const revoked = tx.prepare<{ version: string }>(
        "SELECT version FROM boss_agent_skills WHERE tenant_id=? AND skill_id=? AND status='installed'",
      ).all(tenant, skillId)
      if (revoked.length === 0) throw new SkillError('skill-not-installed')
      const at = this.now()
      tx.prepare(
        "UPDATE boss_agent_skills SET status='revoked', revoked_at=? WHERE tenant_id=? AND skill_id=? AND status='installed'",
      ).run(at, tenant, skillId)
      const removed = tx.prepare(
        'DELETE FROM boss_agent_skill_activations WHERE tenant_id=? AND skill_id=?',
      ).run(tenant, skillId)
      return {
        revokedVersions: revoked.map((row) => row.version),
        activationRemoved: removed.changes > 0,
      }
    })
    // 目录回收是尽力而为：读取侧已因激活行/状态缺失而失败关闭，删除失败不影响撤销语义。
    if (TENANT_PATTERN.test(tenant) && SKILL_NAME_PATTERN.test(skillId)) {
      rmSync(join(this.storeRoot, tenant, skillId), { recursive: true, force: true })
    }
    return result
  }

  /**
   * 读取当前激活版本的正文（提供方 get() 的唯一入口）。
   * 任何一步不满足即 undefined：无激活行 / 未启用 / 已撤销 / 目录缺失 /
   * 哈希不符 / 清单与记录不一致。绝不回退到旧版本或半份内容。
   */
  activeContent(tenantId: string, name: string): SkillContent | undefined {
    try {
      if (!TENANT_PATTERN.test(tenantId) || !SKILL_NAME_PATTERN.test(name)) return undefined
      const activation = this.activation(tenantId, name)
      if (!activation || activation.enabled !== 1) return undefined
      const row = this.row(tenantId, activation.skill_id, activation.version)
      if (!row || row.status !== 'installed' || row.name !== name) return undefined
      const pkg = loadSkillPackage(this.storePath(tenantId, row.skill_id, row.version), this.limits)
      if (pkg.integrity !== row.content_sha256) return undefined
      if (
        pkg.manifest.skillId !== row.skill_id
        || pkg.manifest.name !== name
        || pkg.manifest.version !== row.version
      ) return undefined
      return {
        skillId: row.skill_id,
        name,
        version: row.version,
        contentSha256: row.content_sha256,
        body: pkg.body,
        manifest: pkg.manifest,
      }
    } catch {
      return undefined
    }
  }

  private setEnabled(tenantId: string, name: string, actor: string, enabled: boolean): SkillActivationView {
    const tenant = assertTenant(tenantId)
    if (!SKILL_NAME_PATTERN.test(name)) throw new SkillError('skill-name-invalid')
    return this.storage.transaction((tx) => {
      const activation = this.activation(tenant, name)
      if (!activation) throw new SkillError('skill-activation-not-found')
      const target = this.row(tenant, activation.skill_id, activation.version)
      if (!target || target.status !== 'installed') throw new SkillError('skill-version-not-installed')
      const at = this.now()
      tx.prepare(
        'UPDATE boss_agent_skill_activations SET enabled=?, updated_by=?, updated_at=? WHERE tenant_id=? AND name=?',
      ).run(enabled ? 1 : 0, actor, at, tenant, name)
      return { ...activationView(activation), enabled, updatedBy: actor, updatedAt: at }
    })
  }

  private commitInstall(
    tenantId: string,
    pkg: SkillPackage,
    source: SkillSource,
    installedBy: string,
    capabilities: readonly string[],
    activate: boolean,
  ): InstalledSkill {
    const manifest = pkg.manifest
    assertTenant(tenantId)
    if (!TENANT_PATTERN.test(tenantId)) throw new SkillError('skill-tenant-invalid')
    assertInstallableName(manifest.name)

    const missing = (manifest.requires?.capabilities ?? []).find((item) => !capabilities.includes(item))
    if (missing !== undefined) throw new SkillError(`skill-capability-required:${missing}`)

    const existing = this.row(tenantId, manifest.skillId, manifest.version)
    if (existing) {
      if (existing.status === 'revoked') throw new SkillError('skill-version-revoked')
      if (existing.content_sha256 !== pkg.integrity) throw new SkillError('skill-version-conflict')
      const activated = activate && this.ensureActivation(tenantId, manifest, installedBy)
      return {
        skillId: manifest.skillId, name: manifest.name, version: manifest.version,
        contentSha256: pkg.integrity, installed: false, activated,
      }
    }
    if (this.nameConflict(tenantId, manifest.name, manifest.skillId)) {
      throw new SkillError('skill-name-conflict')
    }

    const dir = this.storePath(tenantId, manifest.skillId, manifest.version)
    writePackageFiles(dir, pkg.files)
    try {
      const written = collectPackageFiles(dir, this.limits)
      if (computeIntegrity(hashedFiles(written)) !== pkg.integrity) {
        throw new SkillError('skill-package-write-corrupt')
      }
      this.storage.transaction((tx) => {
        const again = this.row(tenantId, manifest.skillId, manifest.version)
        if (again) throw new SkillError('skill-version-conflict')
        if (this.nameConflict(tenantId, manifest.name, manifest.skillId)) {
          throw new SkillError('skill-name-conflict')
        }
        tx.prepare(
          `INSERT INTO boss_agent_skills
             (tenant_id, skill_id, version, name, publisher, source, manifest_json,
              content_sha256, status, installed_by, installed_at, revoked_at)
           VALUES (?,?,?,?,?,?,?,?,'installed',?,?,NULL)`,
        ).run(
          tenantId, manifest.skillId, manifest.version, manifest.name, manifest.publisher,
          source, JSON.stringify(manifest), pkg.integrity, installedBy, this.now(),
        )
        if (activate) this.upsertActivation(tx, tenantId, manifest, installedBy)
      })
    } catch (error) {
      // 数据库未记录即视为未安装：目录必须回收，避免留下无主内容。
      rmSync(dir, { recursive: true, force: true })
      throw error
    }

    return {
      skillId: manifest.skillId, name: manifest.name, version: manifest.version,
      contentSha256: pkg.integrity, installed: true, activated: activate,
    }
  }

  /** 同一版本重装：只在没有激活行时补建指针，绝不覆盖已有的启用/停用选择。 */
  private ensureActivation(tenantId: string, manifest: SkillManifest, actor: string): boolean {
    const activation = this.activation(tenantId, manifest.name)
    if (activation) return activation.skill_id === manifest.skillId && activation.enabled === 1
    this.storage.transaction((tx) => this.upsertActivation(tx, tenantId, manifest, actor))
    return true
  }

  private upsertActivation(
    tx: { prepare<T = unknown>(sql: string): { run(...params: unknown[]): unknown } },
    tenantId: string,
    manifest: SkillManifest,
    actor: string,
  ): void {
    tx.prepare(
      `INSERT INTO boss_agent_skill_activations (tenant_id, name, skill_id, version, enabled, updated_by, updated_at)
       VALUES (?,?,?,?,1,?,?)
       ON CONFLICT(tenant_id, name) DO UPDATE SET
         skill_id=excluded.skill_id, version=excluded.version, enabled=1,
         updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
    ).run(tenantId, manifest.name, manifest.skillId, manifest.version, actor, this.now())
  }

  private nameConflict(tenantId: string, name: string, skillId: string): boolean {
    const installed = this.storage.prepare<{ skill_id: string }>(
      "SELECT skill_id FROM boss_agent_skills WHERE tenant_id=? AND name=? AND skill_id<>? AND status='installed' LIMIT 1",
    ).get(tenantId, name, skillId)
    if (installed) return true
    const activation = this.activation(tenantId, name)
    return activation !== undefined && activation.skill_id !== skillId
  }

  private row(tenantId: string, skillId: string, version: string): SkillRow | undefined {
    return this.storage.prepare<SkillRow>(
      'SELECT * FROM boss_agent_skills WHERE tenant_id=? AND skill_id=? AND version=?',
    ).get(tenantId, skillId, version)
  }

  private rowsByName(tenantId: string, name: string): SkillRow[] {
    return this.storage.prepare<SkillRow>(
      'SELECT * FROM boss_agent_skills WHERE tenant_id=? AND name=? ORDER BY installed_at, version',
    ).all(tenantId, name)
  }

  private activation(tenantId: string, name: string): ActivationRow | undefined {
    return this.storage.prepare<ActivationRow>(
      'SELECT * FROM boss_agent_skill_activations WHERE tenant_id=? AND name=?',
    ).get(tenantId, name)
  }

  private storePath(tenantId: string, skillId: string, version: string): string {
    if (!TENANT_PATTERN.test(tenantId)) throw new SkillError('skill-tenant-invalid')
    if (!SKILL_NAME_PATTERN.test(skillId)) throw new SkillError('skill-id-invalid')
    if (!SKILL_VERSION_PATTERN.test(version)) throw new SkillError('skill-version-invalid')
    const dir = join(this.storeRoot, tenantId, skillId, version)
    // 只计算路径，不建目录：读取路径（activeContent）必须是无副作用的，
    // 目录不存在就是“包不可用”，不能被一次读取顺手创建成空包。
    return dir
  }
}

function assertTenant(tenantId: string): string {
  if (!TENANT_PATTERN.test(tenantId)) throw new SkillError('skill-tenant-invalid')
  return tenantId
}

function versionView(row: SkillRow): SkillVersionView {
  const manifest = manifestListMetadata(row.manifest_json)
  return {
    skillId: row.skill_id,
    version: row.version,
    name: row.name,
    publisher: row.publisher,
    source: row.source as SkillSource,
    status: row.status as 'installed' | 'revoked',
    contentSha256: row.content_sha256,
    installedBy: row.installed_by,
    installedAt: row.installed_at,
    revokedAt: row.revoked_at,
    requires: manifest.requires,
    displayName: manifest.displayName || row.name,
    description: manifest.description,
    tags: manifest.tags,
    ...(manifest.specVersion === undefined ? {} : { specVersion: manifest.specVersion }),
  }
}

function activationView(row: ActivationRow): SkillActivationView {
  return {
    name: row.name,
    skillId: row.skill_id,
    version: row.version,
    enabled: row.enabled === 1,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
}

function manifestListMetadata(manifestJson: string): {
  readonly requires: readonly string[]
  readonly displayName: string
  readonly description: string
  readonly tags: readonly string[]
  readonly specVersion?: string
} {
  try {
    const manifest = JSON.parse(manifestJson) as {
      requires?: { capabilities?: unknown }
      displayName?: unknown
      description?: unknown
      tags?: unknown
      specVersion?: unknown
    }
    return {
      requires: Array.isArray(manifest.requires?.capabilities)
        ? manifest.requires.capabilities.filter((item): item is string => typeof item === 'string')
        : [],
      displayName: typeof manifest.displayName === 'string' ? manifest.displayName : '',
      description: typeof manifest.description === 'string' ? manifest.description : '',
      tags: Array.isArray(manifest.tags)
        ? manifest.tags.filter((item): item is string => typeof item === 'string')
        : [],
      ...(typeof manifest.specVersion === 'string' ? { specVersion: manifest.specVersion } : {}),
    }
  } catch {
    return { requires: [], displayName: '', description: '', tags: [] }
  }
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

/** 落盘只写校验过的文件集合：逐文件建目录 + 0600，不复制符号链接。 */
function writePackageFiles(dir: string, files: readonly SkillFile[]): void {
  rmSync(dir, { recursive: true, force: true })
  ensurePrivateDir(dir)
  for (const file of files) {
    const target = join(dir, ...file.path.split('/'))
    const parent = dirname(target)
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { recursive: true, mode: 0o700 })
    writeFileSync(target, file.bytes, { mode: 0o600 })
  }
}