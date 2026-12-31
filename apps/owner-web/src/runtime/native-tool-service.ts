import { createHash } from 'node:crypto'
import type { OwnerAnalysisExecutor, OwnerCapabilityAdmin } from '../analysis/ports.js'
import type { OwnerConnectionService } from '../connections/connection-service.js'
import type { OwnerService } from '../domain/owner-service.js'
import type { PluginInstanceService } from '../domain/plugin-instance-service.js'
import type { OwnerSessionAdapter } from '../session/session-adapter.js'
import type { IntegrationFlowService } from '../integration/integration-flow-service.js'
import { OWNER_CONFIRMATION_ACTION, type HumanOwnerActor, type OwnerPrincipal } from '@boss-agent/contracts'

/**
 * REQ-PLG-016 用户级加载过滤：会话投影里的插件可见性真相源。实现只允许
 * PluginInstanceService（按 (tenant,user) 隔离的实例表）——投影里的插件清单
 * 必须来自服务端派生身份，客户端与模型输入不参与。
 */
export interface PluginVisibilitySource {
  list(principal: { readonly tenantId: string; readonly userId: string }): readonly {
    readonly instanceId: string
    readonly packageName: string
    readonly version: string
    readonly enabled: boolean
    readonly status: string
  }[]
}

export class OwnerNativeToolService {
  constructor(
    private readonly sessions: OwnerSessionAdapter,
    private readonly analysis: OwnerAnalysisExecutor & OwnerCapabilityAdmin,
    private readonly owners: OwnerService,
    private readonly connections: OwnerConnectionService,
    /** EIP P5 接入引导（未装配时 integration/* 工具不可用）。 */
    private readonly integration?: IntegrationFlowService,
    /** REQ-PLG-016（未装配时投影不带 plugins 字段——加载过滤 fail-closed 为空清单）。 */
    private readonly plugins?: PluginVisibilitySource,
  ) {}

  projection(sessionId: string): Record<string, unknown> {
    const context = this.sessions.nativeRuntimeProjection(requiredText(sessionId, 'native-session-id-invalid'))
    if (!context) return { mapped: false }
    return {
      mapped: true,
      employeeDefinitionId: context.projection.employeeDefinitionId,
      employeeDefinitionVersion: context.projection.employeeDefinitionVersion,
      runtimeGeneration: context.projection.runtimeGeneration,
      snapshot: context.projection.snapshot,
      plugins: this.visiblePlugins(context.principal),
    }
  }

  /**
   * 当前会话用户可见且启用的插件实例。异常一律返回空清单（fail-closed）：
   * 读不到真相源时宁可让模型看不到任何插件，也不展示未经验证的清单。
   * 字段只含人话展示所需三项，凭证引用/配置引用不进投影。
   */
  private visiblePlugins(principal: OwnerPrincipal): Array<{
    instanceId: string
    packageName: string
    version: string
  }> {
    if (!this.plugins) return []
    try {
      return this.plugins.list(principal)
        .filter(instance => instance.enabled && instance.status === 'enabled')
        .map(instance => ({
          instanceId: instance.instanceId,
          packageName: instance.packageName,
          version: instance.version,
        }))
    } catch {
      return []
    }
  }

