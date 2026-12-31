import { randomUUID } from 'node:crypto'
import {
  DIALECTS,
  BOSS_AGENT_ACTION,
  BOSS_AGENT_TOOL,
  type AuthorizationDecision,
  type CallerContext,
  type EmployeeDefinition,
  type OwnerConnection,
  type OwnerPrincipal,
} from '@boss-agent/contracts'
import { AuditService } from '@boss-agent/audit'
import { analyzeNumericRows } from '@boss-agent/connector-sqlite'
import { GovernanceService } from '@boss-agent/governance'
import {
  createSqlPlanFromOntologyMapping,
  createStructuredPlanFromOntologyMapping,
  StructuredQueryError,
  stageForCode,
  type StructuredQueryStage,
  OwnerSessionAdapter,
  OwnerService,
  OwnerConnectionService,
  OwnerOperationJournal,
  type OwnerAnalysisExecuteInput,
  type OwnerStructuredQueryInput,
  type OwnerAnalysisExecutor,
  type OwnerCapabilityAdmin,
  type NativeMessageAuthorizationInput,
} from '@boss-agent/owner-web'
import type { BossAgentStorage } from '@boss-agent/storage'
import { TaskService } from '@boss-agent/workflow'

export class OwnerReadOnlyService implements OwnerAnalysisExecutor, OwnerCapabilityAdmin {
  private readonly governance: GovernanceService
  private readonly audit: AuditService
  private readonly tasks: TaskService
  private readonly now: () => Date

  constructor(
    private readonly storage: BossAgentStorage,
    private readonly owners: OwnerService,
    private readonly sessions: OwnerSessionAdapter,
    private readonly connections: OwnerConnectionService,
    private readonly journal: OwnerOperationJournal,
    options: { governance?: GovernanceService; now?: () => Date } = {},
  ) {
    this.governance = options.governance ?? new GovernanceService({ allowedSources: ['trusted-entry'] })
    this.audit = new AuditService(storage)
    this.tasks = new TaskService(storage, this.audit, {
      [BOSS_AGENT_TOOL.ownerDataAnalyze]: ['connectionId', 'scope', 'field'],
      [BOSS_AGENT_TOOL.ownerDataQuery]: ['connectionId'],
    })
    this.now = options.now ?? (() => new Date())
  }

  dataGrants(
    principal: OwnerPrincipal,
    employeeId: string,
    connectionIds: readonly string[],
    scopes: readonly string[],
  ): readonly { connectionId: string; scope: string; capabilityActive: boolean; approvalActive: boolean; skillActive: boolean; analysisSkillBound: boolean }[] {
    // native-tool-service 内部桥：成员对话面只读能力查询，活跃账号即可（矩阵 §4）。
    this.owners.assertActive(principal)
    const skill = this.storage.prepare<{ active: number }>(
      `SELECT active FROM boss_agent_owner_skill_switches WHERE tenant_id=? AND employee_id=? AND skill='analysis'`,
    ).get(principal.tenantId, employeeId)
    const employee = this.owners.getEmployee(principal, employeeId)
    const analysisSkillBound = employee?.skills.includes('analysis') === true
    const rows: { connectionId: string; scope: string; capabilityActive: boolean; approvalActive: boolean; skillActive: boolean; analysisSkillBound: boolean }[] = []
    for (const connectionId of connectionIds) {
      for (const scope of scopes) {
        const capability = this.storage.prepare<{ active: number }>(
          `SELECT active FROM boss_agent_owner_capability_current_policy
           WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
        ).get(principal.tenantId, principal.userId, employeeId, connectionId, scope)
        const approval = this.storage.prepare<{ status: string }>(
          `SELECT status FROM boss_agent_owner_query_approvals
           WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
        ).get(principal.tenantId, principal.userId, employeeId, connectionId, scope)
        rows.push({
          connectionId, scope,
          capabilityActive: capability?.active === 1,
          approvalActive: approval?.status === 'approved',
          skillActive: skill === undefined || skill.active === 1,
          analysisSkillBound,
        })
      }
    }
    return Object.freeze(rows)
  }

