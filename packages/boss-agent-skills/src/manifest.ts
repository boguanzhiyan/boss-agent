import { skillInvalid, SkillError } from './errors.js'

/**
 * 技能包清单（`skill.json`，ADR-0009 §2.1）。
 *
 * 这是市场清单，DSH 不读取；`SKILL.md` 的 frontmatter 才是 DSH 的契约。
 * 两边的 `name` / `description` 必须完全一致，由 loadSkillPackage 校验。
 */

/** DSH 技能名 / 技能标识：kebab-case，2–64 字符。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/u
/** 语义化版本 MAJOR.MINOR.PATCH（不带预发布后缀）。 */
export const SKILL_VERSION_PATTERN = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u
export const SKILL_SHA256_PATTERN = /^[0-9a-f]{64}$/u
/** 安装进系统的技能名必须带此前缀（ADR-0009 §2.1 命名规则）。 */
export const SKILL_NAME_PREFIX = 'boss-agent-'

const CAPABILITY_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u

const KNOWN_FIELDS = new Set([
  'skillId', 'name', 'version', 'publisher', 'description', 'displayName',
  'license', 'requires', 'specVersion', 'integrity', 'signature', 'tags',
  'minHarnessVersion', 'createdAt',
])

export interface SkillManifest {
  readonly skillId: string
  readonly name: string
  readonly version: string
  readonly publisher: string
  readonly description: string
  readonly displayName: string
  readonly license?: string
  readonly requires?: { readonly capabilities: readonly string[] }
  readonly specVersion?: string
  readonly integrity: string
  readonly signature?: string
  readonly tags?: readonly string[]
  readonly minHarnessVersion?: string
  readonly createdAt: string
}

function objectOf(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw skillInvalid('document')
  }
  return value as Record<string, unknown>
}

function requiredString(record: Record<string, unknown>, field: string, max: number): string {
  const value = record[field]
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw skillInvalid(`field:${field}`)
  }
  return value
}

function optionalString(record: Record<string, unknown>, field: string, max: number): string | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw skillInvalid(`field:${field}`)
  }
  return value
}

/**
 * 校验并规范化清单。未知字段直接拒绝——清单是人工与市场工具共同书写的，
 * 拼错字段名必须立刻报错，而不是被静默忽略后当作“没声明”。
 */
export function validateManifest(value: unknown): SkillManifest {
  const record = objectOf(value)
  for (const key of Object.keys(record)) {
    if (!KNOWN_FIELDS.has(key)) throw skillInvalid(`unknown-field:${key.slice(0, 32)}`)
  }

  const skillId = requiredString(record, 'skillId', 64)
  if (!SKILL_NAME_PATTERN.test(skillId)) throw skillInvalid('field:skillId')

  const name = requiredString(record, 'name', 64)
  if (!SKILL_NAME_PATTERN.test(name)) throw skillInvalid('field:name')

  const version = requiredString(record, 'version', 32)
  if (!SKILL_VERSION_PATTERN.test(version)) throw skillInvalid('field:version')

  const publisher = requiredString(record, 'publisher', 128)
  const description = requiredString(record, 'description', 512)
  const integrity = requiredString(record, 'integrity', 64)
  if (!SKILL_SHA256_PATTERN.test(integrity)) throw skillInvalid('field:integrity')

  const createdAt = requiredString(record, 'createdAt', 40)
  if (!ISO_DATE_PATTERN.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
    throw skillInvalid('field:createdAt')
  }

  const displayName = optionalString(record, 'displayName', 128) ?? name
  const license = optionalString(record, 'license', 64)
  const signature = optionalString(record, 'signature', 512)
  const specVersion = optionalString(record, 'specVersion', 32)
  if (specVersion !== undefined && !SKILL_VERSION_PATTERN.test(specVersion)) {
    throw skillInvalid('field:specVersion')
  }
  const minHarnessVersion = optionalString(record, 'minHarnessVersion', 64)

  let requires: SkillManifest['requires']
  if (record['requires'] !== undefined) {
    const requiresRecord = objectOf(record['requires'])
    for (const key of Object.keys(requiresRecord)) {
      if (key !== 'capabilities') throw skillInvalid(`unknown-field:requires.${key.slice(0, 24)}`)
    }
    const raw = requiresRecord['capabilities']
    if (raw !== undefined) {
      if (!Array.isArray(raw) || raw.length > 64) throw skillInvalid('field:requires.capabilities')
      const capabilities: string[] = []
      for (const item of raw) {
        if (typeof item !== 'string' || !CAPABILITY_PATTERN.test(item)) {
          throw skillInvalid('field:requires.capabilities')
        }
        if (capabilities.includes(item)) throw skillInvalid('field:requires.capabilities')
        capabilities.push(item)
      }
      requires = { capabilities }
    }
  }

  let tags: string[] | undefined
  if (record['tags'] !== undefined) {
    const raw = record['tags']
    if (!Array.isArray(raw) || raw.length > 32) throw skillInvalid('field:tags')
    tags = raw.map((item) => {
      if (typeof item !== 'string' || item.length === 0 || item.length > 32) {
        throw skillInvalid('field:tags')
      }
      return item
    })
  }

  return {
    skillId, name, version, publisher, description, displayName,
    ...(license === undefined ? {} : { license }),
    ...(requires === undefined ? {} : { requires }),
    ...(specVersion === undefined ? {} : { specVersion }),
    integrity,
    ...(signature === undefined ? {} : { signature }),
    ...(tags === undefined ? {} : { tags }),
    ...(minHarnessVersion === undefined ? {} : { minHarnessVersion }),
    createdAt,
  }
}

/** 安装进系统的包名必须带 `boss-agent-` 前缀（ADR-0009 §2.1）。 */
export function assertInstallableName(name: string): void {
  if (!name.startsWith(SKILL_NAME_PREFIX) || !SKILL_NAME_PATTERN.test(name)) {
    throw new SkillError('skill-name-prefix-required')
  }
}