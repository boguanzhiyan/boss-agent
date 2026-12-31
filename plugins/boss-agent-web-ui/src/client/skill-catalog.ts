/** 技能市场的展示分类。分类只用于查找，不改变技能授权或运行时行为。 */
export type SkillCategoryId = 'office' | 'data' | 'knowledge' | 'integration' | 'other'
export type SkillCategoryFilter = 'all' | SkillCategoryId

export interface SkillCatalogVersion {
  readonly version: string
  readonly status?: 'installed' | 'revoked'
  readonly publisher?: string
  readonly displayName?: string
  readonly description?: string
  readonly tags?: readonly string[]
}

export interface SkillCatalogEntry {
  readonly name: string
  readonly active: { readonly version: string } | null
  readonly versions: readonly SkillCatalogVersion[]
}

export const SKILL_CATEGORIES: readonly {
  readonly id: SkillCategoryId
  readonly label: string
}[] = [
  { id: 'office', label: '办公协作' },
  { id: 'data', label: '数据与分析' },
  { id: 'knowledge', label: '知识与文档' },
  { id: 'integration', label: '连接与本体' },
  { id: 'other', label: '其他' },
]

/** 历史示例包没有中文 displayName；仅补展示名，不改变包内容和技能标识。 */
const CURATED_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'boss-agent-eip-command-demo': '命令模板导入示例',
  'boss-agent-eip-demo-skill': '本地技能包导入示例',
}

interface CategoryRule {
  readonly id: Exclude<SkillCategoryId, 'other'>
  readonly keywords: readonly string[]
}

// 顺序决定同分时的归类：文档标签优先于办公标签，连接标签优先于数据分析。
const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    id: 'knowledge',
    keywords: ['knowledge', 'document', 'docs', 'research', 'summary', 'brief', 'reader', '文档', '知识', '摘要', '解读', '资料', '文献', '阅读'],
  },
  {
    id: 'integration',
    keywords: ['ontology', 'integration', 'database', 'connector', 'connection', 'schema', 'etl', '本体', '数据库', '连接', '集成', '数据模型'],
  },
  {
    id: 'data',
    keywords: ['data', 'analysis', 'analytics', 'query', 'bi', 'metrics', 'statistic', 'sql', '数据分析', '数据查询', '指标', '报表', '统计', '经营分析'],
  },
  {
    id: 'office',
    keywords: ['office', 'meeting', 'minutes', 'email', 'mail', 'communication', 'report', 'weekly', 'writing', '会议', '纪要', '周报', '邮件', '汇报', '公文', '写作', '办公'],
  },
]

export function catalogVersion(skill: SkillCatalogEntry): SkillCatalogVersion | undefined {
  if (skill.active !== null) {
    const active = skill.versions.find(item => item.version === skill.active?.version)
    if (active !== undefined) return active
  }
  return skill.versions.find(item => item.status !== 'revoked') ?? skill.versions[0]
}

export function skillDisplayName(skill: SkillCatalogEntry): string {
  const curated = CURATED_DISPLAY_NAMES[skill.name]
  if (curated !== undefined) return curated
  const manifestName = catalogVersion(skill)?.displayName?.trim()
  return manifestName !== undefined && manifestName !== '' && manifestName !== skill.name
    ? manifestName
    : skill.name
}

/** 卡片只显示首个完整短句；完整说明仍保留在详情弹窗。 */
export function skillShortDescription(skill: SkillCatalogEntry): string {
  const description = catalogVersion(skill)?.description?.trim() ?? ''
  if (description === '') return '暂无用途说明，可打开详情查看技能内容。'
  if (!/[㐀-鿿]/u.test(description)) return '暂无中文简述，可在详情中查看原始说明。'
  const firstClause = description.split(/[，,；;。\n]/u)[0]?.trim() ?? ''
  if (firstClause.length >= 8 && firstClause.length <= 48) return firstClause
  return description.length <= 72 ? description : `${description.slice(0, 69)}…`
}

export function skillCategory(skill: SkillCatalogEntry): SkillCategoryId {
  const version = catalogVersion(skill)
  const tags = version?.tags ?? []
  const displayName = version?.displayName ?? ''
  const identityText = [skill.name, displayName, ...tags].join(' ').toLowerCase()
  const identityTokens = new Set(identityText.split(/[^a-z0-9]+/u).filter(Boolean))
  const description = version?.description?.toLowerCase() ?? ''

  let best: SkillCategoryId = 'other'
  let bestScore = 0
  for (const rule of CATEGORY_RULES) {
    let score = 0
    for (const keyword of rule.keywords) {
      const normalized = keyword.toLowerCase()
      const inIdentity = /^[a-z0-9]+$/u.test(normalized)
        ? identityTokens.has(normalized)
        : identityText.includes(normalized)
      if (inIdentity) score += 3
      else if (description.includes(normalized)) score += 1
    }
    if (score > bestScore) {
      best = rule.id
      bestScore = score
    }
  }
  return best
}

export function skillMatchesSearch(skill: SkillCatalogEntry, query: string): boolean {
  const text = query.trim().toLowerCase()
  if (text === '') return true
  const version = catalogVersion(skill)
  return [
    skill.name,
    skillDisplayName(skill),
    version?.description ?? '',
    ...(version?.tags ?? []),
    version?.publisher ?? '',
  ].join(' ').toLowerCase().includes(text)
}
