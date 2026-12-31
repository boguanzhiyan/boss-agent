/**
 * 技能域错误。`message` 恒为稳定的 kebab-case 错误码（可带冒号定位后缀），
 * Owner Gateway 的 errorCode() 直接把它透成对外 code；人读原因放 `detail`，
 * 不进 message——避免把内部细节（绝对路径、清单原文）透成对外错误。
 */
export class SkillError extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(code)
    this.name = 'SkillError'
  }
}

export function skillInvalid(detail: string): SkillError {
  return new SkillError('skill-manifest-invalid', detail)
}