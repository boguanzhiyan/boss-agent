import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath, sep } from 'node:path'
import {
  collectPackageFiles,
  computeIntegrity,
  DEFAULT_SKILL_LIMITS,
  hashedFiles,
  loadSkillPackage,
  type SkillPackageLimits,
} from '@boss-agent/skills'

export interface SkillSecurityScan {
  readonly policy: string
  readonly maxSeverity: string
  readonly findingsCount: number
}

export interface SkillSecurityScannerOptions {
  readonly executable?: string
  readonly policy?: string
  readonly failOnSeverity?: 'critical' | 'high' | 'medium' | 'low' | 'info'
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly processEnv?: NodeJS.ProcessEnv
}

const SEVERITY_RANK: Record<string, number> = { SAFE: 0, INFO: 1, LOW: 2, MEDIUM: 3, HIGH: 4, CRITICAL: 5 }
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 180_000
const DEFAULT_SECURITY_MAX_OUTPUT_BYTES = 256 * 1024
const MAX_SECURITY_OUTPUT_BYTES = 1024 * 1024

function scanError(code: string): Error {
  return new Error(code)
}

export class SkillSecurityScanner {
  private readonly executable: string
  private readonly policy: string
  private readonly failOnSeverity: NonNullable<SkillSecurityScannerOptions['failOnSeverity']>
  private readonly timeoutMs: number
  private readonly maxOutputBytes: number
  private readonly processEnv: NodeJS.ProcessEnv

  constructor(options: SkillSecurityScannerOptions = {}) {
    this.executable = options.executable ?? ''
    this.policy = options.policy ?? 'low-noise'
    this.failOnSeverity = options.failOnSeverity ?? 'high'
    this.timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs !== undefined
      && options.timeoutMs > 0 && options.timeoutMs <= MAX_TIMEOUT_MS ? options.timeoutMs : DEFAULT_TIMEOUT_MS
    this.maxOutputBytes = Number.isSafeInteger(options.maxOutputBytes) && options.maxOutputBytes !== undefined
      && options.maxOutputBytes > 0 && options.maxOutputBytes <= MAX_SECURITY_OUTPUT_BYTES
      ? options.maxOutputBytes : DEFAULT_SECURITY_MAX_OUTPUT_BYTES
    this.processEnv = options.processEnv ?? process.env
  }

  configured(): boolean {
    return this.executable !== ''
  }

  scan(directory: string): SkillSecurityScan {
    if (!this.configured()) throw scanError('skill-security-scan-unavailable')
    const result = spawnSync(this.executable, [
      'scan', directory, '--policy', this.policy, '--format', 'json', '--compact',
      '--fail-on-severity', this.failOnSeverity,
    ], {
      shell: false,
      timeout: this.timeoutMs,
      maxBuffer: this.maxOutputBytes,
      windowsHide: true,
      encoding: 'buffer',
      env: {
        PATH: this.processEnv.PATH ?? '', HOME: this.processEnv.HOME ?? '/tmp', LANG: 'C.UTF-8',
      },
    })
    const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code
    if (errorCode === 'ENOENT' || errorCode === 'EACCES' || errorCode === 'EISDIR') {
      throw scanError('skill-security-scan-unavailable')
    }
    if (errorCode === 'ENOBUFS' || (result.stderr?.byteLength ?? 0) > this.maxOutputBytes) {
      throw scanError('skill-security-scan-output-limit-exceeded')
    }
    if (result.signal === 'SIGTERM' || errorCode === 'ETIMEDOUT') {
      throw scanError('skill-security-scan-timeout')
    }
    const stdout = (result.stdout ?? Buffer.alloc(0)).toString('utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw scanError('skill-security-scan-invalid')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw scanError('skill-security-scan-invalid')
    }
    const value = parsed as Record<string, unknown>
    const maxSeverity = typeof value['max_severity'] === 'string' ? value['max_severity'] : ''
    const findingsCount = value['findings_count']
    if (
      value['is_safe'] !== true || !/^[A-Z]+$/u.test(maxSeverity)
      || !Number.isSafeInteger(findingsCount) || (findingsCount as number) < 0
    ) {
      throw scanError('skill-security-risk-detected')
    }
    const observed = SEVERITY_RANK[maxSeverity] ?? -1
    const threshold = SEVERITY_RANK[this.failOnSeverity.toUpperCase()] ?? 4
    if (result.status !== 0 || observed < 0 || observed >= threshold) {
      throw scanError('skill-security-risk-detected')
    }
    return { policy: this.policy, maxSeverity, findingsCount: findingsCount as number }
  }
}

