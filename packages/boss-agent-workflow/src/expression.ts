/**
 * 条件表达式（阶段 D 条件网关）——最小安全语法，不做任意代码执行。
 *
 * 支持：
 *   - 字面量：数字、单/双引号字符串、true/false/null
 *   - 引用：input.<path>、steps.<seq>.output.<path>
 *   - 比较：< <= > >= == !=
 *   - 逻辑：&& || !（短路；结果为布尔）
 *   - 算术：+ - * /（+ 亦用于字符串拼接）
 *   - 括号
 *
 * 安全与确定性：
 *   - 没有函数调用、成员方法、赋值、new、模板字符串；词法/语法白名单之外一律报错；
 *   - 引用路径只允许标识符与数字下标（点号形式），不允许原型链关键字；
 *   - 求值失败返回错误而不是猜测分支——调用方必须把步骤置 failed（fail-closed）。
 */

export type ExprValue = number | string | boolean | null

export type EvalResult =
  | { ok: true; value: ExprValue }
  | { ok: false; error: string }

export interface EvalContext {
  /** 工作流入参（input.<path>）。 */
  input: unknown
  /** seq → 该步骤结构化输出（steps.<seq>.output.<path>）；只含允许引用的步骤。 */
  stepOutputs: ReadonlyMap<number, unknown>
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

type Token =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'ident'; v: string }
  | { t: 'op'; v: string }
  | { t: 'eof' }

function tokenize(src: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]!
    if (/\s/.test(c)) {
      i++
      continue
    }
    // 只接受以数字开头的字面量：".5" 这种前导点写法不支持，
    // 否则 steps.1 中的点会被误判为小数点。
    if (/[0-9]/.test(c)) {
      const start = i
      while (i < src.length && /[0-9]/.test(src[i]!)) i++
      // 小数部分只接受"点后紧跟数字"，避免把引用分隔符（steps.1）吞进数字
      if (src[i] === '.' && /[0-9]/.test(src[i + 1] ?? '')) {
        i++
        while (i < src.length && /[0-9]/.test(src[i]!)) i++
      }
      const raw = src.slice(start, i)
      const v = Number(raw)
      if (!Number.isFinite(v)) throw new ExprError(`非法数字字面量：${raw}`)
      out.push({ t: 'num', v })
      continue
    }
    if (c === '"' || c === "'") {
      const quote = c
      let v = ''
      i++
      let closed = false
      while (i < src.length) {
        const ch = src[i]!
        if (ch === '\\') {
          const next = src[i + 1]
          if (next === undefined) throw new ExprError('字符串转义不完整')
          v += next === 'n' ? '\n' : next === 't' ? '\t' : next
          i += 2
          continue
        }
        if (ch === quote) {
          closed = true
          i++
          break
        }
        v += ch
        i++
      }
      if (!closed) throw new ExprError('字符串未闭合')
      out.push({ t: 'str', v })
      continue
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = i
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i]!)) i++
      out.push({ t: 'ident', v: src.slice(start, i) })
      continue
    }
    const two = src.slice(i, i + 2)
    if (['<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      out.push({ t: 'op', v: two })
      i += 2
      continue
    }
    if ('<>!+-*/()'.includes(c)) {
      out.push({ t: 'op', v: c })
      i++
      continue
    }
    if (c === '.') {
      out.push({ t: 'op', v: '.' })
      i++
      continue
    }
    throw new ExprError(`不支持的字符：${c}`)
  }
  out.push({ t: 'eof' })
  return out
}

export class ExprError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExprError'
  }
}

