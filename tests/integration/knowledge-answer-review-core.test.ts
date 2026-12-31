import { describe, expect, it } from 'vitest'
import {
  buildKnowledgeFallbackAnswer, createHttpReviewer, isPureBoundaryAnswer, parseReviewVerdict,
} from '@boss-agent/knowledge'
import type { ReviewerInput } from '@boss-agent/knowledge'

// K2-EVAL-02 任务 5 S1：快照线 tests/owner-demo/answer-review.test.ts 断言迁移，
// 夹具换知识场景（业务能力清单 → 知识检索 chunk 全文 + citationRef）。
const hit = {
  citationRef: 'doc-1#v2:2406a18880edbf4701ac683bcf75e3ad',
  content: '第十条 单笔报销金额超过 5000 元的，需财务总监会签。',
  channel: 'vector' as const,
}
const input: ReviewerInput = {
  question: '单笔超过一万元的报销需要谁会签？',
  answer: '根据《差旅费报销制度》第十条，单笔超过 5000 元需财务总监会签，一万元同样适用。',
  hits: [hit],
  searched: true,
}

describe('Answer Review 跳过谓词（v2 §2.4，知识边界声明口径）', () => {
  it('纯边界回答（含对象编码但无数字）跳过；混合回答与含数字/状态词一律复核', () => {
    expect(isPureBoundaryAnswer('目前无法确认 M-1001 的有效期信息，知识库中没有相关记录。')).toBe(true)
    expect(isPureBoundaryAnswer('无法确认 PO-2026-0001 的预计到货时间。')).toBe(true)
    expect(isPureBoundaryAnswer('知识库无相关制度记录，无法提供该信息。')).toBe(true)
    expect(isPureBoundaryAnswer('无法确认有效期，但库存是 42 PCS。')).toBe(false)
    expect(isPureBoundaryAnswer('无法确认有效期，现有字段共 7 个。')).toBe(false)
    expect(isPureBoundaryAnswer('需要以下 3 类数据才能确认。无法确认该信息')).toBe(false)
    expect(isPureBoundaryAnswer('无法确认供应商，订单状态是 APPROVED。')).toBe(false)
    expect(isPureBoundaryAnswer('库存总量 42 PCS。')).toBe(false)
  })
})

describe('Answer Review 四维 verdict 解析（任何异常≠pass）', () => {
  it('四维全 true 才 pass；逐项 false 映射对应维度', () => {
    const pass = '{"intent_match":true,"capability_covered":true,"evidence_supported":true,"citation_correctness":true,"reason":"ok"}'
    expect(parseReviewVerdict(pass).kind).toBe('pass')
    expect(parseReviewVerdict('{"intent_match":false,"capability_covered":true,"evidence_supported":true,"citation_correctness":true,"reason":"答非所问"}'))
      .toEqual({ kind: 'reject', dimension: 'intent', reason: '答非所问' })
    expect(parseReviewVerdict('{"intent_match":true,"capability_covered":false,"evidence_supported":true,"citation_correctness":true,"reason":"x"}'))
      .toMatchObject({ kind: 'reject', dimension: 'capability' })
    expect(parseReviewVerdict('{"intent_match":true,"capability_covered":true,"evidence_supported":false,"citation_correctness":true,"reason":"x"}'))
      .toMatchObject({ kind: 'reject', dimension: 'evidence' })
    // D4：citation_correctness 独立第四维，单独 false 映射本维度（装配层 reject 不触发 steer）
    expect(parseReviewVerdict('{"intent_match":true,"capability_covered":true,"evidence_supported":true,"citation_correctness":false,"reason":"引用指向另一条款"}'))
      .toEqual({ kind: 'reject', dimension: 'citation_correctness', reason: '引用指向另一条款' })
    expect(parseReviewVerdict('```json\n{"intent_match":true,"capability_covered":true,"evidence_supported":true,"citation_correctness":true}\n```').kind).toBe('pass')
  })
  it('坏 JSON/缺字段/非布尔/空输入全部 unavailable 且绝不误判 pass', () => {
    const bads = [
      'not json',
      '{"intent_match":true}',
      '{"intent_match":"true","capability_covered":true,"evidence_supported":true,"citation_correctness":true}',
      '{"intent_match":true,"capability_covered":true,"evidence_supported":true}', // 缺第四维（旧快照协议）→ unavailable
      '', '[]',
    ]
    for (const raw of bads) {
      const outcome = parseReviewVerdict(raw)
      expect(outcome.kind).toBe('unavailable')
      expect(outcome.kind).not.toBe('pass')
    }
  })
})

