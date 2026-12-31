import { describe, expect, it } from 'vitest'
import { WORKBENCH_HTML } from '@boss-agent/capability-api/lib/workbench-page.js'

/**
 * ADR-0004 审批卡片 v2 呈现的模板级回归锁定。
 *
 * 工作台是服务端模板字符串 + 内联 JS（无构建期类型检查覆盖模板内 JS），
 * 本测试锁三个面：①v2 字段呈现逻辑存在（summary/expiresAt/attemptNo/上局
 * 理由/forbid 徽标）；②撤销与重新发起入口函数存在且指向正确端点；
 * ③S6：blocked_uncertain 按 wait_reason 区分呈现（审批过期/待人工处置
 * 不再显示"结果不确定"误导措辞）+ S9 撤销文案口径。
 * 数据侧（这些字段从哪来）由 approval-v2-http.test.ts 的序列化断言覆盖；
 * 真实渲染见验收记录的浏览器实测截图。
 */
describe('workbench 审批卡片 v2 呈现（模板锁定）', () => {
  it('模板内联 JS 整体可解析（回归：tsc 把模板当字符串，语法错误只在浏览器暴露）', () => {
    // 教训（2026-10-24）：模板字符串内的 JS 转义错误（\' vs \\'）tsc 不可见，
    // 只有浏览器 parse 才报 SyntaxError 且整页函数全部未定义。模板测试必须包含
    // 内联脚本的可解析性断言——这是"模板级测试通过但页面全坏"的防线。
    const start = WORKBENCH_HTML.indexOf('<script>')
    const end = WORKBENCH_HTML.lastIndexOf('</' + 'script>')
    expect(start).toBeGreaterThanOrEqual(0)
    const inlineJs = WORKBENCH_HTML.slice(start + 8, end)
    expect(() => new Function(inlineJs)).not.toThrow()
  })

  it('v2 字段呈现与徽标逻辑存在', () => {
    expect(WORKBENCH_HTML).toContain('a.summary')
    expect(WORKBENCH_HTML).toContain('a.expiresAt')
    expect(WORKBENCH_HTML).toContain('attemptNo')
    expect(WORKBENCH_HTML).toContain('第 \' + a.attemptNo + \' 次申请')
    expect(WORKBENCH_HTML).toContain('禁止自审')
    expect(WORKBENCH_HTML).toContain('上次（第 ')
  })

  it('撤销与重新发起入口：函数存在、指向正确端点、S9 文案', () => {
    expect(WORKBENCH_HTML).toContain('function cancelApproval(approvalId)')
    expect(WORKBENCH_HTML).toContain('/approvals/\' + encodeURIComponent(approvalId) + \'/cancel')
    expect(WORKBENCH_HTML).toContain('function reissueApproval(seq)')
    expect(WORKBENCH_HTML).toContain('/steps/\' + seq + \'/approval-requests')
    // S9：撤销≠终止流程
    expect(WORKBENCH_HTML).toContain('流程已暂停在 blocked；若不再需要，请取消实例')
    // 过期未收敛幂等边界的引导文案
    expect(WORKBENCH_HTML).toContain('wf-approval-pending-expired')
  })

  it('S6：blocked_uncertain 按 wait_reason 区分呈现，retryStep 不误开放', () => {
    expect(WORKBENCH_HTML).toContain('审批已过期/待重发起')
    expect(WORKBENCH_HTML).toContain('待人工处置')
    expect(WORKBENCH_HTML).toContain("s.waitReason === 'await_approval'")
    expect(WORKBENCH_HTML).toContain('审批已过期或被撤销，请到「人工审批」分区重新发起')
    expect(WORKBENCH_HTML).toContain('审批有效性派发前校验未通过')
  })
})