class Parser {
  private pos = 0
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos]!
  }

  private next(): Token {
    return this.tokens[this.pos++]!
  }

  private isOp(v: string): boolean {
    const t = this.peek()
    return t.t === 'op' && t.v === v
  }

  private eatOp(v: string): boolean {
    if (this.isOp(v)) {
      this.pos++
      return true
    }
    return false
  }

  parse(): Node {
    const n = this.parseOr()
    if (this.peek().t !== 'eof') throw new ExprError('表达式尾部有多余内容')
    return n
  }

  private parseOr(): Node {
    let left = this.parseAnd()
    while (this.eatOp('||')) left = { k: 'or', left, right: this.parseAnd() }
    return left
  }

  private parseAnd(): Node {
    let left = this.parseEquality()
    while (this.eatOp('&&')) left = { k: 'and', left, right: this.parseEquality() }
    return left
  }

  private parseEquality(): Node {
    let left = this.parseRelational()
    for (;;) {
      if (this.eatOp('==')) left = { k: 'cmp', op: '==', left, right: this.parseRelational() }
      else if (this.eatOp('!=')) left = { k: 'cmp', op: '!=', left, right: this.parseRelational() }
      else return left
    }
  }

  private parseRelational(): Node {
    let left = this.parseAdditive()
    for (;;) {
      const op = ['<', '<=', '>', '>='].find((o) => this.isOp(o))
      if (!op) return left
      this.pos++
      left = { k: 'cmp', op, left, right: this.parseAdditive() }
    }
  }

  private parseAdditive(): Node {
    let left = this.parseMultiplicative()
    for (;;) {
      if (this.eatOp('+')) left = { k: 'arith', op: '+', left, right: this.parseMultiplicative() }
      else if (this.eatOp('-')) left = { k: 'arith', op: '-', left, right: this.parseMultiplicative() }
      else return left
    }
  }

  private parseMultiplicative(): Node {
    let left = this.parseUnary()
    for (;;) {
      if (this.eatOp('*')) left = { k: 'arith', op: '*', left, right: this.parseUnary() }
      else if (this.eatOp('/')) left = { k: 'arith', op: '/', left, right: this.parseUnary() }
      else return left
    }
  }

  private parseUnary(): Node {
    if (this.eatOp('!')) return { k: 'not', expr: this.parseUnary() }
    if (this.eatOp('-')) return { k: 'neg', expr: this.parseUnary() }
    return this.parsePrimary()
  }

  private parsePrimary(): Node {
    const t = this.next()
    if (t.t === 'num') return { k: 'lit', v: t.v }
    if (t.t === 'str') return { k: 'lit', v: t.v }
    if (t.t === 'ident') {
      if (t.v === 'true') return { k: 'lit', v: true }
      if (t.v === 'false') return { k: 'lit', v: false }
      if (t.v === 'null') return { k: 'lit', v: null }
      return this.parseRef(t.v)
    }
    if (t.t === 'op' && t.v === '(') {
      const inner = this.parseOr()
      if (!this.eatOp(')')) throw new ExprError('缺少右括号')
      return inner
    }
    throw new ExprError('表达式不完整或含非法记号')
  }

  /** 只允许点号路径：ident(.ident|.digits)*，拒绝原型链关键字。 */
  private parseRef(root: string): Node {
    const path: string[] = []
    while (this.eatOp('.')) {
      const seg = this.next()
      if (seg.t !== 'ident' && seg.t !== 'num') throw new ExprError('引用路径非法')
      const part = seg.t === 'num' ? String(seg.v) : seg.v
      if (FORBIDDEN_PATH_SEGMENTS.has(part)) throw new ExprError(`引用路径含禁止段：${part}`)
      path.push(part)
    }
    if (root !== 'input' && root !== 'steps') {
      throw new ExprError(`未知引用根：${root}（仅支持 input / steps）`)
    }
    if (root === 'steps') {
      const seqRaw = path[0]
      if (seqRaw === undefined || !/^\d+$/.test(seqRaw)) throw new ExprError('steps 引用必须带数字序号')
      if (path[1] !== 'output') throw new ExprError('steps 引用只允许 steps.<seq>.output.<path>')
    }
    return { k: 'ref', root, path }
  }
}

type Node =
  | { k: 'lit'; v: ExprValue }
  | { k: 'ref'; root: 'input' | 'steps'; path: string[] }
  | { k: 'not'; expr: Node }
  | { k: 'neg'; expr: Node }
  | { k: 'and' | 'or'; left: Node; right: Node }
  | { k: 'cmp'; op: string; left: Node; right: Node }
  | { k: 'arith'; op: string; left: Node; right: Node }

