/**
 * Boss Agent 技能包基础设施（ADR-0009）：包模型、清单校验、完整性计算、
 * 安装/激活/撤销服务。
 *
 * 边界：不得依赖任何 @deepseek-ai/* 包或 Harness 运行时类型；DSH 适配只在
 * plugins/boss-agent-web-ui 里。存储复用 @boss-agent/storage。
 */

export { SkillError } from './errors.js'
export {
  assertInstallableName,
  SKILL_NAME_PATTERN,
  SKILL_NAME_PREFIX,
  SKILL_SHA256_PATTERN,
  SKILL_VERSION_PATTERN,
  validateManifest,
  type SkillManifest,
} from './manifest.js'
export { parseSkillMarkdown, type ParsedSkillMarkdown } from './frontmatter.js'
export {
  collectPackageFiles,
  computeIntegrity,
  DEFAULT_SKILL_LIMITS,
  hashedFiles,
  MANIFEST_FILE,
  SKILL_FILE,
  type SkillFile,
  type SkillPackageLimits,
} from './integrity.js'
export { loadSkillPackage, packageFromFiles, type SkillPackage } from './package.js'
export {
  SkillService,
  type BuiltinSkillPackage,
  type InstallSkillInput,
  type InstalledSkill,
  type RevokeSkillResult,
  type SkillActivationView,
  type SkillContent,
  type SkillInspection,
  type SkillServiceOptions,
  type SkillSource,
  type SkillSummary,
  type SkillVersionView,
} from './service.js'