  grant(
    principal: OwnerPrincipal,
    input: { employeeId: string; connectionId: string; scope: string },
  ): { status: 'approved'; skills: readonly string[] } {
    this.owners.assertAdmin(principal)
    const employee = this.owners.getEmployee(principal, input.employeeId)
    const connection = this.owners.getConnection(principal, input.connectionId)
    if (!employee || employee.status !== 'published') throw new Error('employee-published-version-required')
    if (!employee.tools.includes('connection.query') || !employee.tools.includes('data.analyze')) {
      throw new Error('capability-tool-denied')
    }
    if (!employee.skills.includes('analysis')) throw new Error('capability-skill-denied')
    if (!connection || connection.status !== 'enabled') throw new Error('enabled-connection-required')
    if (!employee.connectionIds.includes(connection.connectionId)) throw new Error('employee-connection-binding-required')
    if (!employee.scopes.includes(input.scope)) throw new Error('capability-scope-denied')
    const timestamp = this.now().toISOString()
    this.storage.transaction((tx) => {
      tx.prepare(
        `INSERT INTO boss_agent_owner_capability_current_policy
          (tenant_id,user_id,employee_id,connection_id,scope,active,updated_at)
         VALUES (?,?,?,?,?,1,?)
         ON CONFLICT(tenant_id,user_id,employee_id,connection_id,scope)
         DO UPDATE SET active=1,updated_at=excluded.updated_at`,
      ).run(principal.tenantId, principal.userId, employee.employeeId, connection.connectionId, input.scope, timestamp)
      tx.prepare(
        `INSERT INTO boss_agent_owner_query_approvals
          (tenant_id,user_id,employee_id,connection_id,scope,status,updated_at)
         VALUES (?,?,?,?,?,'approved',?)
         ON CONFLICT(tenant_id,user_id,employee_id,connection_id,scope)
         DO UPDATE SET status='approved',updated_at=excluded.updated_at`,
      ).run(principal.tenantId, principal.userId, employee.employeeId, connection.connectionId, input.scope, timestamp)
      for (const skill of employee.skills) this.upsertSkill(tx, principal, employee.employeeId, skill, true, timestamp)
      this.appendAudit(tx, principal, 'authorization.grant', true, null, randomUUID())
    })
    return { status: 'approved', skills: employee.skills }
  }

  revoke(
    principal: OwnerPrincipal,
    input: { employeeId: string; connectionId: string; scope: string; kind: 'capability' | 'approval' },
  ): { revoked: boolean } {
    this.owners.assertAdmin(principal)
    const timestamp = this.now().toISOString()
    return this.storage.transaction((tx) => {
      const changed = input.kind === 'capability'
        ? tx.prepare(
            `UPDATE boss_agent_owner_capability_current_policy SET active=0,updated_at=?
             WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
          ).run(timestamp, principal.tenantId, principal.userId, input.employeeId, input.connectionId, input.scope)
        : input.kind === 'approval'
          ? tx.prepare(
              `UPDATE boss_agent_owner_query_approvals SET status='revoked',updated_at=?
               WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
            ).run(timestamp, principal.tenantId, principal.userId, input.employeeId, input.connectionId, input.scope)
          : (() => { throw new Error('authorization-kind-denied') })()
      this.appendAudit(tx, principal, `authorization.revoke.${input.kind}`, changed.changes === 1, null, randomUUID())
      return { revoked: changed.changes === 1 }
    })
  }

  setSkill(
    principal: OwnerPrincipal,
    input: { employeeId: string; skill: string; active: boolean },
  ): { active: boolean } {
    this.owners.assertAdmin(principal)
    const employee = this.owners.getEmployee(principal, input.employeeId)
    if (!employee || !employee.skills.includes(input.skill) || typeof input.active !== 'boolean') {
      throw new Error('capability-skill-denied')
    }
    this.storage.transaction((tx) => {
      this.upsertSkill(tx, principal, input.employeeId, input.skill, input.active, this.now().toISOString())
      this.appendAudit(tx, principal, 'authorization.skill', true, null, randomUUID())
    })
    return { active: input.active }
  }

