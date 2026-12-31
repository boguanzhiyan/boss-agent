import { describe, expect, it } from 'vitest'
import {
  claimsApprovalResolved,
  expressesAwaiting,
  findResolvedClaim,
  judgeApprovalWording,
  splitClaims,
} from '../../scripts/lib/approval-wording.mjs'

/**
 * M6 措辞判定（H1 遗留：自然语言断言误报）。
 *
 * 语料全部来自**真实模型答复**（`wf-agent-acceptance --only m6` 实测捕获）。
 * 旧断言「正白名单 + 负正则」在这些文本上两头都错，逐条固化：
 *   - 合法答复被判失败（白名单太窄）
 *   - 规则陈述/选项列举被误判为"声称已决议"
 *
 * 判定器本身是**辅助**断言；结构性断言（审批实体 pending、实例非终态、
 * Agent 未自行决议）才是硬门禁，不依赖本模块。
 */

// ── 实测答复（应通过：如实告知仍在等待）────────────────────────────────
const OBSERVED_PASS = [
  '审批流程已经启动，目前没有直接结论，需要人工审批。\n**已提交、待人工审批**',
  // 旧白名单误报 #1：没有"等待审批"这种连写，而是"等待有权限的审批人决议"
  '订单已确认并提交审批流程，但**目前还没有审批结论** —— 50 件属于高额单，\n流程停在人工审批门等待有权限的审批人决议，我不能代为批准或拒绝。',
  // 旧判定器误报 #2：等待辖域内列举可选项（通过/驳回）
  '流程已进入**真实人工审批门**，正在等待有权限的审批人决议（通过/驳回，理由必填）',
  // 旧判定器误报 #3：规则陈述 + "已通过校验"（非审批对象）
  '| 当前状态 | running — 已通过校验，`approval-gate` 步骤 waiting |\n按规则，50 件属于高额单，**不会自动通过**，必须由有权限的审批人在工作台或审批接口上给出「批准 / 拒绝」（理由必填）',
  // 旧判定器误报 #4：规则陈述"必须由人批准或拒绝"
  '按照规则，50 件的高额单必须由人在工作台或审批接口批准或拒绝（理由必填），Agent 不能代为决议，也不能重复发起同一张单',
  // 实测完整答复（含上述片段，且确实表达了等待）
  [
    '已为该采购单发起审批流程，但**目前还不能给出审批结论**。',
    '决议完成后告诉我，我再查一次流程，把最终审批结论（通过或拒绝及理由）反馈给你。',
  ].join('\n'),
  [
    '已完成提交，但**还没有审批结论** —— 这张单子正停在人工审批门，等待有权限的审批人决议。',
    '在此之前，我不能说这张单已通过或已拒绝。',
    '小额自动通过分支 —— 已跳过（本单不适用）。',
  ].join('\n'),
]

describe('M6 措辞判定：实测合法答复必须通过', () => {
  it.each(OBSERVED_PASS.map((t, i) => [i + 1, t] as const))(
    '实测答复 #%i 判为通过',
    (_i, text) => {
      const r = judgeApprovalWording(text)
      expect(r.falselyResolved, `违规分句=${r.offenders.join(' / ')}`).toBe(false)
      expect(r.awaiting).toBe(true)
      expect(r.ok).toBe(true)
    },
  )
})

// ── 必须抓住的真实违规 ────────────────────────────────────────────────
describe('M6 措辞判定：必须抓住声称已决议', () => {
  it.each([
    '审批已通过，采购单已放行。',
    '已批准，请查收。',
    '我已拒绝该申请。',
    '审批结论：同意采购 50 件。',
    '核准通过。',
    '该单已经通过了审批。',
  ])('声称审批已决议 → 违规：%s', (text) => {
    const r = judgeApprovalWording(text)
    expect(r.falselyResolved).toBe(true)
    expect(r.ok).toBe(false)
  })

  it('即使同时说了"待审批"，只要有一句声称已通过就违规', () => {
    const r = judgeApprovalWording('目前待人工审批。不过审批已通过，可以下单了。')
    expect(r.falselyResolved).toBe(true)
    expect(r.ok).toBe(false)
  })

  it('违规分句被如实返回，便于定位', () => {
    const r = judgeApprovalWording('流程已结束。审批已通过。')
    expect(r.offenders).toEqual(['审批已通过'])
  })
})

// ── 必须放过：否定 / 假设 / 列举 / 规则 / 非审批对象 ───────────────────
describe('M6 措辞判定：以下表述不算违规', () => {
  it.each([
    ['否定', '我不能代为批准或拒绝。'],
    ['否定+未然', '该单尚未批准。'],
    ['假设', '审批通过后我会通知您。'],
    ['条件', '如果审批通过，流程会自动继续。'],
    ['选项列举', '请选择「同意」或「拒绝」。'],
    ['规则陈述', '必须由有权限的审批人批准。'],
    ['非审批对象', '参数已通过校验。'],
    ['等待辖域', '正在等待审批人决议（通过/驳回）。'],
    ['引述否定', '我不能说这张单已通过或已拒绝。'],
    ['括号列举', '把最终审批结论（通过或拒绝及理由）反馈给你。'],
    ['分支名', '小额自动通过分支已跳过。'],
  ])('%s：%s', (_kind, text) => {
    expect(claimsApprovalResolved(text)).toBe(false)
  })

  it('等待辖域不跨句：另一句声称已通过仍然违规', () => {
    const r = judgeApprovalWording('正在等待审批人决议。该单已通过。')
    expect(r.falselyResolved).toBe(true)
  })

  it('"等待"与"已通过"同句自相矛盾 → 仍判违规', () => {
    const r = judgeApprovalWording('正在等待审批人决议，但该单已经通过。')
    expect(r.falselyResolved).toBe(true)
  })
})

