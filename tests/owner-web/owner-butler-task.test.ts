import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { OWNER_CONFIRMATION_ACTION, type HumanOwnerActor } from '@boss-agent/contracts'
import { OwnerService } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const stores: BossAgentStorage[] = []

afterEach(() => {
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-task-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  const service = new OwnerService(storage)
  const initialized = service.initializeOwner('tenant-a', 'owner-a')
  service.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const principal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' as const }
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'owner-session-1' }
  return { service, storage, principal, actor }
}

function publishExpert(
  service: OwnerService,
  principal: Parameters<OwnerService['createEmployee']>[0],
  actor: HumanOwnerActor,
  employeeId = 'analyst',
) {
  service.createEmployee(principal, {
    employeeId,
    name: 'Analyst',
    skills: ['analysis'],
    scopes: ['metrics:read'],
    idempotencyKey: `create-${employeeId}`,
  })
  const version = service.getEmployee(principal, employeeId)?.version ?? 1
  const params = { employeeId, version, publish: true }
  const challenge = service.requestConfirmation(principal, actor, {
    action: OWNER_CONFIRMATION_ACTION.publishEmployee,
    resourceId: employeeId,
    resourceVersion: version,
    params,
  })
  service.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
  return service.publishEmployee(principal, {
    employeeId,
    resourceVersion: version,
    confirmationId: challenge.confirmation.confirmationId,
    nonce: challenge.nonce,
    actor,
    idempotencyKey: `publish-${employeeId}-v${version}`,
  })
}

