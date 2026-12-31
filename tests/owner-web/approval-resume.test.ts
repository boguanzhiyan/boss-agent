import { describe, expect, it } from 'vitest'
import {
  addedCardKeys,
  canSubmitConnectionResume,
  connectionResumeInstruction,
  flowsForSession,
} from '../../plugins/boss-agent-web-ui/src/client/approval-resume.js'

describe('connection resume scheduling', () => {
  it('does not rerun discovery or mapping once the flow reached publication', () => {
    for (const step of ['mapping-proposed', 'ontology-published', 'capabilities-published']) {
      expect(connectionResumeInstruction('inventory-mysql', step)).toBeUndefined()
    }
  })

  it('uses the existing schema snapshot and only submits mapping at schema-discovered', () => {
    const instruction = connectionResumeInstruction('inventory-mysql', 'schema-discovered')!
    expect(instruction).toContain('结构快照已经存在')
    expect(instruction).toContain('不要重复 discover_schema')
    expect(instruction).toContain('propose_mapping')
  })

  it('resumes from the tested step without repeating test or discovery', () => {
    const instruction = connectionResumeInstruction('inventory-mysql', 'connection-tested')!
    expect(instruction).toContain('连接测试已完成')
    expect(instruction).toContain('discover_schema')
    expect(instruction).not.toContain('test_connection')
  })

  it('waits for the running turn, pending question, queued messages and input kit', () => {
    const idle = {
      running: false,
      pendingInteraction: null,
      pendingSubmissions: [],
      inputAvailable: true,
    }
    expect(canSubmitConnectionResume(idle)).toBe(true)
    expect(canSubmitConnectionResume({ ...idle, running: true })).toBe(false)
    expect(canSubmitConnectionResume({ ...idle, running: undefined })).toBe(false)
    expect(canSubmitConnectionResume({ ...idle, pendingInteraction: { kind: 'question' } })).toBe(false)
    expect(canSubmitConnectionResume({ ...idle, pendingSubmissions: [{ requestId: 'queued' }] })).toBe(false)
    expect(canSubmitConnectionResume({ ...idle, inputAvailable: false })).toBe(false)
  })

  it('shows publication flows only in the Butler conversation that created them', () => {
    const flows = [
      { connectionId: 'mine', createdBy: 'butler:session-a' },
      { connectionId: 'other', createdBy: 'butler:session-b' },
      { connectionId: 'legacy' },
    ]
    expect(flowsForSession(flows, 'session-a').map(flow => flow.connectionId)).toEqual(['mine'])
    expect(flowsForSession(flows, 'session-b').map(flow => flow.connectionId)).toEqual(['other'])
    expect(flowsForSession(flows, undefined)).toEqual([])
  })

  it('detects newly appearing stage cards so stale status text can be cleared', () => {
    expect(addedCardKeys(
      ['draft:connection-1'],
      ['draft:connection-1', 'publish:inventory'],
    )).toEqual(['publish:inventory'])
    expect(addedCardKeys(['draft:connection-1'], [])).toEqual([])
  })
})