  assertNativeMessageAuthorization(principal: OwnerPrincipal, input: NativeMessageAuthorizationInput): void {
    // native SSE/WS 逐帧授权：成员对话面，assertActive 实时读库；逐调用策略在下方兜底。
    this.owners.assertActive(principal)
    const login = this.storage.prepare<{
      session_id: string; tenant_id: string; user_id: string; expires_at: string
    }>(
      `SELECT session_id, tenant_id, user_id, expires_at FROM boss_agent_owner_login_sessions
       WHERE token_hash=? AND session_id=? AND tenant_id=? AND user_id=?`,
    ).get(
      input.loginTokenHash, input.loginSessionId, principal.tenantId, principal.userId,
    )
    if (!login || Date.parse(login.expires_at) <= this.now().getTime()) {
      throw new Error('boss-agent-login-required')
    }
    const session = this.sessions.assertCurrentSession(principal, input.employeeSessionId)
    if (session.harness_session_id !== input.harnessSessionId
      || session.runtime_generation !== input.runtimeGeneration) {
      throw new Error('runtime-generation-fenced')
    }
    const employee = this.owners.getEmployee(
      principal, session.employee_definition_id, session.employee_definition_version,
    )
    if (!employee || employee.status !== 'published') throw new Error('employee-published-version-required')
    for (const reference of toolReferences(input.frame)) {
      const [connectionId, scope] = reference.split('\u0000')
      const connection = connectionId ? this.owners.getConnection(principal, connectionId) : null
      const callId = `native-frame-${randomUUID()}`
      const args = { connectionId, scope }
      const caller = callerFor(principal, employee, this.now)
      const decision = this.governance.authorize({
        caller, toolName: BOSS_AGENT_TOOL.ownerDataAnalyze, arguments: args,
      })
      const capability = this.storage.prepare<{ active: number }>(
        `SELECT active FROM boss_agent_owner_capability_current_policy
         WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
      ).get(principal.tenantId, principal.userId, employee.employeeId, connectionId, scope)
      const approval = this.storage.prepare<{ status: string }>(
        `SELECT status FROM boss_agent_owner_query_approvals
         WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
      ).get(principal.tenantId, principal.userId, employee.employeeId, connectionId, scope)
      const skill = this.storage.prepare<{ active: number }>(
        `SELECT active FROM boss_agent_owner_skill_switches WHERE tenant_id=? AND employee_id=? AND skill='analysis'`,
      ).get(principal.tenantId, employee.employeeId)
      const code = !decision.permitted ? decision.code
        : !connection || connection.status !== 'enabled'
          || !employee.connectionIds.includes(connection.connectionId)
          || !employee.scopes.includes(scope)
          || capability?.active !== 1 || approval?.status !== 'approved'
          || skill?.active !== 1 || !employee.tools.includes('connection.query')
          || !employee.tools.includes('data.analyze') || !employee.skills.includes('analysis')
          ? 'capability-current-policy-denied' : undefined
      if (code) {
        this.auditDeny(principal, session.employee_session_id, callId, callId, args, code, decision)
        throw new Error(code)
      }
    }
  }


  async execute(principal: OwnerPrincipal, input: OwnerAnalysisExecuteInput): Promise<unknown> {
    return this.executeInternal(principal, input, false)
  }

  async executeNative(principal: OwnerPrincipal, input: OwnerAnalysisExecuteInput): Promise<unknown> {
    return this.executeInternal(principal, input, true)
  }

  private async executeInternal(
    principal: OwnerPrincipal,
    input: OwnerAnalysisExecuteInput,
    nativeCall: boolean,
  ): Promise<unknown> {
    // 两条入口共用本方法，鉴权分层不同（勿再写「admin 闸在网关矩阵层」概括 native 桥）：
    // - execute（owner RPC analysis/execute）：网关矩阵 ADMIN_ONLY 先过 assertAdmin；
    // - executeNative（/internal/boss-agent/runtime 内部桥）：bearer 桥令牌鉴权后在 cookie 认证之前
    //   分流，没有网关矩阵闸；真实闸为本处 assertActive + 下游逐调用治理策略
    //   （authorizeCurrent/authorizeQuery）+ 连接执行器 assertAdmin。
    // 批次 1 成员在治理策略行不可得且执行器保留 admin 闸，native 数据工具端到端 fail-closed，
    // 开通口径见 ISSUE-OMU-014（随批次 2 跨用户授权落地）。
    this.owners.assertActive(principal)
    const session = this.sessions.assertCurrentSession(principal, input.employeeSessionId)
    const employee = this.owners.getEmployee(
      principal, session.employee_definition_id, session.employee_definition_version,
    )
    const connection = this.owners.getConnection(principal, input.connectionId)
    if (!employee || employee.status !== 'published') throw new Error('employee-published-version-required')
    if (!connection || connection.status !== 'enabled') throw new Error('enabled-connection-required')
    if (!employee.connectionIds.includes(connection.connectionId)) throw new Error('employee-connection-binding-required')
    const field = requiredId(input.field, 'analysis-field-required')
    const scope = requiredId(input.scope, 'capability-scope-denied')
    const boundCall = nativeCall || input.ticket !== undefined
    const turnRequestId = boundCall ? requiredId(input.turnRequestId, 'capability-call-binding-required') : randomUUID()
    const runtimeCallId = boundCall ? requiredId(input.runtimeCallId, 'capability-call-binding-required') : randomUUID()
    const authorized = this.authorizeCurrent(principal, employee, connection, scope, session.employee_session_id, turnRequestId, runtimeCallId)
    const outcome = await this.journal.run({
      principal,
      action: 'analysis.execute',
      key: input.idempotencyKey,
      params: {
        employeeSessionId: session.employee_session_id,
        employeeDefinitionVersion: employee.version,
        connectionId: connection.connectionId,
        connectionVersion: connection.version,
        scope,
        field,
      },
      guardSuccess: tx => this.owners.assertActive(principal, tx),
    }, async () => {
      if (input.ticket) {
        this.sessions.authorizeCapabilityTicket(principal, {
          ticket: input.ticket,
          employeeSessionId: session.employee_session_id,
          turnRequestId,
          runtimeCallId,
        })
      } else {
        const ticket = this.sessions.issueCapabilityTicket(principal, {
          employeeSessionId: session.employee_session_id, turnRequestId, runtimeCallId,
        })
        this.sessions.authorizeCapabilityTicket(principal, {
          ticket: ticket.ticket,
          employeeSessionId: session.employee_session_id,
          turnRequestId,
          runtimeCallId,
        })
      }
      const task = this.tasks.start({
        callId: runtimeCallId,
        rootCallId: runtimeCallId,
        sessionId: session.employee_session_id,
        subject: principal.userId,
        tenant: principal.tenantId,
        toolName: BOSS_AGENT_TOOL.ownerDataAnalyze,
        arguments: { connectionId: connection.connectionId, scope, field },
        requestId: turnRequestId,
        authorizationDecision: authorized.decision,
        idempotencyKey: input.idempotencyKey,
      }, this.now())
      const result = await this.executeWithPlan(principal, connection, scope, field, input.entity)
      const analysis = analyzeNumericRows(result.rows, field, {
        connectionId: connection.connectionId,
        toolCallId: runtimeCallId,
        employeeDefinitionVersion: employee.version,
        queryStartedAt: result.provenance.queriedAt,
      }, this.now)
      this.tasks.finishSuccess(
        runtimeCallId, 'owner-analysis-succeeded', this.now(), turnRequestId,
        tx => this.owners.assertActive(principal, tx),
      )
      return {
        rows: result.rows,
        analysis,
        taskId: task.taskId,
        provenance: {
          ...result.provenance,
          employeeSessionId: session.employee_session_id,
          employeeDefinitionVersion: employee.version,
          turnRequestId,
          runtimeCallId,
        },
      }
    })
    this.owners.assertActive(principal)
    return outcome
  }

