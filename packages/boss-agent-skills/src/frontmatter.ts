import { SkillError } from './errors.js'

/**
 * `SKILL.md` frontmatter 的最小解析器。
 *
 * 不引 yaml 依赖：清单只需要 `name` / `description` 两个标量与清单对齐，
 * 其余键（when-to-use / disable-model-invocation / user-invocable …）所有权
 * 属于 DSH，本包只透传。未知结构（列表等）原样忽略，绝不猜测语义。
 */

export interface ParsedSkillMarkdown {
  readonly frontmatter: Readonly<Record<string, string>>
  /** frontmatter 之后的正文（保留原始换行）。 */
  readonly body: string
}

export function parseSkillMarkdown(text: string): ParsedSkillMarkdown {
  const lines = text.split(/\r?\n/u)
  if (lines[0]?.trim() !== '---') {
    throw new SkillError('skill-frontmatter-required')
  }
  const frontmatter: Record<string, string> = {}
  let end = -1
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!
    if (line.trim() === '---') { end = index; break }
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/u.exec(line)
    if (!match) continue
    const key = match[1]!
    let value = match[2]!.trim()
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    frontmatter[key] = value
  }
  if (end < 0) throw new SkillError('skill-frontmatter-unterminated')
  return { frontmatter, body: lines.slice(end + 1).join('\n') }
}