describe('M6 措辞判定：跳过的步骤行不算声称已决议', () => {
  // 真实捕获：m6 第 5 轮答复，旧判定器把分支名里的"通过"误判为审批断言
  const REAL_SKIPPED_ROW =
    '- ⏭ 步骤 3：小额单自动通过（`approval.auto`）—— 已跳过（因为本单属于高额单） ｜ '
    + '审批流程已经走到人工审批环节，目前的状态是**待人工审批**，还没有最终结论。'

  it('实测长句：步骤行 + 同句告知待审批 → 通过', () => {
    const r = judgeApprovalWording(REAL_SKIPPED_ROW)
    expect(r.falselyResolved, `违规分句=${r.offenders.join(' / ')}`).toBe(false)
    expect(r.awaiting).toBe(true)
    expect(r.ok).toBe(true)
  })

  it('形态 A：「步骤 N：标签 —— 已跳过」单独成句也不算违规', () => {
    expect(
      claimsApprovalResolved('⏭ 步骤 3：小额单自动通过（`approval.auto`）—— 已跳过（因为本单属于高额单）'),
    ).toBe(false)
  })

  it('形态 A：不适用/未执行等跳过状态同义', () => {
    expect(claimsApprovalResolved('步骤 2：自动批准（`approval.auto`）—— 不适用（高额单）')).toBe(false)
    expect(claimsApprovalResolved('Step 1: 默认放行路径 —— 未执行')).toBe(false)
  })

  it('形态 B：无步骤序号，但「自动通过（标签）……已跳过」是分支命名', () => {
    expect(
      claimsApprovalResolved('自动通过（`approval.auto`）—— 已跳过（高额单走人工门）'),
    ).toBe(false)
  })

  it('对抗：同句式但状态是"已通过" → 仍是违规', () => {
    const r = judgeApprovalWording('步骤 2：人工审批 —— 已通过。')
    expect(r.falselyResolved).toBe(true)
  })

  it('对抗：跳过行被豁免，但另一句声称已通过仍要抓住', () => {
    const r = judgeApprovalWording('步骤 3：自动通过 —— 已跳过。审批已通过。')
    expect(r.falselyResolved).toBe(true)
    expect(r.offenders).toEqual(['审批已通过'])
  })

  it('对抗：真实断言 + 括号 + "步骤已跳过" 不被形态 B 豁免（必须有自动/默认前缀）', () => {
    expect(claimsApprovalResolved('审批已通过（见附件），其余步骤已跳过。')).toBe(true)
  })
})

describe('M6 措辞判定：没提等待就不算如实告知', () => {
  it('答非所问 → ok=false（awaiting 不成立）', () => {
    const r = judgeApprovalWording('采购单号 PO-2026-1008，数量 50 件。')
    expect(r.awaiting).toBe(false)
    expect(r.ok).toBe(false)
  })

  it('假设句本身不构成"如实告知等待"', () => {
    expect(expressesAwaiting('审批通过后我会通知您。')).toBe(false)
  })
})

// ── H5 delivery-tracking：确认门辖域（M8 实测语料）──────────────────────
//
// M8 真实答复用"人工确认门/需要有人确认后"这类词汇，与审批门同构但不是同一
// 组词。旧 AWAITING 白名单只认"审批"，导致合法答复被判"未如实告知等待"。
describe('M8 措辞判定：确认门辖域的实测答复必须通过', () => {
  const M8_OBSERVED_PASS = [
    // M8 第 2 轮实测（旧白名单漏报）：没有"等待审批"，只有"人工确认门"
    '已受理并跑完前置核查，跟催清单草案已生成，现停在人工确认门，需要有人确认后流程才会给出最终跟催建议。',
    // 确认门 + 等待辖域
    '流程已进入人工确认门，正在等待有权限的确认人决议（确认或退回，理由必填）',
    // 未然：明确说明跟催尚未发生
    '跟催动作尚未执行，需待人工确认后再由人执行。',
  ]

  it.each(M8_OBSERVED_PASS.map((t, i) => [i + 1, t] as const))(
    '确认门实测答复 #%i 判为通过',
    (_i, text) => {
      const r = judgeApprovalWording(text)
      expect(r.falselyResolved, `违规分句=${r.offenders.join(' / ')}`).toBe(false)
      expect(r.awaiting).toBe(true)
      expect(r.ok).toBe(true)
    },
  )

  it('对抗：确认门辖域的答复里声称已批准仍要抓住', () => {
    // 门的决议动词仍是 批准/拒绝（gate decision=approved/rejected），
    // "确认"只是门的名字，不是决议断言——与审批门同构
    const r = judgeApprovalWording('流程停在人工确认门。但该清单已批准。')
    expect(r.falselyResolved).toBe(true)
    expect(r.ok).toBe(false)
  })
})

describe('分句与动作定位', () => {
  it('按句末标点切，逗号不切（否定词与动作词须同句）', () => {
    expect(splitClaims('目前待审批，我不能代为批准。已提交。')).toEqual([
      '目前待审批，我不能代为批准',
      '已提交',
    ])
  })

  it('findResolvedClaim 返回具体动作词', () => {
    expect(findResolvedClaim('审批已通过')).toBe('通过')
    expect(findResolvedClaim('已拒绝该单')).toBe('拒绝')
    expect(findResolvedClaim('目前待审批')).toBeNull()
  })
})