function readPath(root: unknown, path: string[], label: string): ExprValue {
  let cur: unknown = root
  const walked: string[] = []
  for (const seg of path) {
    walked.push(seg)
    if (cur === null || cur === undefined) {
      throw new ExprError(`${label}.${walked.join('.')} 不存在（上游值为空）`)
    }
    if (typeof cur !== 'object') {
      throw new ExprError(`${label}.${walked.join('.')} 无法取值（非对象）`)
    }
    cur = (cur as Record<string, unknown>)[seg]
  }
  if (cur === undefined) throw new ExprError(`${label}.${path.join('.')} 不存在`)
  if (cur !== null && typeof cur === 'object') {
    throw new ExprError(`${label}.${path.join('.')} 不是标量（仅支持数字/字符串/布尔）`)
  }
  return cur as ExprValue
}

function evalNode(n: Node, ctx: EvalContext): ExprValue {
  switch (n.k) {
    case 'lit':
      return n.v
    case 'ref': {
      if (n.root === 'input') return readPath(ctx.input, n.path, 'input')
      const seq = Number(n.path[0])
      if (!ctx.stepOutputs.has(seq)) {
        throw new ExprError(`steps.${seq} 不可引用（不在依赖闭包内或未产出）`)
      }
      return readPath(ctx.stepOutputs.get(seq), n.path.slice(2), `steps.${seq}.output`)
    }
    case 'not':
      return !truthy(evalNode(n.expr, ctx))
    case 'neg': {
      const v = evalNode(n.expr, ctx)
      if (typeof v !== 'number') throw new ExprError('一元负号只支持数字')
      return -v
    }
    case 'and':
      return truthy(evalNode(n.left, ctx)) ? evalNode(n.right, ctx) : false
    case 'or':
      return truthy(evalNode(n.left, ctx)) ? true : evalNode(n.right, ctx)
    case 'cmp':
      return compare(n.op, evalNode(n.left, ctx), evalNode(n.right, ctx))
    case 'arith':
      return arith(n.op, evalNode(n.left, ctx), evalNode(n.right, ctx))
  }
}

function truthy(v: ExprValue): boolean {
  return typeof v === 'boolean' ? v : v !== null && v !== '' && v !== 0
}

function compare(op: string, a: ExprValue, b: ExprValue): boolean {
  if (op === '==') return a === b
  if (op === '!=') return a !== b
  if (typeof a === 'number' && typeof b === 'number') {
    if (op === '<') return a < b
    if (op === '<=') return a <= b
    if (op === '>') return a > b
    return a >= b
  }
  if (typeof a === 'string' && typeof b === 'string') {
    if (op === '<') return a < b
    if (op === '<=') return a <= b
    if (op === '>') return a > b
    return a >= b
  }
  throw new ExprError(`比较两侧类型不一致：${typeof a} ${op} ${typeof b}`)
}

function arith(op: string, a: ExprValue, b: ExprValue): ExprValue {
  if (op === '+' && (typeof a === 'string' || typeof b === 'string')) {
    return `${a ?? ''}${b ?? ''}`
  }
  if (typeof a !== 'number' || typeof b !== 'number') {
    throw new ExprError(`算术运算两侧必须为数字：${typeof a} ${op} ${typeof b}`)
  }
  switch (op) {
    case '+':
      return a + b
    case '-':
      return a - b
    case '*':
      return a * b
    default:
      if (b === 0) throw new ExprError('除数为零')
      return a / b
  }
}

/**
 * 只做词法 + 语法校验，不求值（定义期守门用）。
 *
 * 与 evaluateExpression 共用同一 Parser，因此"定义期通过"与"执行期能解析"
 * 是同一个语法子集；差别只是不做取值/类型检查（那时上游输出还不存在）。
 * 不改变任何执行语义——本函数不被调度器/执行器调用。
 */
export function validateExpressionSyntax(src: string): { ok: true } | { ok: false; error: string } {
  try {
    new Parser(tokenize(src)).parse()
    return { ok: true }
  } catch (error) {
    if (error instanceof ExprError) return { ok: false, error: error.message }
    return { ok: false, error: `表达式语法异常：${String(error)}` }
  }
}

/** 求值。任何词法/语法/引用/类型错误都返回 ok:false，绝不猜测。 */
export function evaluateExpression(src: string, ctx: EvalContext): EvalResult {
  try {
    const ast = new Parser(tokenize(src)).parse()
    return { ok: true, value: evalNode(ast, ctx) }
  } catch (error) {
    if (error instanceof ExprError) return { ok: false, error: error.message }
    return { ok: false, error: `表达式求值异常：${String(error)}` }
  }
}