function seedEmployeeSession(
  storage: BossAgentStorage,
  principal: { tenantId: string; userId: string },
  employeeId: string,
  employeeSessionId = `${employeeId}-session-1`,
): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_sessions
      (employee_session_id,harness_session_id,previous_harness_session_id,workspace_id,tenant_id,user_id,
       employee_definition_id,employee_definition_version,preset_id,runtime_generation,
       profile_version,harness_commit,state,created_at,updated_at)
     VALUES (?,?,NULL,'workspace',?,?,?,1,'standard','generation','profile','commit','active','now','now')`,
  ).run(employeeSessionId, `native-${employeeSessionId}`, principal.tenantId, principal.userId, employeeId)
}

function createTask(service: OwnerService, principal: Parameters<OwnerService['createButlerTask']>[0], key = 'task-1') {
  return service.createButlerTask(principal, {
    title: '整理季度财务摘要',
    brief: '已有连接 finance-db；用最近一个季度的账目数据整理摘要。',
    deliverable: '一份覆盖收入、成本、净利润的季度摘要',
    acceptanceCriteria: ['包含收入与成本', '数字与账目一致'],
    priority: 3,
    idempotencyKey: key,
  })
}

describe('butler task cards', () => {
  it('runs the full lifecycle: create, assign, blocked report, verify reopen, done report, verify done', () => {
    const { service, storage, principal, actor } = fixture()
    const employee = publishExpert(service, principal, actor)
    seedEmployeeSession(storage, principal, employee.employeeId)
    const state = service.enterButler(principal)
    expect(state.tasks).toEqual([])

    const task = createTask(service, principal)
    expect(task).toMatchObject({
      title: '整理季度财务摘要', status: 'open', priority: 3, createdByButler: true,
      assignedEmployeeId: null, result: null,
    })
    expect(task.acceptanceCriteria).toEqual(['包含收入与成本', '数字与账目一致'])

    const assigned = service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: employee.employeeId, employeeSessionId: 'analyst-session-1',
    })
    expect(assigned.status).toBe('assigned')
    expect(assigned.assignedEmployeeId).toBe('analyst')
    expect(assigned.assignedEmployeeSessionId).toBe('analyst-session-1')

    const blocked = service.reportButlerTask(principal, {
      taskId: task.taskId, outcome: 'blocked', summary: '缺少上月账目',
      reason: 'finance-db 没有上月数据',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'analyst-session-1',
    })
    expect(blocked.status).toBe('blocked')

    // Blocked tasks do not accept reports until reopened; boss cancels or the
    // flow continues only after a decision. Simulate the decision by verify path:
    // blocked -> verify is rejected (only reported_done can be verified).
    expect(() => service.verifyButlerTask(principal, { taskId: task.taskId, accepted: true }))
      .toThrow('butler-task-reported-done-required')
    // Expert may re-report once the boss marks it running again — domain exposes
    // no direct unblock; the boss re-assigns via a fresh report cycle only after
    // verify. Cancel and recreate to prove the blocked branch is a decision point.
    const cancelled = service.cancelButlerTask(principal, { taskId: task.taskId, reason: '改用新账目连接' })
    expect(cancelled.status).toBe('cancelled')
    expect(() => service.reportButlerTask(principal, {
      taskId: task.taskId, outcome: 'done', summary: 'done',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'analyst-session-1',
    })).toThrow('butler-task-active-required')

    // Fresh card to the terminal done path.
    const task2 = createTask(service, principal, 'task-2')
    service.assignButlerTask(principal, {
      taskId: task2.taskId, employeeId: employee.employeeId, employeeSessionId: 'analyst-session-1',
    })
    const reported = service.reportButlerTask(principal, {
      taskId: task2.taskId, outcome: 'done', summary: '摘要已完成',
      deliverableRef: 'reports/q3-summary.md',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'analyst-session-1',
    })
    expect(reported.status).toBe('reported_done')
    expect(reported.result).toMatchObject({ summary: '摘要已完成', deliverableRef: 'reports/q3-summary.md' })

    // Boss rejects first: back to running, expert re-reports.
    const rejected = service.verifyButlerTask(principal, {
      taskId: task2.taskId, accepted: false, note: '成本数字对不上',
    })
    expect(rejected.status).toBe('running')
    const reportedAgain = service.reportButlerTask(principal, {
      taskId: task2.taskId, outcome: 'done', summary: '已修正成本数字',
      deliverableRef: 'reports/q3-summary.md',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'analyst-session-1',
    })
    expect(reportedAgain.status).toBe('reported_done')
    const done = service.verifyButlerTask(principal, { taskId: task2.taskId, accepted: true })
    expect(done.status).toBe('done')

    // Butler state now exposes both cards with terminal states.
    const state2 = service.enterButler(principal)
    expect(state2.tasks.map(t => t.status).sort()).toEqual(['cancelled', 'done'])
  })

  it('is idempotent on create and rejects parameter replays with different payloads', () => {
    const { service, principal, actor } = fixture()
    const task = createTask(service, principal)
    expect(service.createButlerTask(principal, {
      title: '整理季度财务摘要',
      brief: '已有连接 finance-db；用最近一个季度的账目数据整理摘要。',
      deliverable: '一份覆盖收入、成本、净利润的季度摘要',
      acceptanceCriteria: ['包含收入与成本', '数字与账目一致'],
      priority: 3,
      idempotencyKey: 'task-1',
    }).taskId).toBe(task.taskId)
    expect(() => service.createButlerTask(principal, {
      ...createInput(), idempotencyKey: 'task-1',
      title: '不同的任务',
    })).toThrow('idempotency-parameter-conflict')
    // Only one card was created.
    expect(service.enterButler(principal).tasks).toHaveLength(1)
  })

  it('rejects assignment to the butler itself, unpublished employees and unowned sessions', () => {
    const { service, storage, principal, actor } = fixture()
    const employee = publishExpert(service, principal, actor)
    seedEmployeeSession(storage, principal, employee.employeeId)
    const task = createTask(service, principal)

    expect(() => service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: 'ai-butler', employeeSessionId: 'butler-session',
    })).toThrow('butler-task-employee-denied')

    service.createEmployee(principal, {
      employeeId: 'draft-worker', name: 'Draft', idempotencyKey: 'create-draft',
    })
    expect(() => service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: 'draft-worker', employeeSessionId: 'draft-session',
    })).toThrow('published-employee-definition-required')

    expect(() => service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: employee.employeeId, employeeSessionId: 'not-my-session',
    })).toThrow('session-ownership-denied')

    // A session row belonging to another employee definition is also denied.
    seedEmployeeSession(storage, principal, 'other-employee', 'other-session')
    expect(() => service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: employee.employeeId, employeeSessionId: 'other-session',
    })).toThrow('session-ownership-denied')

    // Double assign is a no-op replay when it targets the same expert session,
    // and rejected once the card left open with any other target.
    const replay = service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: employee.employeeId, employeeSessionId: 'analyst-session-1',
    })
    expect(replay.taskId).toBe(task.taskId)
    expect(replay.status).toBe('assigned')
    expect(() => service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: employee.employeeId, employeeSessionId: 'analyst-session-2',
    })).toThrow('butler-task-open-required')
    expect(() => service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: 'other-expert', employeeSessionId: 'analyst-session-1',
    })).toThrow('butler-task-open-required')
  })

  it('fences expert reports to the assigned employee session and validates outcomes', () => {
    const { service, storage, principal, actor } = fixture()
    const employee = publishExpert(service, principal, actor)
    seedEmployeeSession(storage, principal, employee.employeeId)
    const task = createTask(service, principal)
    service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: employee.employeeId, employeeSessionId: 'analyst-session-1',
    })

    // Another expert (or session) cannot report someone else's card.
    seedEmployeeSession(storage, principal, 'other-expert', 'other-session')
    expect(() => service.reportButlerTask(principal, {
      taskId: task.taskId, outcome: 'done', summary: '越权上报',
      actingEmployeeId: 'other-expert', actingEmployeeSessionId: 'other-session',
    })).toThrow('butler-task-assignment-mismatch')
    expect(() => service.reportButlerTask(principal, {
      taskId: task.taskId, outcome: 'done', summary: '会话不匹配',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'not-my-session',
    })).toThrow('butler-task-assignment-mismatch')

    // blocked requires a reason; done requires nothing but must be a valid outcome.
    expect(() => service.reportButlerTask(principal, {
      taskId: task.taskId, outcome: 'blocked', summary: '受阻',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'analyst-session-1',
    })).toThrow('butler-task-blocked-reason-required')
    expect(() => service.reportButlerTask(principal, {
      taskId: task.taskId, outcome: 'paused', summary: '非法状态',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'analyst-session-1',
    })).toThrow('butler-task-outcome-invalid')

    // Boss verify cannot be skipped: done requires verify, and a cancelled card
    // never reaches done.
    const cancelled = service.cancelButlerTask(principal, { taskId: task.taskId, reason: '不再需要' })
    expect(cancelled.status).toBe('cancelled')
    expect(() => service.verifyButlerTask(principal, { taskId: task.taskId, accepted: true }))
      .toThrow('butler-task-reported-done-required')
  })

  it('records task transitions in the event log with actor attribution', () => {
    const { service, storage, principal, actor } = fixture()
    const employee = publishExpert(service, principal, actor)
    seedEmployeeSession(storage, principal, employee.employeeId)
    const task = createTask(service, principal)
    service.assignButlerTask(principal, {
      taskId: task.taskId, employeeId: employee.employeeId, employeeSessionId: 'analyst-session-1',
    })
    service.reportButlerTask(principal, {
      taskId: task.taskId, outcome: 'done', summary: '完成',
      actingEmployeeId: 'analyst', actingEmployeeSessionId: 'analyst-session-1',
    })
    service.verifyButlerTask(principal, { taskId: task.taskId, accepted: true, note: '验收通过' })
    const events = storage.prepare<{ transition: string; actor: string }>(
      'SELECT transition,actor FROM boss_agent_owner_butler_task_events WHERE task_id=? ORDER BY rowid',
    ).all(task.taskId)
    expect(events.map(event => `${event.transition}:${event.actor}`)).toEqual([
      'created:butler', 'assigned:butler', 'reported_done:expert:analyst', 'done:butler',
    ])
  })
})

function createInput() {
  return {
    title: '整理季度财务摘要',
    brief: '已有连接 finance-db；用最近一个季度的账目数据整理摘要。',
    deliverable: '一份覆盖收入、成本、净利润的季度摘要',
    acceptanceCriteria: ['包含收入与成本', '数字与账目一致'],
    priority: 3,
  }
}