/**
 * 技能导入来源适配器（MULTI-SOURCE-PLAN §2.3）。
 *
 * 只负责把三类受控来源物化成临时技能包目录，预览清单摘要与内容摘要；
 * 清单/哈希/能力校验与安装仍由 SkillService.install 统一完成。
 * 本模块不执行仓库内脚本，不提供任意命令入口，不返回原始命令输出。
 */

export type SkillSourceKind = 'local' | 'github' | 'command'

export interface SkillImportCommandTemplate {
  readonly id: string
  readonly label: string
  readonly argv: readonly string[]
  readonly args: Readonly<Record<string, {
    readonly type: 'string' | 'enum'
    readonly pattern?: string
    readonly values?: readonly string[]
  }>>
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
}

export interface SkillImportOptions {
  readonly localRoot?: string
  readonly repositories?: readonly string[]
  readonly commandTemplates?: readonly SkillImportCommandTemplate[]
  readonly gitExecutable?: string
  /** 仅用于受控测试的本地仓库镜像根；未配置时按正常 HTTPS/SSH 克隆。 */
  readonly githubMirrorRoot?: string
  readonly limits?: SkillPackageLimits
  /** 仅用于受控测试探针注入；生产装配不设置。 */
  readonly processEnv?: NodeJS.ProcessEnv
  /** 安全管理门禁；生产装配必须注入，显式关闭仅限隔离测试。 */
  readonly securityScanner?: SkillSecurityScanner
  readonly enableSecurityScan?: boolean
}

export interface SkillImportRequest {
  readonly sourceKind: SkillSourceKind
  readonly directory?: string
  readonly repository?: string
  readonly subdir?: string
  readonly templateId?: string
  readonly args?: Readonly<Record<string, string>>
}

export interface SkillImportPreview {
  readonly sourceKind: SkillSourceKind
  readonly sourceLabel: string
  /** 稳定、可作为确认卡 resourceId 的来源快照指纹；导入时网关复核同一值。 */
  readonly requestFingerprint: string
  readonly name: string
  readonly version: string
  readonly publisher: string
  readonly description: string
  readonly requires: readonly string[]
  readonly files: readonly string[]
  readonly contentDigest: string
  readonly securityScan?: SkillSecurityScan
}

interface Materialized {
  readonly directory: string
  readonly sourceLabel: string
  readonly cleanup: () => void
}

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/u
const HTTPS_REPOSITORY_PATTERN = /^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/u
const SSH_REPOSITORY_PATTERN = /^[^@/\s]+@([A-Za-z0-9.-]+):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/u
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const MAX_REPOSITORY_LENGTH = 256
const MAX_SUBDIR_LENGTH = 256
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000
const MAX_COMMAND_TIMEOUT_MS = 120_000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const MAX_OUTPUT_BYTES = 256 * 1024

function sourceError(code: string): Error {
  return new Error(code)
}

function assertRelativeSegments(value: string, code: string): void {
  if (value.length === 0 || value.length > MAX_SUBDIR_LENGTH) throw sourceError(code)
  if (!value.split('/').every(segment => SEGMENT_PATTERN.test(segment))) throw sourceError(code)
}

/** 把预览/导入请求归一成稳定字符串，避免字段顺序不同绕过摘要绑定。 */
export function canonicalImportRequest(request: SkillImportRequest): string {
  const base: Record<string, unknown> = { sourceKind: request.sourceKind }
  if (request.sourceKind === 'local') base.directory = request.directory
  if (request.sourceKind === 'github') {
    base.repository = request.repository
    base.subdir = request.subdir ?? ''
  }
  if (request.sourceKind === 'command') {
    base.templateId = request.templateId
    base.args = Object.fromEntries(Object.entries(request.args ?? {}).sort(([a], [b]) => a.localeCompare(b)))
  }
  return JSON.stringify(base)
}

