import { describe, expect, it } from 'vitest'
import { evaluateExpression, resolveReferences } from '@boss-agent/workflow'

const ctx = {
  input: { safetyStock: 50, targetStock: 100, plant: 'HB01', materialCode: 'M-1002' },
  stepOutputs: new Map<number, unknown>([
    [1, { available: 35, quantity: 35, unit: 'SHEET', materialName: '不锈钢板 1.5mm' }],
    [2, { orders: [{ orderNo: 'PO-1', status: 'APPROVED', orderQty: 40 }] }],
  ]),
}

function evalOk(src: string): unknown {
  const r = evaluateExpression(src, ctx)
  if (!r.ok) throw new Error(`expected ok, got error: ${r.error}`)
  return r.value
}

function evalErr(src: string): string {
  const r = evaluateExpression(src, ctx)
  expect(r.ok).toBe(false)
  return r.ok ? '' : r.error
}

describe('条件表达式（阶段 D 安全子集）', () => {
  it('比较与引用：可用量低于安全库存', () => {
    expect(evalOk('steps.1.output.available < input.safetyStock')).toBe(true)
    expect(evalOk('steps.1.output.available >= input.safetyStock')).toBe(false)
  })

  it('逻辑与算术：缺口计算', () => {
    expect(evalOk('input.targetStock - steps.1.output.available')).toBe(65)
    expect(evalOk('steps.1.output.available < input.safetyStock && input.targetStock > 0')).toBe(true)
    expect(evalOk('steps.1.output.available > input.safetyStock || input.plant == "HB01"')).toBe(true)
    expect(evalOk('!(steps.1.output.available >= input.safetyStock)')).toBe(true)
  })

  it('字符串与布尔字面量、括号优先级', () => {
    expect(evalOk('input.plant == "HB01"')).toBe(true)
    expect(evalOk("input.plant == 'HB02'")).toBe(false)
    expect(evalOk('(1 + 2) * 3')).toBe(9)
    expect(evalOk('1 + 2 * 3')).toBe(7)
  })

  it('短路求值：右侧非法引用不会阻断 && 左假 / || 左真', () => {
    expect(evalOk('input.targetStock < 0 && steps.9.output.x')).toBe(false)
    expect(evalOk('input.targetStock > 0 || steps.9.output.x')).toBe(true)
  })

  it('引用不存在的步骤/字段：报错而非猜测', () => {
    expect(evalErr('steps.9.output.x')).toMatch(/不可引用/)
    expect(evalErr('steps.1.output.nope')).toMatch(/不存在/)
    expect(evalErr('input.missing')).toMatch(/不存在/)
  })

  it('禁止任意代码：函数调用/赋值/原型链/模板字符串一律拒绝', () => {
    expect(evalErr('process.exit(1)')).toMatch(/未知引用根|不支持的字符/)
    expect(evalErr('steps.1.output.constructor')).toMatch(/禁止段/)
    expect(evalErr('input.__proto__')).toMatch(/禁止段/)
    expect(evalErr('a = 1')).toMatch(/不支持的字符|表达式不完整/)
    expect(evalErr('`x`')).toMatch(/不支持的字符/)
    expect(evalErr('input.plant; drop table')).toMatch(/不支持|多余/)
  })

  it('类型不一致的比较报错（不做隐式转换）', () => {
    expect(evalErr('input.plant < 3')).toMatch(/类型不一致/)
    expect(evalErr('input.targetStock / 0')).toMatch(/除数为零/)
  })
})

describe('参数引用解析（阶段 D 数据传递）', () => {
  const resolveCtx = { ...ctx, allowedStepSeqs: new Set([1, 2]) }

  it('整串引用保留原值类型', () => {
    expect(resolveReferences('${steps.1.output.available}', resolveCtx)).toEqual({ ok: true, value: 35 })
    expect(resolveReferences('${input.plant}', resolveCtx)).toEqual({ ok: true, value: 'HB01' })
  })

  it('嵌套对象/数组递归解析', () => {
    expect(
      resolveReferences(
        { plant: '${input.plant}', materialCode: '${input.materialCode}', meta: ['${input.plant}', 'static'] },
        resolveCtx,
      ),
    ).toEqual({
      ok: true,
      value: { plant: 'HB01', materialCode: 'M-1002', meta: ['HB01', 'static'] },
    })
  })

  it('字符串插值', () => {
    expect(resolveReferences('${input.plant}/${input.materialCode}', resolveCtx)).toEqual({
      ok: true,
      value: 'HB01/M-1002',
    })
  })

  it('无引用时原样返回', () => {
    expect(resolveReferences({ orderNo: 'PO-1' }, resolveCtx)).toEqual({ ok: true, value: { orderNo: 'PO-1' } })
  })

  it('引用依赖闭包外的步骤：拒绝（防越权读其他分支）', () => {
    const r = resolveReferences('${steps.3.output.gap}', resolveCtx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/不在本步骤的依赖闭包内/)
  })

  it('引用失败返回错误（不产出半成品入参）', () => {
    const r = resolveReferences({ x: '${steps.1.output.nope}' }, resolveCtx)
    expect(r.ok).toBe(false)
  })
})