  async executeQueryNative(principal: OwnerPrincipal, input: OwnerStructuredQueryInput): Promise<unknown> {
    // native 结构化查询桥：成员可用；authorizeQuery 逐调用授权与连接/绑定校验不变。
    this.owners.assertActive(principal)
    const session = this.sessions.assertCurrentSession(principal, input.employeeSessionId)
    const employee = this.owners.getEmployee(
      principal, session.employee_definition_id, session.employee_definition_version,
    )
    const connection = this.owners.getConnection(principal, input.connectionId)
    if (!employee || employee.status !== 'published') throw new Error('employee-published-version-required')
    if (!connection || connection.status !== 'enabled') throw new Error('connection-not-found')
    if (!employee.connectionIds.includes(connection.connectionId)) throw new Error('connection-not-found')
    const turnRequestId = requiredId(input.turnRequestId, 'capability-call-binding-required')
    const runtimeCallId = requiredId(input.runtimeCallId, 'capability-call-binding-required')
    const authorized = this.authorizeQuery(principal, employee, connection, session.employee_session_id, turnRequestId, runtimeCallId)
    const operation = {
      principal,
      action: 'analysis.query',
      key: input.idempotencyKey,
      params: {
        employeeSessionId: session.employee_session_id,
        employeeDefinitionVersion: employee.version,
        connectionId: connection.connectionId,
        connectionVersion: connection.version,
      },
      guardSuccess: (tx: Pick<BossAgentStorage, 'prepare'>) => this.owners.assertActive(principal, tx),
    }
    const replay = this.journal.get(operation)
    if (replay !== null) {
      this.owners.assertActive(principal)
      if (replay.status === 'pending' || replay.status === 'unknown') throw new Error('query-in-progress')
      if (replay.status !== 'succeeded') throw new Error(replay.reason ?? 'query-failed')
      return replay.response
    }
    let queryFailure: string | undefined
    let queryError: unknown
    const outcome = await this.journal.run(operation, async () => {
      const ticket = this.sessions.issueCapabilityTicket(principal, {
        employeeSessionId: session.employee_session_id, turnRequestId, runtimeCallId,
      })
      this.sessions.authorizeCapabilityTicket(principal, {
        ticket: ticket.ticket, employeeSessionId: session.employee_session_id, turnRequestId, runtimeCallId,
      })
      const task = this.tasks.start({
        callId: runtimeCallId,
        rootCallId: runtimeCallId,
        sessionId: session.employee_session_id,
        subject: principal.userId,
        tenant: principal.tenantId,
        toolName: BOSS_AGENT_TOOL.ownerDataQuery,
        arguments: { connectionId: connection.connectionId },
        requestId: turnRequestId,
        authorizationDecision: authorized.decision,
        idempotencyKey: input.idempotencyKey,
      }, this.now())
      try {
        const result = await this.executeQueryWithPlan(principal, employee, connection, input.query)
        this.tasks.finishSuccess(
          runtimeCallId, 'owner-data-query-succeeded', this.now(), turnRequestId,
          tx => this.owners.assertActive(principal, tx),
        )
        return {
          resultKind: 'field-aggregation',
          rows: result.rows,
          outputColumns: result.outputColumns,
          source: {
            connectionId: connection.connectionId,
            ontologyVersion: result.ontologyVersion,
          },
          budget: {
            elapsedMs: result.elapsedMs,
            rowCount: result.rows.length,
            truncated: result.truncated,
          },
          auditId: task.taskId,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
        queryFailure = error instanceof Error ? error.message : 'query-failed'
        // 保留原始错误对象：StructuredQueryError 携带稳定 code，向上游
        // （插件数据网关、网关信封映射）暴露可机器判定的失败类别；
        // message 重建会丢失 code 并被兜底成 installation-failed。
        queryError = error
        // 1c 分层归因：把失败阶段（发现/映射、计划编译、执行）与命中的实体
        // 结构化写进审计失败消息，供黄金集断言与排障定位；不改变失败语义。
        const stage = this.stageForQueryFailure(error)
        const traceFields = queryTraceFields(input.query)
        this.tasks.finishFailure(
          runtimeCallId, queryFailure.slice(0, 240), 'owner-data-query-failed', this.now(), turnRequestId,
          tx => this.owners.assertActive(principal, tx),
          { stage, entity: input.query.entity, fields: traceFields },
        )
        throw error
      }
    })
    this.owners.assertActive(principal)
    if (outcome.status !== 'succeeded') {
      if (outcome.status === 'unknown') this.journal.reconcile(operation, { status: 'failed_no_side_effect' })
      throw queryError ?? new Error(queryFailure ?? outcome.reason ?? 'query-failed')
    }
    return outcome.response
  }

  /** 1c 分层归因：授权错误在鉴权阶段，StructuredQueryError 按 code 映射，其余归执行。 */
  private stageForQueryFailure(error: unknown): StructuredQueryStage {
    if (error instanceof StructuredQueryError) return error.stage
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith('capability-scope-denied') || message.startsWith('capability-tool-denied')
      || message.startsWith('capability-skill-denied') || message.startsWith('capability-current-policy-denied')) {
      return 'authorization'
    }
    return 'execution'
  }