  dataCapabilities(sessionId: string, options: { connectionId?: string; query?: string; detail?: string } = {}): Record<string, unknown> {
    const context = this.sessions.nativeRuntimeProjection(requiredText(sessionId, 'native-session-id-invalid'))
    if (!context) throw new Error('session-ownership-denied')
    const employee = this.owners.getEmployee(
      context.principal,
      context.projection.employeeDefinitionId,
      context.projection.employeeDefinitionVersion,
    )
    if (!employee) throw new Error('employee-version-not-found')
    const latest = this.owners.getPublishedEmployee(context.principal, employee.employeeId)
    const versionDrift = latest !== null && latest.version > employee.version
      ? {
          currentSessionVersion: employee.version,
          latestPublishedVersion: latest.version,
          action: 'Open a new expert conversation on the latest published version before answering data-access questions.',
        }
      : null
    const connections = employee.connectionIds
      .map(connectionId => this.owners.getConnection(context.principal, connectionId))
      .filter((connection): connection is NonNullable<typeof connection> => connection !== null)
    const requestedConnectionId = options.connectionId === undefined
      ? undefined
      : requiredText(options.connectionId, 'connection-id-invalid')
    if (requestedConnectionId !== undefined && !employee.connectionIds.includes(requestedConnectionId)) {
      throw new Error('connection-not-found')
    }
    const grants = this.analysis.dataGrants(
      context.principal, employee.employeeId, [...employee.connectionIds], [...employee.scopes],
    ).filter(grant => grant.capabilityActive && grant.approvalActive && grant.skillActive && grant.analysisSkillBound)
    const catalog = this.dataCatalog(context.principal, employee.connectionIds, requestedConnectionId)
    const keyword = options.query === undefined ? '' : requiredText(options.query, 'validation-failed').trim()
    const matches = keyword.length === 0
      ? catalog
      : catalog.filter(field => `${field.entity} ${field.field} ${field.displayName ?? ''} ${field.description ?? ''}`
        .toLowerCase()
        .includes(keyword.toLowerCase()))
    const detail = options.detail ?? 'summary'
    if (detail !== 'summary' && detail !== 'entities' && detail !== 'fields') throw new Error('validation-failed')
    const result: Record<string, unknown> = {
      employeeId: employee.employeeId,
      definitionVersion: employee.version,
      versionDrift,
      connections: connections.map(connection => ({
        connectionId: connection.connectionId,
        type: connection.type,
        status: connection.status,
      })),
      activeGrants: grants,
      fieldCount: catalog.length,
      matchCount: matches.length,
      detail,
    }
    if (detail !== 'summary') {
      if (detail === 'fields') {
        result.dataCatalog = matches.map(field => ({
          entity: field.entity,
          field: field.field,
          displayName: field.displayName,
          description: field.description,
          physicalType: field.physicalType,
          selectable: field.selectable,
          filterable: field.filterable,
          groupable: field.groupable,
          aggregatable: field.aggregatable,
          sortable: field.sortable,
          detailVisible: field.detailVisible,
        }))
      } else {
        result.ontologyOverview = this.ontologyOverview(
          context.principal,
          employee.connectionIds,
          requestedConnectionId,
          keyword,
          matches,
        )
      }
    }
    return result
  }

  /**
   * 已发布本体里可查询的 {entity, field} 组合。只暴露实体和业务字段，
   * 物理表列只留服务端，避免模型猜物理列名。
   */
  private dataCatalog(
    principal: OwnerPrincipal,
    connectionIds: readonly string[],
    connectionId?: string,
  ): {
    connectionId: string
    entity: string
    field: string
    displayName: string | null
    description: string | null
    physicalType: string
    selectable: boolean
    filterable: boolean
    groupable: boolean
    aggregatable: boolean
    sortable: boolean
    detailVisible: boolean
    ontologyVersion: number
  }[] {
    const catalog: {
      connectionId: string
      entity: string
      field: string
      displayName: string | null
      description: string | null
      physicalType: string
      selectable: boolean
      filterable: boolean
      groupable: boolean
      aggregatable: boolean
      sortable: boolean
      detailVisible: boolean
      ontologyVersion: number
    }[] = []
    const targets = connectionId === undefined ? connectionIds : [connectionId]
    for (const target of targets) {
      const rows = this.owners.listPublishedOntologyFields(principal, target)
      const overview = this.owners.listPublishedOntologyOverview(this.owners.storageForRead, principal, target)
      const dictionary = new Map<string, { displayName: string | null; description: string | null }>()
      for (const entity of overview?.entities ?? []) {
        for (const property of entity.properties) {
          dictionary.set(`${entity.entity}.${property.field}`, {
            displayName: entity.displayName,
            description: property.description,
          })
        }
      }
      for (const row of rows) {
        const label = dictionary.get(`${row.entity}.${row.field}`)
        catalog.push({
          connectionId: target,
          entity: row.entity,
          field: row.field,
          displayName: label?.displayName ?? null,
          description: label?.description ?? null,
          physicalType: row.physicalType,
          selectable: row.selectable,
          filterable: row.filterable,
          groupable: row.groupable,
          aggregatable: row.aggregatable,
          sortable: row.sortable,
          detailVisible: row.detailVisible,
          ontologyVersion: row.ontologyVersion,
        })
      }
    }
    return catalog
  }

