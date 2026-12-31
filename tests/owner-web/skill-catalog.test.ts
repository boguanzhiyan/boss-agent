import { describe, expect, it } from 'vitest'
import {
  skillCategory,
  skillDisplayName,
  skillMatchesSearch,
  skillShortDescription,
  type SkillCatalogEntry,
  type SkillCatalogVersion,
} from '../../plugins/boss-agent-web-ui/src/client/skill-catalog.js'

function catalogSkill(
  name: string,
  metadata: Partial<SkillCatalogVersion> = {},
): SkillCatalogEntry {
  return {
    name,
    active: { version: '1.0.0' },
    versions: [{
      version: '1.0.0',
      status: 'installed',
      publisher: 'boss-agent',
      displayName: name,
      description: '',
      tags: [],
      ...metadata,
    }],
  }
}

describe('技能目录展示', () => {
  it('按标签和名称区分办公、知识、数据、连接与其他', () => {
    const cases = [
      ['boss-agent-meeting-minutes', { displayName: '会议纪要整理', tags: ['office', 'meeting'] }, 'office'],
      ['boss-agent-weekly-report', { displayName: '工作周报撰写', tags: ['office', 'report'] }, 'office'],
      ['boss-agent-business-email', { displayName: '商务邮件写作', tags: ['office', 'email'] }, 'office'],
      ['boss-agent-document-brief', { displayName: '文档解读与摘要', tags: ['office', 'document', 'knowledge'] }, 'knowledge'],
      ['boss-agent-data-analysis', { displayName: '经营数据分析', tags: ['data', 'analysis'] }, 'data'],
      ['boss-agent-ontology-generation', { displayName: '业务本体生成规范', tags: ['ontology', 'integration'] }, 'integration'],
      ['boss-agent-custom', { displayName: '自定义技能', tags: ['team'] }, 'other'],
    ] as const
    for (const [name, metadata, category] of cases) {
      expect(skillCategory(catalogSkill(name, metadata)), name).toBe(category)
    }
  })

  it('缺少标签时依据中文用途归类，未知技能进入其他', () => {
    expect(skillCategory(catalogSkill('boss-agent-a', {
      displayName: '会议助手', description: '整理会议纪要和待办事项。',
    }))).toBe('office')
    expect(skillCategory(catalogSkill('boss-agent-b', {
      displayName: '资料助手', description: '检索企业知识并解读制度文档。',
    }))).toBe('knowledge')
    expect(skillCategory(catalogSkill('boss-agent-c', {
      displayName: '数据助手', description: '查询业务数据并生成指标报表。',
    }))).toBe('data')
    expect(skillCategory(catalogSkill('boss-agent-d', {
      displayName: '其他助手', description: '完成团队指定的工作。',
    }))).toBe('other')
  })

  it('搜索覆盖中文名、说明、标签和发布者', () => {
    const skill = catalogSkill('boss-agent-meeting-minutes', {
      displayName: '会议纪要整理',
      description: '把讨论要点整理成行动项。',
      tags: ['office', 'meeting'],
      publisher: 'boss-agent-team',
    })
    expect(skillMatchesSearch(skill, '会议纪要')).toBe(true)
    expect(skillMatchesSearch(skill, '行动项')).toBe(true)
    expect(skillMatchesSearch(skill, 'meeting')).toBe(true)
    expect(skillMatchesSearch(skill, 'boss-agent-team')).toBe(true)
    expect(skillMatchesSearch(skill, '不存在的内容')).toBe(false)
  })

  it('卡片使用中文短句，英文说明不伪装成中文翻译', () => {
    const chinese = catalogSkill('boss-agent-meeting-minutes', {
      displayName: '会议纪要整理',
      description: '把会议记录整理成可追踪的会议纪要，区分结论、行动项和待确认事项。',
    })
    expect(skillShortDescription(chinese)).toBe('把会议记录整理成可追踪的会议纪要')
    const english = catalogSkill('boss-agent-english', { description: 'Summarize a document.' })
    expect(skillShortDescription(english)).toContain('暂无中文简述')
    expect(skillShortDescription(catalogSkill('boss-agent-empty'))).toContain('暂无用途说明')
  })

  it('历史示例包显示中文名称，同时保留原技能标识用于详情和排查', () => {
    expect(skillDisplayName(catalogSkill('boss-agent-eip-command-demo'))).toBe('命令模板导入示例')
    expect(skillDisplayName(catalogSkill('boss-agent-custom', { displayName: '团队周报' }))).toBe('团队周报')
    expect(skillDisplayName(catalogSkill('boss-agent-custom'))).toBe('boss-agent-custom')
  })
})