  private resolveEntityDataScope(
    principal: OwnerPrincipal,
    employee: EmployeeDefinition,
    connection: OwnerConnection,
    capabilityScope: string,
    entity: string,
  ): { scopeColumn: string; scopeValues: readonly string[] } {
    const row = this.storage.prepare<{
      scope_property: string
      scope_values_json: string
      mode: string
      source_ontology_version: number
    }>(
      `SELECT scope_property, scope_values_json, mode, source_ontology_version
       FROM boss_agent_owner_entity_data_scope
       WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=?
         AND capability_scope=? AND entity_name=? AND status='active'`,
    ).get(
      principal.tenantId, principal.userId, employee.employeeId, connection.connectionId,
      capabilityScope, entity,
    )
    if (!row) throw new StructuredQueryError('data-scope-not-configured', '该实体还没有 Owner 确认的查看范围，暂不能查询。')
    if (row.mode === 'all') {
      throw new StructuredQueryError('scope-mode-not-supported', '该实体目前不支持查看全部数据。')
    }
    if (row.mode !== 'explicit-values') {
      throw new StructuredQueryError('validation-failed', '该实体的查看范围配置无效，请由 Owner 重新确认。')
    }
    const versionRow = this.storage.prepare<{ version: number }>(
      `SELECT MAX(v.version) AS version FROM boss_agent_ontology_versions v
       WHERE v.tenant=? AND v.source_connection_id=? AND v.revoked_at IS NULL`,
    ).get(principal.tenantId, connection.connectionId)
    if (!versionRow || versionRow.version !== row.source_ontology_version) {
      throw new StructuredQueryError('ontology-version-stale', '查看范围对应的本体版本已变化，请由 Owner 重新确认。')
    }
    const propertyRow = this.storage.prepare<{ column_name: string }>(
      `SELECT pm.column_name
       FROM boss_agent_ontology_entity_types et
       JOIN boss_agent_ontology_properties p ON p.entity_type_id=et.entity_type_id AND p.tenant=et.tenant
       JOIN boss_agent_ontology_entity_mappings em ON em.entity_type_id=et.entity_type_id AND em.tenant=et.tenant AND em.connection_id=?
       JOIN boss_agent_ontology_property_mappings pm ON pm.entity_mapping_id=em.mapping_id AND pm.tenant=et.tenant AND pm.property_id=p.property_id
       WHERE et.tenant=? AND et.name=? AND p.name=?
         AND et.review_status='published' AND em.review_status='published'
         AND p.review_status='published' AND pm.review_status='published'`,
    ).get(connection.connectionId, principal.tenantId, entity, row.scope_property)
    if (!propertyRow || !/^[A-Za-z_][A-Za-z0-9_$]{0,63}$/u.test(propertyRow.column_name)) {
      throw new StructuredQueryError('scope-property-not-published', '查看范围使用的字段已不可用，请由 Owner 重新确认。')
    }
    let values: unknown
    try { values = JSON.parse(row.scope_values_json) as unknown } catch {
      throw new StructuredQueryError('validation-failed', '查看范围的配置内容无效，请由 Owner 重新确认。')
    }
    if (!Array.isArray(values) || values.length === 0
      || values.some(value => typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(value))) {
      throw new StructuredQueryError('scope-values-invalid', '查看范围没有有效业务值，请由 Owner 重新确认。')
    }
    return { scopeColumn: propertyRow.column_name, scopeValues: values as readonly string[] }
  }

