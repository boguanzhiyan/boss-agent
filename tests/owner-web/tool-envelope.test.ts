import { describe, expect, it } from 'vitest'
import { BossAgentToolError, wrapToolError, wrapToolResult } from '../../plugins/boss-agent-web-ui/src/tool-envelope.js'

describe('Boss Agent tool envelope', () => {
  it('wraps a native tool business result into summary/facts/next', () => {
    const result = wrapToolResult('boss_agent_integration_publish_ontology', {
      connectionName: '零售 MySQL',
      ontologyVersion: 2,
      entityCount: 16,
    }) as Record<string, unknown>

    expect(result.ok).toBe(true)
    expect(result.summary).toContain('本体已发布')
    expect((result.next as string[])[0]).toContain('授权')
    expect((result.facts as Record<string, unknown>).value).toMatchObject({ ontologyVersion: 2, entityCount: 16 })
  })

  it('echoes scope-missing integrity counts into the publish summary (batch 2)', () => {
    const withGaps = wrapToolResult('boss_agent_integration_publish_ontology', {
      ontologyVersion: 2,
      integrity: { scopeLayer: { total: 3, missingScopeColumn: ['customers', 'coupons'] } },
    }) as { summary: string; facts: Record<string, unknown> }
    expect(withGaps.summary).toContain('完整性核对')
    expect(withGaps.summary).toContain('2/3')
    expect(withGaps.summary).toContain('customers')
    expect(withGaps.summary).toContain('DataScope')

    const withoutGaps = wrapToolResult('boss_agent_integration_publish_ontology', {
      ontologyVersion: 2,
      integrity: { scopeLayer: { total: 3, missingScopeColumn: [] } },
    }) as { summary: string }
    expect(withoutGaps.summary).toBe('本体已发布，Boss 的连接级只读权限已按发布流程处理。')
  })

  it('explains readable field capabilities in plain language', () => {
    const result = wrapToolResult('boss_agent_data_capabilities', { fieldCount: 3 }) as Record<string, unknown>

    expect(result.summary).toContain('数据访问范围')
    expect((result.next as string[]).join('')).toContain('日期时间字段可过滤，数值字段可求和，维度字段可分组')
    expect(JSON.stringify(result)).not.toMatch(/ontologyVersion|tableName|columnName/)
  })

  it('keeps an already-shaped envelope unchanged', () => {
    const envelope = { ok: true, summary: '已完成', facts: { count: 1 }, next: ['继续'] }
    expect(wrapToolResult('boss_agent_data_analyze', envelope)).toBe(envelope)
  })

  it('turns a denied permission into a stable actionable error', () => {
    const error = wrapToolError(new Error('当前专家缺少 analysis 技能绑定（错误码 capability-skill-denied）'))
    const envelope = JSON.parse(error.message) as {
      ok: boolean
      error: { code: string; summary: string; next: string; retry: boolean }
    }

    expect(envelope.ok).toBe(false)
    expect(envelope.error.code).toBe('capability-skill-denied')
    expect(envelope.error.next).toContain('AI 员工')
    expect(envelope.error.retry).toBe(false)
  })

  it('gives actionable mapping and connection approval errors without asking for chat confirmation', () => {
    const mapping = JSON.parse(wrapToolError(new Error(
      'mapping-draft-not-publishable：草案没有至少一个可发布实体。product：草案缺物理表（table）',
    )).message) as { error: { code: string; summary: string; next: string } }
    expect(mapping.error.code).toBe('mapping-draft-not-publishable')
    expect(mapping.error.summary).toContain('缺少可发布实体')
    expect(mapping.error.next).toContain('补全物理表')

    const connection = JSON.parse(wrapToolError(new Error('连接还没启用，请先完成启用确认')).message) as {
      error: { code: string; next: string }
    }
    expect(connection.error.code).toBe('connection-not-enabled')
    expect(connection.error.next).toContain('不要重复 discover_schema')
    expect(connection.error.next).toContain('不要重复发聊天授权询问')
  })

  it('tells the model not to duplicate the mapping publication card', () => {
    const result = wrapToolResult('boss_agent_integration_propose_mapping', { saved: true }) as Record<string, unknown>
    expect(result.summary).toContain('通过可发布性检查')
    expect((result.next as string[])[0]).toContain('不要重复请 Owner 点卡')
  })

  it('reparses an existing Boss Agent error envelope without losing fields', () => {
    const original = new BossAgentToolError('version-conflict', '版本已变化', {
      reason: '确认卡资源版本过期',
      next: '刷新后重新确认',
      retry: true,
    })
    const reparsed = wrapToolError(new Error(original.message))
    const envelope = JSON.parse(reparsed.message) as { error: Record<string, unknown> }

    expect(envelope.error).toMatchObject({
      code: 'version-conflict',
      reason: '确认卡资源版本过期',
      next: '刷新后重新确认',
      retry: true,
    })
  })
})
