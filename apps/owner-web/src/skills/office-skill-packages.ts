import { Buffer } from 'node:buffer'
import type { BuiltinSkillPackage, SkillFile } from '@boss-agent/skills'

/**
 * Boss Agent 的通用办公技能。技能只约束工作方法与交付格式，不增加任何
 * 外部写入权限；发送邮件、修改文档等动作仍须走产品既有授权与确认链。
 */
export interface OfficeSkillDraft {
  readonly name: string
  readonly description: string
  readonly displayName: string
  readonly tags: readonly string[]
  readonly markdown: string
  readonly integrity: string
}

function markdown(
  name: string,
  description: string,
  whenToUse: string,
  body: string,
): string {
  return `---
name: ${name}
description: ${description}
when-to-use: ${whenToUse}
disable-model-invocation: false
user-invocable: true
---

${body}
`
}

export const OFFICE_SKILL_DRAFTS: readonly OfficeSkillDraft[] = Object.freeze([
  {
    name: 'boss-agent-meeting-minutes',
    description: '把会议记录、录音转写或讨论要点整理成可追踪的会议纪要，区分结论、行动项和待确认事项。',
    displayName: '会议纪要整理',
    tags: ['office', 'meeting', 'minutes'],
    markdown: markdown(
      'boss-agent-meeting-minutes',
      '把会议记录、录音转写或讨论要点整理成可追踪的会议纪要，区分结论、行动项和待确认事项。',
      '用户要求整理会议纪要、提炼会议结论或跟踪会后行动项时。',
      `# 会议纪要整理

## 工作原则

- 只依据用户提供的记录、转写、聊天内容或已检索到的企业资料；不得补写未发生的讨论。
- 严格区分「已决定」「讨论中」「待确认」。存在分歧时如实列出各方意见，不强行形成结论。
- 参会人、时间、会议主题、负责人和截止时间缺失时标记「待确认」，不要根据姓名或上下文猜测。
- 数字、日期、金额和专有名词照录并核对；转写明显可疑时标注原文不确定处。

## 交付结构

1. **会议信息**：主题、时间、参会人；缺失项标为待确认。
2. **一句话摘要**：说明会议核心目的与总体结果。
3. **已形成结论**：逐条记录决定及其适用范围；没有明确结论就写「暂无明确结论」。
4. **行动项**：使用表格列出事项、负责人、截止时间、交付物和状态；未知字段标「待确认」。
5. **风险与阻塞**：记录已提出的风险、依赖和需要升级的问题。
6. **待确认问题**：列出会后必须澄清的问题及建议确认对象。

用户只要简版时，优先保留结论和行动项，省略背景复述。用户要求正式纪要时再补全会议信息和讨论要点。

## 后续动作边界

可以建议下一步或起草跟进消息，但不能声称已经发出通知、创建任务或更新项目计划。只有系统实际返回成功结果后，才能报告这些动作已完成。`,
    ),
    integrity: 'ff6e2cd4c91559ff1a3a2f761d6d7352867ff411edac4562f465e7c7584a148b',
  },
  {
    name: 'boss-agent-weekly-report',
    description: '把工作记录、任务进展和业务数据整理成结果导向的周报，突出量化成果、风险和下周计划。',
    displayName: '工作周报撰写',
    tags: ['office', 'report', 'weekly'],
    markdown: markdown(
      'boss-agent-weekly-report',
      '把工作记录、任务进展和业务数据整理成结果导向的周报，突出量化成果、风险和下周计划。',
      '用户要求撰写、润色或汇总周报、工作进展和周期性汇报时。',
      `# 工作周报撰写

## 事实与数据要求

- 仅使用用户提供的材料、当前会话可核对的信息或知识检索返回的企业资料。
- 每项关键数字注明来源或统计口径；无法核实的数字写成「待核实」，不得估算后冒充实际成果。
- 区分已完成、进行中、受阻和计划中。不要把计划事项写成已完成。
- 不夸大个人或团队贡献；涉及协作时如实写明相关团队。

## 推荐结构

1. **本周概览**：用 2–4 句话概括最重要的结果和整体状态。
2. **重点成果**：按业务目标分组，写清动作、结果和可验证指标；采用「事项 + 结果 + 数据」表达。
3. **进展与阻塞**：说明关键里程碑、偏差原因、影响范围和所需支持。
4. **风险与待决策**：按影响程度列出风险、建议方案、决策人和需要决策的时间。
5. **下周计划**：列出优先级、预期交付物和完成时间。

## 表达要求

- 先结果后过程，删除「持续推进」「积极沟通」等没有交付含义的空话。
- 用户提供的材料很少时，先产出不虚构事实的结构化草稿，并集中列出需要补充的信息。
- 用户指定模板、篇幅或汇报对象时优先遵循；面向管理层时压缩过程细节，突出经营影响和决策事项。

## 边界

周报草稿可供用户复制或继续修改；没有实际调用并成功完成发送、归档或任务系统更新前，不得声称已经提交。`,
    ),
    integrity: '15d8be3e6fe081f78aac67945320c86c629b2ae954a99d305db1a1590acb5d93',
  },
  {
    name: 'boss-agent-business-email',
    description: '起草和润色商务邮件，根据对象与目标组织主题、正文、语气和行动号召，不虚构承诺或发送结果。',
    displayName: '商务邮件写作',
    tags: ['office', 'email', 'communication'],
    markdown: markdown(
      'boss-agent-business-email',
      '起草和润色商务邮件，根据对象与目标组织主题、正文、语气和行动号召，不虚构承诺或发送结果。',
      '用户要求起草、回复、改写或润色商务邮件、客户通知和跨部门沟通内容时。',
      `# 商务邮件写作

## 先明确沟通目标

从用户输入中确认邮件目的、收件人、关键事实和期望对方采取的动作。信息不足但可安全起草时，使用占位符标出收件人、日期、金额等缺失信息；影响邮件立场的关键条件缺失时，先提出最多三个具体问题。

## 写作规范

- 主题具体、简洁，能体现事项和必要的时间或项目背景。
- 开头说明来意，正文按结论、背景或细节、下一步行动组织；一封邮件聚焦一个主要目标。
- 根据收件人与场景调整正式程度：客户沟通专业克制，内部协作清晰直接，催办邮件礼貌且明确。
- 行动号召写清事项、负责人和期望时间；需要对方决策时给出选项或建议。
- 价格、折扣、交付日期、赔付、合同条款和其他承诺只能来自用户提供的事实；没有依据时明确标为待确认，不得自行编造。
- 回复邮件时处理对方全部关键问题；存在多个议题时使用编号，避免遗漏。

## 交付格式

默认给出「主题」和「正文」。用户要求多个版本时，可提供正式、简洁或更强行动导向的版本，并说明各自适用场景。不要输出无关的写作理论。

## 发送边界

本技能只生成或修改邮件草稿。不得声称已经发送、抄送、预约发送或收到回复；只有邮件系统明确返回成功结果后才能报告发送完成。`,
    ),
    integrity: '1e237397ac898ada52d70aeaf31652cd43f651aebb34e131739b04292bcd6bd0',
  },
  {
    name: 'boss-agent-document-brief',
    description: '解读长篇文档和企业资料，提炼摘要、关键条款、数据条件、风险与待办，并保留来源依据。',
    displayName: '文档解读与摘要',
    tags: ['office', 'document', 'knowledge'],
    markdown: markdown(
      'boss-agent-document-brief',
      '解读长篇文档和企业资料，提炼摘要、关键条款、数据条件、风险与待办，并保留来源依据。',
      '用户要求总结、解读、对比或审查合同、方案、报告、制度、会议材料和知识库文档时。',
      `# 文档解读与摘要

## 证据原则

- 只基于用户提供的文档、当前附件或实际检索到的企业知识库内容作答。
- 重要结论、条款、数字和限制条件应能追溯到原文；知识库返回了文档标题、定位或引用信息时一并保留。
- 文档没有说明的内容明确写「原文未说明」，不要用行业常识补成该文档的事实。
- 文档之间存在冲突、版本不明或内容缺失时，指出冲突位置和影响，不擅自选择有利版本。

## 解读流程

1. 判断文档类型、适用对象、版本和时间范围；无法确认时说明。
2. 提炼核心结论和与用户问题最相关的内容。
3. 识别关键条件、责任分工、时间节点、金额或指标、例外条款和终止条件。
4. 列出风险、歧义、缺失信息以及需要业务、法务或财务确认的事项。
5. 提取可执行待办，标明责任方和期限；原文没有的信息标为待确认。

## 默认输出

- **一句话结论**
- **核心要点**：按重要性排列，避免只复述目录。
- **关键条款与数据**：保留条件、单位、口径和适用范围。
- **风险与疑点**：说明为什么值得关注以及需要谁确认。
- **待办与下一步**：只列文档支持的行动。
- **依据**：保留可获得的文档名称、章节或引用定位。

用户要求对比文档时，用表格呈现相同事项在不同版本或文件中的差异。用户要求通俗解释时，可以降低术语难度，但不得改变原意或删除关键限制。

## 边界

本技能提供文档理解和工作整理，不替代法务、财务或审计的正式专业意见。涉及高风险决策时，明确建议由具备相应职责的人员复核。`,
    ),
    integrity: 'fc99478825039d011b4b342eb6744cb74cef257cdf98cce62573a9e2e8a1dce7',
  },
])

function file(path: string, text: string): SkillFile {
  return { path, bytes: Buffer.from(text, 'utf8') }
}

export const OFFICE_SKILL_PACKAGES: readonly BuiltinSkillPackage[] = Object.freeze(
  OFFICE_SKILL_DRAFTS.map((draft) => ({
    files: [
      file('SKILL.md', draft.markdown),
      file('skill.json', `${JSON.stringify({
        skillId: draft.name,
        name: draft.name,
        version: '1.0.0',
        publisher: 'boss-agent',
        description: draft.description,
        displayName: draft.displayName,
        integrity: draft.integrity,
        tags: draft.tags,
        createdAt: '2026-12-03T00:00:00.000Z',
      }, null, 2)}\n`),
    ],
  })),
)