  private async executeQueryWithPlan(
    principal: OwnerPrincipal,
    employee: EmployeeDefinition,
    connection: OwnerConnection,
    query: import('@boss-agent/owner-web').StructuredQuery,
  ): Promise<{ rows: readonly Record<string, unknown>[]; outputColumns: readonly string[]; ontologyVersion: number; elapsedMs: number; truncated: boolean }> {
    const scope = employee.scopes.find((candidate) => this.hasActiveScope(principal, employee, connection, candidate))
    if (!scope) throw new Error('capability-scope-denied')
    if (!employee.tools.includes('connection.query') || !employee.tools.includes('data.analyze')
      || !employee.skills.includes('analysis')) throw new Error('capability-tool-denied')
    const caller = callerFor(principal, employee, this.now)
    const decision = this.governance.authorize({
      caller,
      toolName: BOSS_AGENT_TOOL.ownerDataQuery,
      arguments: { connectionId: connection.connectionId, scope },
    })
    if (!decision.permitted) throw new Error(decision.code)
    const dialect = connection.type === 'mysql' ? DIALECTS.mysql
      : connection.type === 'postgres' ? DIALECTS.postgres
        : connection.type === 'sqlite' ? DIALECTS.sqlite
          : undefined
    if (!dialect) {
      throw new StructuredQueryError('query-plan-denied', '当前连接类型不支持结构化业务查询。')
    }
    const compiled = createStructuredPlanFromOntologyMapping(this.storage, {
      tenantId: principal.tenantId,
      connectionId: connection.connectionId,
      query,
      scopes: [scope],
      dialect,
      ...this.resolveEntityDataScope(principal, employee, connection, scope, query.entity),
    })
    const started = this.now().getTime()
    const result = await this.connections.execute(principal, connection.connectionId, compiled.plan)
    return {
      rows: result.rows,
      outputColumns: compiled.outputColumns,
      ontologyVersion: compiled.ontologyVersion,
      elapsedMs: Math.max(0, this.now().getTime() - started),
      truncated: false,
    }
  }

  private hasActiveScope(
    principal: OwnerPrincipal,
    employee: EmployeeDefinition,
    connection: OwnerConnection,
    scope: string,
  ): boolean {
    const capability = this.storage.prepare<{ active: number }>(
      `SELECT active FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
    ).get(principal.tenantId, principal.userId, employee.employeeId, connection.connectionId, scope)
    const approval = this.storage.prepare<{ status: string }>(
      `SELECT status FROM boss_agent_owner_query_approvals
       WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
    ).get(principal.tenantId, principal.userId, employee.employeeId, connection.connectionId, scope)
    return capability?.active === 1 && approval?.status === 'approved'
  }

  private authorizeQuery(
    principal: OwnerPrincipal,
    employee: EmployeeDefinition,
    connection: OwnerConnection,
    employeeSessionId: string,
    turnRequestId: string,
    runtimeCallId: string,
  ): { decision: { authzDecisionId: string; policyVersion: string } } {
    const caller = callerFor(principal, employee, this.now)
    const scope = employee.scopes.find((candidate) => this.hasActiveScope(principal, employee, connection, candidate))
    if (!scope) throw new Error('capability-scope-denied')
    const decision = this.governance.authorize({
      caller,
      toolName: BOSS_AGENT_TOOL.ownerDataQuery,
      arguments: { connectionId: connection.connectionId, scope },
    })
    const skill = this.storage.prepare<{ active: number }>(
      `SELECT active FROM boss_agent_owner_skill_switches WHERE tenant_id=? AND employee_id=? AND skill='analysis'`,
    ).get(principal.tenantId, employee.employeeId)
    const code = !decision.permitted ? decision.code
      : skill?.active !== 1 ? 'capability-skill-denied'
        : undefined
    if (code) {
      this.denyCurrent(principal, employeeSessionId, runtimeCallId, turnRequestId, {
        connectionId: connection.connectionId,
      }, code, decision)
    }
    return { decision: { authzDecisionId: decision.authzDecisionId, policyVersion: decision.policyVersion } }
  }