  /** 业务概览只给匹配实体及其字段，保留关系说明，不重复完整字段目录。 */
  private ontologyOverview(
    principal: OwnerPrincipal,
    connectionIds: readonly string[],
    connectionId: string | undefined,
    keyword: string,
    matches: readonly { connectionId: string; entity: string; field: string }[],
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    const matchKeys = new Set(matches.map(match => `${match.connectionId}:${match.entity}`))
    const targets = connectionId === undefined ? connectionIds : [connectionId]
    for (const target of targets) {
      const overview = this.owners.listPublishedOntologyOverview(this.owners.storageForRead, principal, target)
      if (overview === null) continue
      const entities = overview.entities
        .filter(entity => keyword.length === 0
          || matchKeys.has(`${target}:${entity.entity}`)
          || `${entity.entity} ${entity.displayName} ${entity.description ?? ''}`.toLowerCase().includes(keyword.toLowerCase()))
        .map(entity => ({
          entity: entity.entity,
          displayName: entity.displayName,
          description: entity.description,
          properties: entity.properties.map(property => ({
            field: property.field,
            description: property.description,
            numeric: property.numeric,
          })),
        }))
      result[target] = {
        ontologyVersion: overview.ontologyVersion,
        entities,
        relationships: keyword.length === 0 ? overview.relationships : overview.relationships.filter(relationship =>
          entities.some(entity => entity.entity === relationship.source || entity.entity === relationship.target)),
      }
    }
    return result
  }

  async analyze(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.sessions.nativeRuntimeContext(sessionId)
    if (!context) throw new Error('session-ownership-denied')
    const turn = input.turn
    if (!Number.isSafeInteger(turn) || (turn as number) < 1) throw new Error('native-turn-invalid')
    const runtimeCallId = requiredText(input.callId, 'native-call-id-invalid')
    const turnRequestId = `harness-turn:${sessionId}:${turn}`
    return this.analysis.executeNative(context.principal, {
      employeeSessionId: context.employeeSessionId,
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
      scope: requiredText(input.scope, 'capability-scope-denied'),
      field: requiredText(input.field, 'analysis-field-required'),
      ...input.entity === undefined ? {} : { entity: requiredText(input.entity, 'analysis-entity-invalid') },
      idempotencyKey: `native-${createHash('sha256').update(`${sessionId}:${turnRequestId}:${runtimeCallId}`).digest('hex')}`,
      turnRequestId,
      runtimeCallId,
    })
  }

  async query(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.sessions.nativeRuntimeContext(sessionId)
    if (!context) throw new Error('session-ownership-denied')
    const turn = input.turn
    if (!Number.isSafeInteger(turn) || (turn as number) < 1) throw new Error('native-turn-invalid')
    const runtimeCallId = requiredText(input.callId, 'native-call-id-invalid')
    const turnRequestId = `harness-turn:${sessionId}:${turn}`
    const query = input.query
    if (!query || typeof query !== 'object' || Array.isArray(query)) throw new Error('query-plan-denied')
    return this.analysis.executeQueryNative(context.principal, {
      employeeSessionId: context.employeeSessionId,
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
      query: query as Parameters<typeof this.analysis.executeQueryNative>[1]['query'],
      idempotencyKey: `native-${createHash('sha256').update(`${sessionId}:${turnRequestId}:${runtimeCallId}`).digest('hex')}`,
      turnRequestId,
      runtimeCallId,
    })
  }

  butlerState(sessionId: string): unknown {
    return this.owners.getButlerState(this.butlerContext(sessionId).principal)
  }

