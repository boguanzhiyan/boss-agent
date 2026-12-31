export class Gate1CapabilityPolicy {
  constructor(storage) {
    this.storage = storage
    this.storage.exec(`
      CREATE TABLE IF NOT EXISTS gate1_capability_current_policy (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,employee_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,scope TEXT NOT NULL,active INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,user_id,employee_id,connection_id,scope)
      );
      CREATE TABLE IF NOT EXISTS gate1_query_approvals (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,employee_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,scope TEXT NOT NULL,status TEXT NOT NULL,
        PRIMARY KEY(tenant_id,user_id,employee_id,connection_id,scope)
      );
      CREATE TABLE IF NOT EXISTS gate1_skill_switches (
        tenant_id TEXT NOT NULL,employee_id TEXT NOT NULL,skill TEXT NOT NULL,
        active INTEGER NOT NULL,PRIMARY KEY(tenant_id,employee_id,skill)
      );
    `)
  }

  setSkill(input, active, storage = this.storage) {
    storage.prepare(`
      INSERT INTO gate1_skill_switches (tenant_id,employee_id,skill,active) VALUES (?,?,?,?)
      ON CONFLICT(tenant_id,employee_id,skill) DO UPDATE SET active=excluded.active
    `).run(input.tenantId, input.employeeId, input.skill, active ? 1 : 0)
  }

  grant(input, storage = this.storage) {
    storage.prepare(`
      INSERT INTO gate1_capability_current_policy (tenant_id,user_id,employee_id,connection_id,scope,active)
      VALUES (?,?,?,?,?,1)
      ON CONFLICT(tenant_id,user_id,employee_id,connection_id,scope) DO UPDATE SET active=1
    `).run(input.tenantId, input.userId, input.employeeId, input.connectionId, input.scope)
    storage.prepare(`
      INSERT INTO gate1_query_approvals (tenant_id,user_id,employee_id,connection_id,scope,status)
      VALUES (?,?,?,?,?,'approved')
      ON CONFLICT(tenant_id,user_id,employee_id,connection_id,scope) DO UPDATE SET status='approved'
    `).run(input.tenantId, input.userId, input.employeeId, input.connectionId, input.scope)
  }

  setCapability(input, active, storage = this.storage) {
    storage.prepare('UPDATE gate1_capability_current_policy SET active=? WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?')
      .run(active ? 1 : 0, input.tenantId, input.userId, input.employeeId, input.connectionId, input.scope)
  }

  setApproval(input, approved, storage = this.storage) {
    storage.prepare('UPDATE gate1_query_approvals SET status=? WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?')
      .run(approved ? 'approved' : 'revoked', input.tenantId, input.userId, input.employeeId, input.connectionId, input.scope)
  }

  authorize(input) {
    for (const skill of input.skills) {
      const row = this.storage.prepare('SELECT active FROM gate1_skill_switches WHERE tenant_id=? AND employee_id=? AND skill=?')
        .get(input.tenantId, input.employeeId, skill)
      if (!row?.active) throw new Error('capability-skill-denied')
    }
    const capability = this.storage.prepare(`
      SELECT active FROM gate1_capability_current_policy
      WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?
    `).get(input.tenantId, input.userId, input.employeeId, input.connectionId, input.scope)
    if (!capability?.active) throw new Error('capability-current-policy-denied')
    const approval = this.storage.prepare(`
      SELECT status FROM gate1_query_approvals
      WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?
    `).get(input.tenantId, input.userId, input.employeeId, input.connectionId, input.scope)
    if (approval?.status !== 'approved') throw new Error('capability-approval-denied')
    return { capability: 'allowed', approval: 'approved', skills: 'enabled' }
  }
}