  recoverInterrupted(): { operations: number; tasks: number } {
    return {
      operations: this.journal.recoverPending(),
      tasks: this.tasks.recoverInterrupted(this.now()),
    }
  }

  private authorizeCurrent(
    principal: OwnerPrincipal,
    employee: EmployeeDefinition,
    connection: OwnerConnection,
    scope: string,
    employeeSessionId: string,
    turnRequestId: string,
    runtimeCallId: string,
  ): { decision: { authzDecisionId: string; policyVersion: string } } {
    const caller = callerFor(principal, employee, this.now)
    const args = { connectionId: connection.connectionId, scope }
    if (!employee.tools.includes('connection.query') || !employee.tools.includes('data.analyze')) {
      this.denyCurrent(
        principal, employeeSessionId, runtimeCallId, turnRequestId, args, 'capability-tool-denied',
        this.governance.authorize({ caller, toolName: BOSS_AGENT_TOOL.ownerDataAnalyze, arguments: args }),
      )
    }
    const queryDecision = this.governance.authorize({ caller, toolName: BOSS_AGENT_TOOL.ownerConnectionQuery, arguments: args })
    const analysisDecision = this.governance.authorize({ caller, toolName: BOSS_AGENT_TOOL.ownerDataAnalyze, arguments: args })
    const deniedGovernance = [queryDecision, analysisDecision].find((decision) => !decision.permitted)
    if (deniedGovernance && !deniedGovernance.permitted) {
      this.auditDeny(principal, employeeSessionId, runtimeCallId, turnRequestId, args, deniedGovernance.code, deniedGovernance)
      throw new Error(deniedGovernance.code)
    }
    const skill = this.storage.prepare<{ active: number }>(
      `SELECT active FROM boss_agent_owner_skill_switches WHERE tenant_id=? AND employee_id=? AND skill='analysis'`,
    ).get(principal.tenantId, employee.employeeId)
    if (!employee.skills.includes('analysis') || skill?.active !== 1) {
      this.denyCurrent(principal, employeeSessionId, runtimeCallId, turnRequestId, args, 'capability-skill-denied', analysisDecision)
    }
    const capability = this.storage.prepare<{ active: number }>(
      `SELECT active FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
    ).get(principal.tenantId, principal.userId, employee.employeeId, connection.connectionId, scope)
    if (capability?.active !== 1) {
      this.denyCurrent(principal, employeeSessionId, runtimeCallId, turnRequestId, args, 'capability-current-policy-denied', analysisDecision)
    }
    const approval = this.storage.prepare<{ status: string }>(
      `SELECT status FROM boss_agent_owner_query_approvals
       WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
    ).get(principal.tenantId, principal.userId, employee.employeeId, connection.connectionId, scope)
    if (approval?.status !== 'approved') {
      this.denyCurrent(principal, employeeSessionId, runtimeCallId, turnRequestId, args, 'capability-approval-denied', analysisDecision)
    }
    if (!analysisDecision.permitted) throw new Error('capability-current-policy-denied')
    return { decision: { authzDecisionId: analysisDecision.authzDecisionId, policyVersion: analysisDecision.policyVersion } }
  }

  /**
   * SQL 型连接：先用已发布本体把 field 解析到真实物理列，再由 OwnerConnectionService
   * 走 adapter 的受控查询计划执行；表名、字段名和 SQL 都不接受来自模型。
   */
  private async executeWithPlan(
    principal: OwnerPrincipal,
    connection: OwnerConnection,
    scope: string,
    field: string,
    entity?: string,
  ) {
    if (connection.type !== 'mysql' && connection.type !== 'postgres') {
      return this.connections.execute(principal, connection.connectionId)
    }
    const mapped = createSqlPlanFromOntologyMapping(this.storage, {
      tenantId: principal.tenantId,
      connectionId: connection.connectionId,
      entity,
      field,
      scopes: [scope],
    })
    const result = await this.connections.execute(principal, connection.connectionId, mapped.plan)
    return {
      rows: result.rows,
      provenance: { ...result.provenance, ontologyVersion: mapped.ontologyVersion },
    }
  }

  private denyCurrent(
    principal: OwnerPrincipal,
    employeeSessionId: string,
    runtimeCallId: string,
    turnRequestId: string,
    args: Record<string, unknown>,
    code: string,
    decision: AuthorizationDecision,
  ): never {
    this.auditDeny(principal, employeeSessionId, runtimeCallId, turnRequestId, args, code, decision)
    throw new Error(code)
  }