  async createButlerConnectionDraft(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId)
    const call = nativeCall(input, sessionId)
    const type = requiredText(input.type, 'connection-type-denied')
    if (type !== 'http' && type !== 'sqlite' && type !== 'mysql' && type !== 'postgres') throw new Error('connection-type-denied')
    const config = record(input.config, 'connection-config-invalid')
    assertNoSecrets(config)
    const connectionId = requiredText(input.connectionId, 'connection-id-invalid')
    const connection = await this.connections.createConnection(context.principal, {
      connectionId,
      type,
      config,
      idempotencyKey: `${call.key}:connection`,
    })
    const draft = this.owners.createButlerDraft(context.principal, {
      kind: OWNER_CONFIRMATION_ACTION.enableConnection,
      resourceId: connection.connectionId,
      resourceVersion: connection.version,
      payload: { connectionId: connection.connectionId },
      idempotencyKey: `${call.key}:approval`,
    })
    return { connection, draft, approvalRequired: true }
  }

  createButlerEmployeeDraft(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId)
    const call = nativeCall(input, sessionId)
    const employee = this.owners.createEmployee(context.principal, {
      employeeId: requiredText(input.employeeId, 'employee-id-invalid'),
      name: requiredText(input.name, 'employee-name-required'),
      persona: requiredText(input.persona, 'employee-persona-required'),
      skills: stringArray(input.skills),
      tools: stringArray(input.tools),
      scopes: stringArray(input.scopes),
      idempotencyKey: `${call.key}:employee`,
    })
    const draft = this.owners.createButlerDraft(context.principal, {
      kind: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: employee.employeeId,
      resourceVersion: employee.version,
      payload: { employeeId: employee.employeeId },
      idempotencyKey: `${call.key}:approval`,
    })
    return { employee, draft, approvalRequired: true }
  }

  createButlerBindingDraft(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId)
    const call = nativeCall(input, sessionId)
    const employeeId = requiredText(input.employeeId, 'employee-id-invalid')
    const connectionId = requiredText(input.connectionId, 'connection-id-invalid')
    const employee = this.owners.getEmployee(context.principal, employeeId)
    if (!employee) throw new Error('employee-version-not-found')
    const connection = this.owners.getConnection(context.principal, connectionId)
    if (!connection) throw new Error('connection-not-found')
    const draft = this.owners.createButlerDraft(context.principal, {
      kind: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
      resourceId: employeeId,
      resourceVersion: employee.version,
      payload: { connectionId, connectionVersion: connection.version },
      idempotencyKey: `${call.key}:binding-approval`,
    })
    return { employee, connection, draft, approvalRequired: true }
  }

  /**
   * 行级范围配置：工具只接受业务对象和 Owner 本人选出的允许值（来自 Owner
   * 工具参数，不是模型从用户消息里猜出的范围列或本体版本）。本体版本、
   * 属性物理列和值合法性全部由 OwnerService 从已发布本体和服务端配置派生。
   */
  draftDataScope(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId)
    const call = nativeCall(input, sessionId)
    const employeeId = requiredText(input.employeeId, 'employee-id-invalid')
    const connectionId = requiredText(input.connectionId, 'connection-id-invalid')
    const scope = record(input.scope, 'data-scope-invalid')
    const capabilityScope = requiredText(scope.capabilityScope, 'capability-scope-invalid')
    const entityName = requiredText(scope.entityName, 'entity-name-invalid')
    const scopeProperty = requiredText(scope.scopeProperty, 'scope-property-invalid')
    const allowedValues = stringArray(scope.allowedValues)
    const mode = requiredText(scope.mode, 'scope-mode-invalid')
    if (mode !== 'explicit-values' && mode !== 'all') throw new Error('scope-mode-invalid')
    const config = this.owners.draftDataScope(context.principal, {
      employeeId, connectionId, capabilityScope, entityName,
      scopeProperty, mode, allowedValues,
      idempotencyKey: `${call.key}:data-scope-draft`,
    })
    return { scope: config, approvalRequired: true }
  }

  private dataScopeExecutionInput(input: Record<string, unknown>) {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId)
    const call = nativeCall(input, sessionId)
    const confirmation = record(input.confirmation, 'confirmation-required')
    const scope = record(input.scope, 'data-scope-invalid')
    return {
      context,
      sessionId,
      input: {
        employeeId: requiredText(scope.employeeId, 'employee-id-invalid'),
        connectionId: requiredText(scope.connectionId, 'connection-id-invalid'),
        capabilityScope: requiredText(scope.capabilityScope, 'capability-scope-invalid'),
        entityName: requiredText(scope.entityName, 'entity-name-invalid'),
        confirmationId: requiredText(confirmation.confirmationId, 'confirmation-id-invalid'),
        nonce: requiredText(confirmation.nonce, 'confirmation-nonce-invalid'),
        idempotencyKey: `${call.key}:data-scope-execution`,
      },
    }
  }

  publishDataScope(input: Record<string, unknown>): unknown {
    const { context, sessionId, input: execution } = this.dataScopeExecutionInput(input)
    const actor = this.confirmationActor(context, sessionId, execution.confirmationId, execution.nonce)
    const scope = this.owners.publishDataScope(context.principal, actor, execution)
    return { scope, idempotentReplay: false }
  }

  revokeDataScope(input: Record<string, unknown>): unknown {
    const { context, sessionId, input: execution } = this.dataScopeExecutionInput(input)
    const actor = this.confirmationActor(context, sessionId, execution.confirmationId, execution.nonce)
    const scope = this.owners.revokeDataScope(context.principal, actor, execution)
    return { scope, idempotentReplay: false }
  }

  /** Owner 确认卡 actor 用登录会话，handoff 查询使用已验证的 native harness 会话。 */
  private confirmationActor(
    context: ReturnType<typeof this.butlerContext>,
    harnessSessionId: string,
    confirmationId: string,
    nonce: string,
  ): HumanOwnerActor {
    const sessionId = this.owners.resolveConfirmationActorSession(
      context.principal, confirmationId, harnessSessionId,
    )
    return this.owners.confirmationActor(context.principal, confirmationId, nonce, sessionId)
  }

  assignButlerTask(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId)
    const call = nativeCall(input, sessionId)
    const action = requiredText(input.action, 'butler-task-action-invalid')
    if (action === 'assign') {
      const title = requiredText(input.title, 'butler-task-title-required')
      const brief = requiredText(input.brief, 'butler-task-brief-required')
      const deliverable = requiredText(input.deliverable, 'butler-task-deliverable-required')
      const acceptanceCriteria = stringArray(input.acceptanceCriteria)
      const employeeId = requiredText(input.employeeId, 'employee-id-invalid')
      const employeeSessionId = requiredText(input.employeeSessionId, 'employee-session-id-invalid')
      const task = this.owners.createButlerTask(context.principal, {
        title,
        brief,
        deliverable,
        acceptanceCriteria,
        priority: typeof input.priority === 'number' ? Math.trunc(input.priority) : undefined,
        idempotencyKey: `${call.key}:task`,
      })
      const assigned = this.owners.assignButlerTask(context.principal, {
        taskId: task.taskId,
        employeeId,
        employeeSessionId,
      })
      return { task: assigned, evidence: { employeeId, employeeSessionId } }
    }
    if (action === 'verify') {
      const taskId = requiredText(input.taskId, 'butler-task-id-invalid')
      if (typeof input.accepted !== 'boolean') throw new Error('butler-task-accepted-invalid')
      const task = this.owners.verifyButlerTask(context.principal, {
        taskId,
        accepted: input.accepted,
        note: typeof input.note === 'string' ? input.note : undefined,
      })
      return { task }
    }
    if (action === 'cancel') {
      const taskId = requiredText(input.taskId, 'butler-task-id-invalid')
      const task = this.owners.cancelButlerTask(context.principal, {
        taskId,
        reason: typeof input.reason === 'string' ? input.reason : undefined,
      })
      return { task }
    }
    throw new Error('butler-task-action-invalid')
  }

  reportTaskProgress(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.sessions.nativeRuntimeContext(sessionId)
    if (!context) throw new Error('session-ownership-denied')
    if (context.projection.employeeDefinitionId === 'ai-butler') {
      throw new Error('butler-session-required')
    }
    const taskId = requiredText(input.taskId, 'butler-task-id-invalid')
    const outcome = requiredText(input.outcome, 'butler-task-outcome-invalid')
    if (outcome !== 'done' && outcome !== 'blocked') throw new Error('butler-task-outcome-invalid')
    const task = this.owners.reportButlerTask(context.principal, {
      taskId,
      outcome,
      summary: requiredText(input.summary, 'butler-task-summary-required'),
      deliverableRef: typeof input.deliverableRef === 'string' ? input.deliverableRef : undefined,
      reason: typeof input.reason === 'string' ? input.reason : undefined,
      actingEmployeeId: context.projection.employeeDefinitionId,
      actingEmployeeSessionId: context.employeeSessionId,
    })
    return { task }
  }

  /**
   * 智能助手会话上下文 + 服务端 scope 复核（纵深防御）。
   *
   * 插件装配层按投影的 scopes 决定把哪些工具交给模型，但那只是可见性：内部
   * 路由 /internal/boss-agent/runtime/* 必须自己再校验一次，直接调用路由不能绕过
   * 员工定义里的授权（工具没注册 ≠ 服务端已授权）。
   */
  private butlerContext(sessionId: string, requiredScope?: string) {
    const context = this.sessions.nativeRuntimeContext(sessionId)
    if (!context) throw new Error('session-ownership-denied')
    if (context.projection.employeeDefinitionId !== 'ai-butler') throw new Error('butler-session-required')
    if (requiredScope !== undefined) {
      const scopes = context.projection.snapshot['scopes']
      const granted = Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === 'string') : []
      if (!granted.includes(requiredScope)) throw new Error(`butler-scope-required:${requiredScope}`)
    }
    return context
  }

  // -------------------------------------------------------------------------
  // EIP P5：接入引导六工具（只产草案/提案，不改治理状态——治理推进走确认卡）
  // -------------------------------------------------------------------------

  private integrationService(): IntegrationFlowService {
    if (!this.integration) throw new Error('integration-flow-disabled')
    return this.integration
  }

  /** integration/propose-connection：连接草稿（秘密走独立 secret 字段，不进对话上下文）。 */
  integrationProposeConnection(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId, 'butler.status')
    const call = nativeCall(input, sessionId)
    return this.integrationService().proposeConnection(context.principal, {
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
      type: requiredText(input.type, 'connection-type-denied'),
      config: record(input.config, 'connection-config-invalid'),
      // 秘密独立通道：模板约束 Boss Agent 把凭证放这里，绝不进 config/对话正文
      secret: typeof input.secret === 'string' && input.secret.length > 0 ? input.secret : undefined,
      idempotencyKey: `${call.key}:propose-connection`,
      sessionId,
    })
  }

  /** integration/test-connection：后台探活（分类错误 + 修复建议；幂等键防重复提交）。 */
  integrationTestConnection(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId, 'butler.status')
    const call = nativeCall(input, sessionId)
    return this.integrationService().testConnection(context.principal, {
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
      idempotencyKey: `${call.key}:test-connection`,
    })
  }

  /** integration/discover-schema：SchemaSnapshot 读取 + 落库（后台验证面）。 */
  integrationDiscoverSchema(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId, 'butler.status')
    return this.integrationService().discoverSchema(context.principal, {
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
    })
  }

  /** integration/propose-mapping：Ontology 候选草案（AI 产出，附证据与置信度）。 */
  integrationProposeMapping(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId, 'butler.status')
    return this.integrationService().proposeMapping(context.principal, {
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
      draft: record(input.draft, 'mapping-draft-invalid'),
      sessionId,
    })
  }

  /** integration/checkup：接入体检（批次 3b）——四层只读诊断，接入卡住时引用。 */
  integrationCheckup(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId, 'butler.status')
    return this.integrationService().checkup(context.principal, requiredText(input.connectionId, 'connection-id-invalid'))
  }

  /** integration/publish-ontology：发布请求 → Owner 确认卡 → 后台发布事务。 */
  integrationPublishOntology(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId, 'butler.status')
    const confirmation = record(input.confirmation, 'confirmation-required')
    return this.integrationService().publishOntology(context.principal, {
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
      entityTypeIds: stringArray(input.entityTypeIds),
      relationshipTypeIds: stringArray(input.relationshipTypeIds),
      metricIds: stringArray(input.metricIds ?? []),
      confirmation: {
        confirmedBy: requiredText(confirmation['confirmedBy'], 'confirmation-actor-required'),
        confirmationHash: requiredText(confirmation['confirmationHash'], 'confirmation-hash-required'),
      },
    })
  }

  /** integration/publish-capabilities：Capability 草案 + 授权配置请求。 */
  integrationPublishCapabilities(input: Record<string, unknown>): unknown {
    const sessionId = requiredText(input.sessionId, 'native-session-id-invalid')
    const context = this.butlerContext(sessionId, 'butler.status')
    if (!Array.isArray(input.capabilities)) throw new Error('capability-draft-empty')
    return this.integrationService().publishCapabilities(context.principal, {
      connectionId: requiredText(input.connectionId, 'connection-id-invalid'),
      ontologyVersion: typeof input.ontologyVersion === 'number' ? input.ontologyVersion : Number.NaN,
      capabilities: (input.capabilities as Record<string, unknown>[]).map((c) => ({
        name: requiredText(c['name'], 'capability-name-required'),
        kind: c['kind'] === 'analytics' ? 'analytics' as const : 'data' as const,
        entityName: typeof c['entityName'] === 'string' ? c['entityName'] : undefined,
        metricName: typeof c['metricName'] === 'string' ? c['metricName'] : undefined,
      })),
    })
  }
}

function nativeCall(input: Record<string, unknown>, sessionId: string): { key: string } {
  const turn = input.turn
  if (!Number.isSafeInteger(turn) || (turn as number) < 1) throw new Error('native-turn-invalid')
  const callId = requiredText(input.callId, 'native-call-id-invalid')
  return { key: `native-${createHash('sha256').update(`${sessionId}:${turn}:${callId}`).digest('hex')}` }
}

function record(value: unknown, code: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(code)
  return value as Record<string, unknown>
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('employee-string-list-invalid')
  return value as readonly string[]
}

function assertNoSecrets(value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  for (const [key, nested] of Object.entries(value)) {
    if (/secret|password|token|credential|api[-_]?key/iu.test(key)) throw new Error('butler-secret-channel-denied')
    assertNoSecrets(nested)
  }
}

function requiredText(value: unknown, code: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw new Error(code)
  return value
}
