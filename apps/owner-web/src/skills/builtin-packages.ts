import { Buffer } from 'node:buffer'
import type { BuiltinSkillPackage, SkillFile } from '@boss-agent/skills'
import { OFFICE_SKILL_PACKAGES } from './office-skill-packages.js'

/**
 * 首批内置技能包（ADR-0009 §3 第 4 项）。
 *
 * 为什么内容以模块常量而非磁盘 assets 分发：现有部署脚本只同步
 * `plugins/boss-agent-web-ui/lib/*.js`，磁盘 assets 不会被带到运行目录；
 * 把包内容编进 @boss-agent/owner-web 的构建产物，播种路径在任何部署形态下都可用。
 * 包契约（SKILL.md + skill.json + integrity）不变，只是来源从目录换成内存。
 *
 * `integrity` 是内容黄金哈希：改动 SKILL.md 后必须重算并更新，
 * tests/skills/skill-service.test.ts 会核对，哈希不符时播种直接失败。
 */

/** 本体生成方法学版本：技能包的 specVersion 必须等于它（ADR-0009 §3）。 */
export const ONTOLOGY_GENERATION_SPEC_VERSION = '1.0.0'

const ONTOLOGY_SKILL_NAME = 'boss-agent-ontology-generation'
const ONTOLOGY_SKILL_DESCRIPTION =
  '从已接入的企业数据库生成可发布的业务语义本体：实体选择、无外键库的关系判定、证据与跳过规则。'

const ONTOLOGY_SKILL_MARKDOWN = `---
name: boss-agent-ontology-generation
description: ${ONTOLOGY_SKILL_DESCRIPTION}
when-to-use: 用户要求为某个数据连接生成、重建或审查业务本体（实体、属性、关系、指标）时。
disable-model-invocation: false
user-invocable: true
---

# 业务本体生成规范 v${ONTOLOGY_GENERATION_SPEC_VERSION}

本规范说明如何把一个真实企业数据库变成**可发布、可验证**的业务本体。它约束的不是文案，而是判定顺序与证据要求：每一步都必须能回答“凭什么这么建”。

## 0. 先确认输入

- 只使用当前连接已启用、且 schema 已成功发现的数据。
- 先读表清单、列、主键、外键、行数量级。数量级用于判断表的业务角色（事实表/主表/日志表），不用于编造关系。
- 连接尚未启用、schema 未发现或权限不足时，如实报告卡点，不要用猜测补齐结构。

## 1. 实体选择：先业务对象，再技术表

1. 能独立代表业务对象的表 → 实体（订单、物料、库存、计划、批次、质检……）。
2. 明细行表通常不是独立实体：若它只为主表存在、且主键由主表键 + 行号组成，把它建成属性或关系，不建同名实体。
3. 日志、审计、暂存、中间计算表默认不建实体；确需保留时在描述里写清业务用途。
4. 表数少于 5 张时也要有完整关系，不允许“只建实体不建关系”。

## 2. 关系判定：证据强度从高到低

按下列顺序判定，允许降级，但必须留下证据（evidence.kind）：

1. \`foreign_key\`：数据库真实外键。最强，直接用。
2. \`naming\`：列名与目标表主键同名（\`material_id\` → \`materials_stock.material_id\`）。需要数据佐证。
3. \`data_sample\`：命名对齐后用数据剖析确认——子表非空值中能匹配到父表的比例（覆盖率）、父表键是否唯一、孤儿率。覆盖率接近 1 且父表键唯一才可定为关系；覆盖率明显偏低时要么降级为弱关系并写明，要么列入 skipped。
4. \`business_rule\`：业务规则成立但列名不对齐（如 \`occupied_by\` 指向生产订单）。必须写清规则来源。
5. \`admin_input\`：Owner 明确裁决。

**无外键的库不是“没有关系”，而是关系证据全部来自命名与数据。** 不要因为 \`information_schema\` 里没有约束就跳过关系建模。

## 3. 身份与展示名

- 实体、关系、指标的 \`name\` 是稳定标识（snake_case），发布后不要为了好看改名；改名会改变身份。
- 人读名称放 \`displayName\`（可后补），不参与身份。
- 同一业务对象只建一个实体；发现语义重复时合并并保留唯一的稳定 name。

## 4. 属性与主键

- 每张实体表至少包含其物理主键对应的属性；没有物理主键的表（如部分关系型明细表）用业务唯一键，并在描述里注明“无物理主键”。
- 属性类型按物理类型保守映射，映射不了的落 text，不猜枚举。
- 敏感字段（金额、成本、个人信息）标 sensitivity，供后续数据范围与脱敏使用。

## 5. 指标

- 指标只接受可验证的聚合：列 + 聚合函数 + 过滤条件，且列属于已发布实体。
- 计算口径写不清的指标不要发布；列入 skipped 并说明缺什么。

## 6. 发布前检查清单

- [ ] 每张被选为实体的表都有主键属性。
- [ ] 每条关系都有 evidence，且关系两端都是已发布实体。
- [ ] 覆盖率/孤儿率结论与 evidence 一致（写“命名推断”就不要声称“数据验证”）。
- [ ] 转换不了的项在 skipped 里逐条写明原因，不静默丢弃。
- [ ] 版本号递增；重建时保留上一版可回滚。

## 7. 失败与降级

- schema 发现失败、权限不足、连接未启用：停止并报告具体错误码，不产草案。
- 数据剖析超时或缺样本：降级为命名推断并在证据里注明，不要把“没测”写成“已验证”。
- 发布需要 Owner 确认卡：草案阶段只能提议，不能声称已发布。
`

const ONTOLOGY_SKILL_MANIFEST = {
  skillId: ONTOLOGY_SKILL_NAME,
  name: ONTOLOGY_SKILL_NAME,
  version: '1.0.0',
  publisher: 'boss-agent',
  description: ONTOLOGY_SKILL_DESCRIPTION,
  displayName: '业务本体生成规范',
  specVersion: ONTOLOGY_GENERATION_SPEC_VERSION,
  integrity: '5eafea26c883f847c762f76679d8e627e62d0e85f822555cae514e7701aabf3e',
  tags: ['ontology', 'integration'],
  createdAt: '2026-11-24T00:00:00.000Z',
} as const

function file(path: string, text: string): SkillFile {
  return { path, bytes: Buffer.from(text, 'utf8') }
}

export const BUILTIN_SKILL_PACKAGES: readonly BuiltinSkillPackage[] = Object.freeze([
  {
    files: [
      file('SKILL.md', ONTOLOGY_SKILL_MARKDOWN),
      file('skill.json', `${JSON.stringify(ONTOLOGY_SKILL_MANIFEST, null, 2)}\n`),
    ],
  },
  ...OFFICE_SKILL_PACKAGES,
])