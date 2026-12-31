/**
 * 参数引用解析（阶段 D 步骤间数据传递）。
 *
 * 语法：字符串中的 `${<expression>}`，表达式语法见 expression.ts（白名单，无任意代码执行）。
 *   - 整个字符串恰为一个引用：返回引用原值（数字/布尔/null 保留类型）
 *   - 字符串内嵌引用：按字符串插值（null → 空串）
 *
 * 可引用范围由调用方给定（stepOutputs 只含依赖闭包内、已完成且有产出的步骤），
 * 未提供的 seq 在表达式求值时报错——越权读其他分支/无关步骤天然失败。
 */
import { evaluateExpression, validateExpressionSyntax, type EvalContext } from './expression.js'

export type ResolveResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string }

// 整串引用要求表达式内不再含花括号：否则 "${a}/${b}" 会被贪婪误判为单个引用
const FULL_REF = /^\$\{([^{}]*)\}$/
const INLINE_REF = /\$\{([^{}]*)\}/g

export interface ResolveContext extends EvalContext {
  /** 仅这些 seq 允许被引用（依赖闭包）；用于错误信息与提前拒绝。 */
  allowedStepSeqs: ReadonlySet<number>
}

export function resolveReferences(template: unknown, ctx: ResolveContext): ResolveResult {
  try {
    return { ok: true, value: walk(template, ctx) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function walk(value: unknown, ctx: ResolveContext): unknown {
  if (typeof value === 'string') return resolveString(value, ctx)
  if (Array.isArray(value)) return value.map((v) => walk(v, ctx))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = walk(v, ctx)
    return out
  }
  return value
}

function resolveString(src: string, ctx: ResolveContext): unknown {
  const full = FULL_REF.exec(src)
  if (full) return evalRef(full[1]!, ctx)

  // 内嵌引用：逐段替换；没有引用时原样返回
  let touched = false
  const replaced = src.replace(INLINE_REF, (_m, expr: string) => {
    touched = true
    const v = evalRef(expr, ctx)
    return v === null || v === undefined ? '' : String(v)
  })
  return touched ? replaced : src
}

function evalRef(expr: string, ctx: ResolveContext): unknown {
  const trimmed = expr.trim()
  if (trimmed === '') throw new Error('空引用 ${}')
  assertAllowedSteps(trimmed, ctx.allowedStepSeqs)
  const result = evaluateExpression(trimmed, ctx)
  if (!result.ok) throw new Error(`引用 \${${trimmed}} 解析失败：${result.error}`)
  return result.value
}

/** 引用中出现的 steps.<seq> 必须在依赖闭包内（不依赖求值时的 Map 是否恰好缺键）。 */
function assertAllowedSteps(expr: string, allowed: ReadonlySet<number>): void {
  const re = /\bsteps\s*\.\s*(\d+)/g
  for (let m = re.exec(expr); m !== null; m = re.exec(expr)) {
    const seq = Number(m[1])
    if (!allowed.has(seq)) {
      throw new Error(`steps.${seq} 不在本步骤的依赖闭包内，禁止引用`)
    }
  }
}

/**
 * 定义期表达式校验（裸表达式，如 conditionExpr）：语法 + 引用闭包，不求值。
 * 与 validateReferenceTemplate 的区别是不做 `${}` 扫描——调用方给的就是表达式本身。
 */
export function validateExpressionReferences(
  expr: string,
  allowedStepSeqs: ReadonlySet<number>,
): string[] {
  const issues: string[] = []
  const trimmed = expr.trim()
  if (trimmed === '') return ['表达式为空']
  const syntax = validateExpressionSyntax(trimmed)
  if (!syntax.ok) return [`表达式语法错误：${syntax.error}`]
  try {
    assertAllowedSteps(trimmed, allowedStepSeqs)
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error))
  }
  return issues
}

/**
 * 定义期模板校验（不取值、不求值，不改变执行语义）。
 *
 * 与执行期共用同一套判定：
 *   - 语法：evaluateExpression 用的同一个 Parser（validateExpressionSyntax）；
 *   - 引用范围：与 assertAllowedSteps 完全相同的正则与闭包判定。
 *
 * 返回全部问题（一次报全），空数组表示通过。执行期仍会按原逻辑再判一次。
 */
export function validateReferenceTemplate(
  template: unknown,
  allowedStepSeqs: ReadonlySet<number>,
): string[] {
  const issues: string[] = []
  walkTemplate(template, [], (expr, path) => {
    const trimmed = expr.trim()
    if (trimmed === '') {
      issues.push(`${path}: 空引用 \${}`)
      return
    }
    const syntax = validateExpressionSyntax(trimmed)
    if (!syntax.ok) {
      issues.push(`${path}: 表达式语法错误：${syntax.error}`)
      return
    }
    try {
      assertAllowedSteps(trimmed, allowedStepSeqs)
    } catch (error) {
      issues.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  return issues
}

function walkTemplate(
  value: unknown,
  path: string[],
  visit: (expr: string, path: string) => void,
): void {
  if (typeof value === 'string') {
    const full = FULL_REF.exec(value)
    if (full) {
      visit(full[1]!, path.join('.') || '<root>')
      return
    }
    INLINE_REF.lastIndex = 0
    for (let m = INLINE_REF.exec(value); m !== null; m = INLINE_REF.exec(value)) {
      visit(m[1]!, path.join('.') || '<root>')
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkTemplate(v, [...path, String(i)], visit))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkTemplate(v, [...path, k], visit)
    }
  }
}