export class SkillSourceImporter {
  private readonly localRoot?: string
  private readonly repositories: ReadonlySet<string>
  private readonly templates: ReadonlyMap<string, SkillImportCommandTemplate>
  private readonly gitExecutable: string
  private readonly githubMirrorRoot?: string
  private readonly limits: SkillPackageLimits
  private readonly processEnv: NodeJS.ProcessEnv
  private readonly securityScanner?: SkillSecurityScanner

  constructor(options: SkillImportOptions = {}) {
    this.localRoot = options.localRoot
    this.repositories = new Set(options.repositories ?? [])
    this.templates = new Map((options.commandTemplates ?? []).map(template => [template.id, template]))
    this.gitExecutable = options.gitExecutable ?? 'git'
    this.githubMirrorRoot = options.githubMirrorRoot
    this.limits = options.limits ?? DEFAULT_SKILL_LIMITS
    this.processEnv = options.processEnv ?? process.env
    this.securityScanner = options.securityScanner ?? (options.enableSecurityScan === false
      ? undefined : new SkillSecurityScanner({ processEnv: this.processEnv }))
  }

  /** 只读来源清单；完整 argv、路径与 secret 不下发前端。 */
  sources(): {
    localConfigured: boolean
    repositories: readonly string[]
    commandTemplates: readonly { readonly id: string; readonly label: string; readonly args: SkillImportCommandTemplate['args'] }[]
  } {
    return {
      localConfigured: this.localRoot !== undefined && this.localRoot !== '',
      repositories: [...this.repositories],
      commandTemplates: [...this.templates.values()].map(({ id, label, args }) => ({ id, label, args })),
    }
  }

  /** 无摘要绑定时直接物化来源（仅内部兼容入口使用）。 */
  materializeForInstall(request: SkillImportRequest): Materialized {
    return this.materialize(request)
  }

  /** 安装前对已物化目录执行同一安全门禁，返回只读扫描摘要供审计。 */
  describeForInstall(materialized: Materialized, request: SkillImportRequest): SkillImportPreview {
    return this.describe(materialized, request)
  }

  /** 物化来源 → 读取清单摘要 → 立即清理临时目录；无任何安装写入。 */
  preview(request: SkillImportRequest): SkillImportPreview {
    const materialized = this.materialize(request)
    try {
      return this.describe(materialized, request)
    } finally {
      materialized.cleanup()
    }
  }

  /**
   * 安装前再次物化来源并复核摘要。摘要不一致时拒绝安装，要求重新预览。
   * 调用方必须在安装结束（成功或失败）后调用返回的 cleanup。
   */
  installDirectory(request: SkillImportRequest, previewDigest: string): Materialized {
    if (previewDigest.length === 0 || previewDigest.length > 512 || !/^[A-Za-z0-9:._/-]+$/u.test(previewDigest)) {
      throw sourceError('skill-preview-digest-invalid')
    }
    const materialized = this.materialize(request)
    try {
      const current = this.describe(materialized, request).contentDigest
      if (current !== previewDigest) throw sourceError('skill-preview-stale')
      return materialized
    } catch (error) {
      materialized.cleanup()
      throw error
    }
  }

  private materialize(request: SkillImportRequest): Materialized {
    if (request.sourceKind === 'local') return this.materializeLocal(request)
    if (request.sourceKind === 'github') return this.materializeGithub(request)
    if (request.sourceKind === 'command') return this.materializeCommand(request)
    throw sourceError('skill-source-invalid')
  }

  private materializeLocal(request: SkillImportRequest): Materialized {
    if (this.localRoot === undefined || this.localRoot === '') throw sourceError('skill-import-disabled')
    const directory = request.directory
    if (typeof directory !== 'string') throw sourceError('skill-directory-invalid')
    assertRelativeSegments(directory, 'skill-directory-invalid')
    const root = resolvePath(this.localRoot)
    const target = resolvePath(root, directory)
    if (target !== root && !target.startsWith(`${root}${sep}`)) throw sourceError('skill-directory-invalid')
    return { directory: target, sourceLabel: `本地目录 ${directory}`, cleanup: () => {} }
  }

