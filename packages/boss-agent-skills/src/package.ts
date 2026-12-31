import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SkillError } from './errors.js'
import { parseSkillMarkdown } from './frontmatter.js'
import {
  collectPackageFiles,
  computeIntegrity,
  DEFAULT_SKILL_LIMITS,
  hashedFiles,
  MANIFEST_FILE,
  SKILL_FILE,
  type SkillFile,
  type SkillPackageLimits,
} from './integrity.js'
import { validateManifest, type SkillManifest } from './manifest.js'

/** 清单文件本身的上限：清单是元数据，不承载正文。 */
const MAX_MANIFEST_BYTES = 256 * 1024

export interface SkillPackage {
  readonly manifest: SkillManifest
  readonly files: readonly SkillFile[]
  /** `SKILL.md` 原文（frontmatter + 正文，原样交给 DSH）。 */
  readonly body: string
  readonly frontmatter: Readonly<Record<string, string>>
  /** 按 ADR 算法对除 `skill.json` 外文件重算的结果，等于 manifest.integrity。 */
  readonly integrity: string
}

/**
 * 校验一个技能包目录并返回其内容。任何一项不满足即抛 SkillError：
 * 结构与清单格式、`SKILL.md` 存在、清单与 frontmatter 一致、内容哈希可复现。
 *
 * 不读数据库、不写文件——安装服务负责落盘与记录。
 */
export function loadSkillPackage(
  rootDir: string,
  limits: SkillPackageLimits = DEFAULT_SKILL_LIMITS,
): SkillPackage {
  const rootInfo = lstatSync(rootDir, { throwIfNoEntry: false })
  if (!rootInfo) throw new SkillError('skill-package-not-found')
  if (rootInfo.isSymbolicLink()) throw new SkillError('skill-package-symlink')
  if (!rootInfo.isDirectory()) throw new SkillError('skill-package-not-a-directory')

  const manifestFile = join(rootDir, MANIFEST_FILE)
  const manifestInfo = lstatSync(manifestFile, { throwIfNoEntry: false })
  if (!manifestInfo || !manifestInfo.isFile()) throw new SkillError('skill-manifest-missing')
  if (manifestInfo.size > MAX_MANIFEST_BYTES) throw new SkillError('skill-manifest-too-large')

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestFile, 'utf8'))
  } catch {
    throw new SkillError('skill-manifest-json-invalid')
  }
  const manifest = validateManifest(parsed)

  const files = collectPackageFiles(rootDir, limits)
  const skillFile = files.find((file) => file.path === SKILL_FILE)
  if (!skillFile) throw new SkillError('skill-body-missing')

  const integrity = computeIntegrity(hashedFiles(files))
  if (integrity !== manifest.integrity.toLowerCase()) {
    throw new SkillError('skill-integrity-mismatch')
  }

  const text = skillFile.bytes.toString('utf8')
  const { frontmatter } = parseSkillMarkdown(text)
  if (frontmatter['name'] !== manifest.name) throw new SkillError('skill-name-mismatch')
  if (frontmatter['description'] !== manifest.description) {
    throw new SkillError('skill-description-mismatch')
  }

  return { manifest, files, body: text, frontmatter, integrity }
}

/** 从内存文件集合构造内置包（无磁盘来源时的同一套校验）。 */
export function packageFromFiles(files: readonly SkillFile[]): SkillPackage {
  const manifestFile = files.find((file) => file.path === MANIFEST_FILE)
  if (!manifestFile) throw new SkillError('skill-manifest-missing')
  const manifest = validateManifest(JSON.parse(manifestFile.bytes.toString('utf8')) as unknown)
  const skillFile = files.find((file) => file.path === SKILL_FILE)
  if (!skillFile) throw new SkillError('skill-body-missing')
  const integrity = computeIntegrity(hashedFiles(files))
  if (integrity !== manifest.integrity.toLowerCase()) {
    throw new SkillError('skill-integrity-mismatch')
  }
  const text = skillFile.bytes.toString('utf8')
  const { frontmatter } = parseSkillMarkdown(text)
  if (frontmatter['name'] !== manifest.name) throw new SkillError('skill-name-mismatch')
  if (frontmatter['description'] !== manifest.description) {
    throw new SkillError('skill-description-mismatch')
  }
  return { manifest, files, body: text, frontmatter, integrity }
}