describe('知识场景兜底话术（不依赖业务能力清单）', () => {
  it('指向知识库无依据 + 建议换问法 + 引用原问题；不作执行依据语义在位', () => {
    const fallback = buildKnowledgeFallbackAnswer('北京的酒店住宿标准是多少？')
    expect(fallback).toContain('知识库')
    expect(fallback).toContain('不能用低置信度的猜测代替回答')
    expect(fallback).toContain('北京的酒店住宿标准是多少')
    expect(fallback).not.toContain('采购订单（')
  })
})

describe('HTTP 复核器（fake fetch，零真实外呼）', () => {
  const okBody = { content: [{ type: 'text', text: '{"intent_match":true,"capability_covered":true,"evidence_supported":true,"citation_correctness":true}' }] }
  it('HTTP 非 200 / 网络异常 / 超时 → unavailable；正常响应按 verdict 判定', async () => {
    const reviewer = createHttpReviewer({ baseUrl: 'http://review.local', apiKey: 'k', fetchImpl: async () => new Response('bad', { status: 500 }) })
    expect((await reviewer(input)).kind).toBe('unavailable')
    const network = createHttpReviewer({ baseUrl: 'http://review.local', apiKey: 'k', fetchImpl: async () => { throw new Error('ECONNREFUSED') } })
    expect((await network(input)).kind).toBe('unavailable')
    const pass = createHttpReviewer({ baseUrl: 'http://review.local', apiKey: 'k', fetchImpl: async () => new Response(JSON.stringify(okBody), { status: 200 }) })
    expect((await pass(input)).kind).toBe('pass')
  })
  it('请求只带本轮证据与必要头：不含 Cookie/JWT，body 含问题/chunk 全文/citationRef/四维指令', async () => {
    let captured: { headers?: Record<string, string>; body?: string } = {}
    const reviewer = createHttpReviewer({
      baseUrl: 'http://review.local', apiKey: 'k',
      fetchImpl: async (_url, init) => {
        captured = init as { headers?: Record<string, string>; body?: string }
        return new Response(JSON.stringify(okBody), { status: 200 })
      },
    })
    await reviewer(input)
    const headers = captured.headers ?? {}
    expect(headers.cookie).toBeUndefined()
    expect(headers.authorization).toBeUndefined()
    expect(captured.body).toContain('单笔超过一万元的报销需要谁会签')
    expect(captured.body).toContain('第十条')
    expect(captured.body).toContain('doc-1#v2:2406a18880edbf4701ac683bcf75e3ad')
    expect(captured.body).toContain('citation_correctness')
    expect(captured.body).toContain('负向结论')
    expect(captured.body).not.toContain('Bearer ')
  })
  it('检索分数与文档标题随证据进入复核提示；低分噪音规则明示给复核器', async () => {
    let body = ''
    const reviewer = createHttpReviewer({
      baseUrl: 'http://review.local', apiKey: 'k',
      fetchImpl: async (_url, init) => {
        body = String(init.body ?? '')
        return new Response(JSON.stringify(okBody), { status: 200 })
      },
    })
    await reviewer({ ...input, hits: [{ ...hit, title: '差旅费报销制度', score: 0.016 }] })
    expect(body).toContain('标题=差旅费报销制度')
    expect(body).toContain('分数=0.016')
    expect(body).toContain('分数低于 0.1 的命中属于检索噪音')
  })
})