  private materializeGithub(request: SkillImportRequest): Materialized {
    const value = request.repository
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REPOSITORY_LENGTH) {
      throw sourceError('skill-source-invalid')
    }
    // 只允许 HTTPS 与 user@host:owner/repo 的 SSH 短语法；不允许 ssh://、
    // file://、URL 参数、fragment、凭据 URL、裸 IP、.. 和 shell 元字符。
    const https = HTTPS_REPOSITORY_PATTERN.exec(value)
    const ssh = SSH_REPOSITORY_PATTERN.exec(value)
    if (!https && !ssh) throw sourceError('skill-source-invalid')
    const repository = https ? https[2] : ssh![2]
    if (!REPOSITORY_PATTERN.test(repository) || !this.repositories.has(repository)) {
      throw sourceError('skill-repository-denied')
    }
    if (request.subdir !== undefined) assertRelativeSegments(request.subdir, 'skill-source-invalid')
    const tmp = mkdtempSync(join(tmpdir(), 'boss-agent-skill-import-'))
    const checkout = join(tmp, 'repo')
    try {
      mkdirSync(checkout, { mode: 0o700 })
      if (this.githubMirrorRoot !== undefined && this.githubMirrorRoot !== '') {
        // 受控测试：只读取白名单仓库的固定本地镜像，不执行仓库脚本。
        const mirrorPath = `${repository}.git`
        const fixedMirror = join(resolvePath(this.githubMirrorRoot), `${mirrorPath}-fixed`)
        const mirror = existsSync(fixedMirror) ? fixedMirror
          : resolveInside(resolvePath(this.githubMirrorRoot), mirrorPath)
        runProcess(this.gitExecutable, [
          'clone', '--depth', '1', '-q', '--no-tags', '--', mirror, checkout,
        ], {
          timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
          maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
          env: this.processEnv,
        })
      } else {
        runProcess(this.gitExecutable, [
          'clone', '--depth', '1', '-q', '--no-tags', '--', value, checkout,
        ], {
          timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
          maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
          env: this.processEnv,
        })
      }
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true })
      if (error instanceof Error && error.message.startsWith('skill-')) throw error
      throw sourceError('skill-repository-unreachable')
    }
    const directory = request.subdir === undefined ? checkout : resolveInside(checkout, request.subdir)
    return {
      directory,
      sourceLabel: `GitHub 仓库 ${repository}${request.subdir ? `/${request.subdir}` : ''}`,
      cleanup: () => rmSync(tmp, { recursive: true, force: true }),
    }
  }

  private materializeCommand(request: SkillImportRequest): Materialized {
    const template = this.templates.get(request.templateId ?? '')
    if (!template) throw sourceError('skill-command-template-denied')
    const args = request.args ?? {}
    const resolvedArgs: Record<string, string> = {}
    for (const [key, spec] of Object.entries(template.args)) {
      const value = args[key]
      if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
        throw sourceError('skill-command-arg-invalid')
      }
      if (spec.type === 'enum' && !(spec.values ?? []).includes(value)) {
        throw sourceError('skill-command-arg-invalid')
      }
      if (spec.type === 'string' && spec.pattern !== undefined && !new RegExp(spec.pattern, 'u').test(value)) {
        throw sourceError('skill-command-arg-invalid')
      }
      resolvedArgs[key] = value
    }
    if (Object.keys(args).some(key => !(key in template.args))) throw sourceError('skill-command-arg-invalid')
    if (
      template.argv.length === 0 || !template.argv[0].startsWith('/')
      || template.argv.some(part => part.length === 0 || part.length > 512 || /[\0\n\r]/u.test(part))
    ) {
      throw sourceError('skill-command-template-denied')
    }
    const tmp = mkdtempSync(join(tmpdir(), 'boss-agent-skill-import-'))
    const outputDir = join(tmp, 'package')
    const argv = template.argv.map(part => {
      const output = /^\{outputDir\}$/u.exec(part)
      if (output) return outputDir
      const argument = /^\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}$/u.exec(part)
      if (argument) return resolvedArgs[argument[1]] ?? ''
      return part
    })
    try {
      mkdirSync(outputDir, { mode: 0o700 })
      runProcess(argv[0], argv.slice(1), {
        timeoutMs: template.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        maxOutputBytes: template.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        cwd: tmp,
        env: this.processEnv,
      })
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true })
      if (error instanceof Error && error.message.startsWith('skill-')) throw error
      throw sourceError('skill-command-failed')
    }
    return {
      directory: outputDir,
      sourceLabel: `命令模板 ${template.label}`,
      cleanup: () => rmSync(tmp, { recursive: true, force: true }),
    }
  }

  private describe(materialized: Materialized, request: SkillImportRequest): SkillImportPreview {
    const pkg = loadSkillPackage(materialized.directory, this.limits)
    const securityScan = this.securityScanner?.scan(materialized.directory)
    const contentDigest = createHash('sha256')
      .update(canonicalImportRequest(request))
      .update('\n')
      .update(computeIntegrity(hashedFiles(pkg.files)))
      .update('\n')
      .update(pkg.manifest.skillId)
      .update('\n')
      .update(pkg.manifest.version)
      .update('\n')
      .update(pkg.manifest.name)
      .digest('hex')
    return {
      sourceKind: request.sourceKind,
      sourceLabel: materialized.sourceLabel,
      requestFingerprint: createHash('sha256').update(canonicalImportRequest(request)).digest('hex'),
      name: pkg.manifest.name,
      version: pkg.manifest.version,
      publisher: pkg.manifest.publisher,
      description: pkg.manifest.description,
      requires: [...(pkg.manifest.requires?.capabilities ?? [])],
      files: pkg.files.map(file => file.path),
      contentDigest,
      ...securityScan ? { securityScan } : {},
    }
  }
}