  private auditDeny(
    principal: OwnerPrincipal,
    employeeSessionId: string,
    runtimeCallId: string,
    turnRequestId: string,
    args: Record<string, unknown>,
    code: string,
    decision: AuthorizationDecision,
  ): void {
    this.storage.transaction((tx) => {
      this.audit.append(tx, {
        kind: 'AUTH_DENIED',
        subject: principal.userId,
        tenant: principal.tenantId,
        toolName: BOSS_AGENT_TOOL.ownerDataAnalyze,
        callId: runtimeCallId,
        rootCallId: runtimeCallId,
        sessionId: employeeSessionId,
        denyCode: code,
        message: code,
        arguments: args,
        requestId: turnRequestId,
        policyVersion: decision.policyVersion,
        authzDecisionId: decision.authzDecisionId,
      }, this.now())
    })
  }

  private upsertSkill(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    employeeId: string,
    skill: string,
    active: boolean,
    timestamp: string,
  ): void {
    tx.prepare(
      `INSERT INTO boss_agent_owner_skill_switches (tenant_id,employee_id,skill,active,updated_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT(tenant_id,employee_id,skill) DO UPDATE SET active=excluded.active,updated_at=excluded.updated_at`,
    ).run(principal.tenantId, employeeId, skill, active ? 1 : 0, timestamp)
  }

  private appendAudit(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    callId: string,
  ): void {
    this.audit.append(tx, {
      kind: allowed ? 'AUTHORIZED' : 'AUTH_DENIED',
      subject: principal.userId,
      tenant: principal.tenantId,
      toolName: `boss_agent_owner_${action}`,
      callId,
      rootCallId: callId,
      denyCode,
      message: allowed ? 'allowed' : denyCode,
      arguments: {},
    }, this.now())
  }
}

function callerFor(principal: OwnerPrincipal, employee: EmployeeDefinition, now: () => Date): CallerContext {
  return Object.freeze({
    subject: principal.userId,
    tenant: principal.tenantId,
    dataScopes: Object.freeze([...employee.scopes]),
    permissions: Object.freeze([BOSS_AGENT_ACTION.ownerConnectionQuery, BOSS_AGENT_ACTION.ownerDataAnalyze]),
    source: 'trusted-entry' as const,
    subjectType: 'user' as const,
    // A.7：角色按库行真实角色传播，不再硬编码 owner；下游零消费者时仍保持审计语义诚实。
    roles: Object.freeze([principal.role]),
    caller: { type: 'owner-web-session', clientId: 'owner-web' },
    authContext: {
      issuer: 'boss-agent-web-ui',
      authenticatedAt: now().toISOString(),
      authMethod: 'owner-web-session',
    },
  })
}

const OWNED_NATIVE_TOOLS = new Set([
  'boss_agent_data_analyze',
  'boss_agent_data_query',
  'boss_agent_butler_connection_draft',
  'boss_agent_butler_employee_draft',
  'boss_agent_butler_binding_draft',
  'boss_agent_butler_status',
])

function toolReferences(frame: unknown): ReadonlySet<string> {
  const found = new Set<string>()
  const visit = (value: unknown, depth: number): void => {
    if (depth > 12 || typeof value !== 'object' || value === null) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const record = value as Record<string, unknown>
    const call = toolCallOf(record)
    if (call) {
      const args = call.arguments
      if (isPlainRecord(args)) {
        const connectionId = args.connectionId
        const scope = args.scope
        if (typeof connectionId === 'string' && connectionId.length > 0
          && typeof scope === 'string' && scope.length > 0) {
          found.add(`${connectionId}\u0000${scope}`)
        } else if (call.name === 'boss_agent_data_analyze' || call.name === 'boss_agent_data_query') {
          found.add('\u0000')
        }
      } else if (call.name === 'boss_agent_data_analyze' || call.name === 'boss_agent_data_query') {
        found.add('\u0000')
      }
    }
    for (const child of Object.values(record)) visit(child, depth + 1)
  }
  visit(frame, 0)
  return found
}

function toolCallOf(record: Record<string, unknown>): { name: string; arguments: unknown } | undefined {
  if (record.type === 'tool/call' && typeof record.name === 'string'
    && OWNED_NATIVE_TOOLS.has(record.name)) {
    return { name: record.name, arguments: record.arguments }
  }
  const data = record.data
  if (!isPlainRecord(data) || data.type !== 'tool/call'
    || typeof data.name !== 'string' || !OWNED_NATIVE_TOOLS.has(data.name)) return undefined
  return { name: data.name, arguments: data.arguments }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/u.test(value)) throw new Error(code)
  return value
}

/** 1c 分层归因：从结构化查询提取业务命名字段清单（不落物理列）。 */
function queryTraceFields(query: import('@boss-agent/owner-web').StructuredQuery): readonly string[] {
  const names = new Set<string>()
  for (const metric of query.metrics) names.add(metric.field)
  for (const filter of query.filters ?? []) names.add(filter.field)
  for (const group of query.groupBy ?? []) names.add(group)
  if (query.timeRange) names.add(query.timeRange.field)
  return [...names].slice(0, 16)
}
