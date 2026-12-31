import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { SkillError } from './errors.js'

/**
 * 技能包完整性（ADR-0009 §2.1）。
 *
 * 算法：包内除根 `skill.json` 外的全部常规文件，按相对路径 UTF-8 字节序排序；
 * 每个文件依次写入 `相对路径`、`\n`、十进制字节数、`\n`、文件字节、`\n`；
 * 拼接后取 SHA-256 小写十六进制。同一组文件任何机器上结果一致。
 */

export interface SkillFile {
  /** 包内相对路径，`/` 分隔。 */
  readonly path: string
  readonly bytes: Buffer
}

export interface SkillPackageLimits {
  readonly maxBytes: number
  readonly maxFiles: number
}

/** 单包 8 MiB / 512 文件（ADR-0009 §2.1 默认值，安装方可收紧）。 */
export const DEFAULT_SKILL_LIMITS: SkillPackageLimits = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxFiles: 512,
})

/** 清单自身不参与哈希（否则 integrity 字段自指）。 */
export const MANIFEST_FILE = 'skill.json'
export const SKILL_FILE = 'SKILL.md'

function byteOrder(left: SkillFile, right: SkillFile): number {
  return Buffer.compare(Buffer.from(left.path, 'utf8'), Buffer.from(right.path, 'utf8'))
}

export function computeIntegrity(files: readonly SkillFile[]): string {
  const hash = createHash('sha256')
  for (const file of [...files].sort(byteOrder)) {
    hash.update(Buffer.from(file.path, 'utf8'))
    hash.update('\n')
    hash.update(String(file.bytes.byteLength))
    hash.update('\n')
    hash.update(file.bytes)
    hash.update('\n')
  }
  return hash.digest('hex')
}

/** 参与 integrity 的文件集合（去掉根清单）。 */
export function hashedFiles(files: readonly SkillFile[]): SkillFile[] {
  return files.filter((file) => file.path !== MANIFEST_FILE)
}

function assertSegment(segment: string): void {
  if (
    segment === '' || segment === '.' || segment === '..'
    || segment.includes('\\') || segment.includes('\0')
    || segment.length > 128
  ) {
    throw new SkillError('skill-package-path-invalid', segment.slice(0, 64))
  }
}

/**
 * 读取目录下全部常规文件。
 *
 * 拒绝：符号链接（目录或文件）、非常规条目（FIFO/设备）、非法路径段。
 * 只做只读遍历，不跟随链接——符号链接指向包外是 ADR-0009 §4 的拒绝项。
 */
export function collectPackageFiles(
  rootDir: string,
  limits: SkillPackageLimits = DEFAULT_SKILL_LIMITS,
): SkillFile[] {
  const files: SkillFile[] = []
  let totalBytes = 0

  const walk = (absolute: string, prefix: string): void => {
    const entries = readdirSync(absolute, { withFileTypes: true })
    for (const entry of entries) {
      assertSegment(entry.name)
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const child = join(absolute, entry.name)
      const info = lstatSync(child)
      if (info.isSymbolicLink()) throw new SkillError('skill-package-symlink', relative.slice(0, 128))
      if (info.isDirectory()) { walk(child, relative); continue }
      if (!info.isFile()) throw new SkillError('skill-package-entry-invalid', relative.slice(0, 128))
      const bytes = readFileSync(child)
      totalBytes += bytes.byteLength
      files.push({ path: relative, bytes })
      if (files.length > limits.maxFiles) throw new SkillError('skill-package-too-many-files')
      if (totalBytes > limits.maxBytes) throw new SkillError('skill-package-too-large')
    }
  }

  const rootInfo = statSync(rootDir)
  if (!rootInfo.isDirectory()) throw new SkillError('skill-package-not-a-directory')
  walk(rootDir, '')
  return files
}