function resolveInside(root: string, subdir: string): string {
  const target = resolvePath(root, ...subdir.split('/'))
  if (target !== root && !target.startsWith(`${root}${sep}`)) throw sourceError('skill-source-invalid')
  return target
}

interface ProcessOptions {
  readonly timeoutMs: number
  readonly maxOutputBytes: number
  readonly cwd?: string
  readonly env: NodeJS.ProcessEnv
}

/** 固定 argv、无 shell、超时、输出上限；错误码稳定，输出不对外泄露。 */
function runProcess(file: string, args: readonly string[], options: ProcessOptions): void {
  const timeout = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    && options.timeoutMs <= MAX_COMMAND_TIMEOUT_MS ? options.timeoutMs : DEFAULT_COMMAND_TIMEOUT_MS
  const maxBuffer = Number.isSafeInteger(options.maxOutputBytes) && options.maxOutputBytes > 0
    && options.maxOutputBytes <= MAX_OUTPUT_BYTES ? options.maxOutputBytes : DEFAULT_MAX_OUTPUT_BYTES
  const result = spawnSync(file, [...args], {
    cwd: options.cwd,
    shell: false,
    timeout,
    maxBuffer,
    windowsHide: true,
    encoding: 'buffer',
    env: {
      PATH: options.env.PATH ?? '', HOME: tmpdir(), LANG: 'C.UTF-8',
      ...(options.env['BOSS_AGENT_GIT_ARGV'] ? { BOSS_AGENT_GIT_ARGV: options.env['BOSS_AGENT_GIT_ARGV'] } : {}),
    },
  })
  if (result.error || result.status !== 0 || result.signal !== null) {
    const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code
    // ENOBUFS wins over a kill signal: spawnSync kills the child when its
    // maxBuffer is hit, so SIGTERM alone cannot distinguish timeout from overload.
    const code = errorCode === 'ENOBUFS' || (result.stderr?.byteLength ?? 0) > maxBuffer
      ? 'skill-output-limit-exceeded'
      : (result.signal === 'SIGTERM' || errorCode === 'ETIMEDOUT')
        ? 'skill-command-timeout'
        : 'skill-command-failed'
    throw sourceError(code)
  }
}
