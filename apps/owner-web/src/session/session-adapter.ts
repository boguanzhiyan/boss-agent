import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { EmployeeDefinition, OwnerPrincipal } from '@boss-agent/contracts'
import type { BossAgentStorage, TransactionScope } from '@boss-agent/storage'
import { OwnerService } from '../domain/owner-service.js'
import type { HarnessRuntime } from '../runtime/harness-runtime.js'

interface ProjectionRow {
  tenant_id: string
  employee_definition_id: string
  employee_definition_version: number
  preset_id: string
  snapshot_json: string
  projection_preset_id?: string
}

export interface EmployeeRuntimeProjection {
  readonly presetId: string
  readonly tenantId: string
  readonly userId: string
  readonly employeeDefinitionId: string
  readonly employeeDefinitionVersion: number
  readonly snapshot: Record<string, unknown>
  readonly runtimeGeneration: string
}

interface SessionRow {
  employee_session_id: string
  harness_session_id: string
  previous_harness_session_id: string | null
  workspace_id: string | null
  tenant_id: string
  user_id: string
  employee_definition_id: string
  employee_definition_version: number
  preset_id: string
  runtime_generation: string
  profile_version: string
  harness_commit: string
  state: 'active' | 'reconciled' | 'recovery_required' | 'recovered_replacement'
  created_at: string
  /** 0034：归档时间戳（NULL = 未归档）。归档行不进 session/list，可恢复。 */
  archived_at: string | null
  updated_at: string
}

export interface EmployeeSessionMapping {
  readonly sessionId: string
  readonly employeeSessionId: string
  readonly employeeDefinitionId: string
  readonly employeeDefinitionVersion: number
  readonly presetId: string
  readonly runtimeGeneration: string
  readonly profileVersion: string
  readonly harnessCommit: string
  readonly previousSessionId?: string
  readonly workspaceId?: string
  readonly state: string
}

interface CreateSessionInput {
  employeeDefinitionId?: string
  employeeDefinitionVersion?: number
  workspaceId?: string
  sessionId?: string
  /** 仅用于「新会话」入口：存在同角色、同版本、同工作区的明确空白会话时复用。 */
  reuseBlank?: boolean
}

export interface NativeRuntimeContext {
  readonly principal: OwnerPrincipal
  readonly employeeSessionId: string
  readonly projection: EmployeeRuntimeProjection
}

/**
 * 会话适配器（TASK-OMU-05）：本类全部入口只做 assertActive 活跃账号断言，
 * 不做平台角色区分——会话/智能助手/投影/归档都是 admin/member 共用的对话基础设施，
 * 租户管理面（employee/project 等）的 admin 闸在 OwnerGateway 矩阵层执行。
 * 断言仍实时读库（禁用/强制改密/快照不一致 fail-closed），会话归属由
 * ownedSession/assertCurrentSession 的 tenant+user 谓词独立保证。
 */
export class OwnerSessionAdapter {
  private stablePresetId?: string
  private stablePresetGeneration?: string
  private readonly ownerWorkspaceIds = new Map<string, string>()
  private readonly employeeWorkspaceIds = new Map<string, string>()
  /**
   * TEST-OMU-080/081（R3 安全复审 F2/F3）：进程内已为各 Principal 创建的托管
   * 工作区 id，键为 `tenantId#userId`（标识符字符集不含 #，无碰撞）。与
   * boss_agent_owner_employee_sessions.workspace_id 持久化行合并构成归属工作区集合，
   * 供网关 workspace/follow 过滤与外部 session/create 归属谓词使用。
   */
  private readonly managedWorkspaceIds = new Map<string, Set<string>>()
  private readonly nativeResumeInFlight = new Set<string>()
  private readonly blankSessionCreates = new Map<string, Promise<EmployeeSessionMapping>>()
  private readonly now: () => Date
  private readonly ticketTtlMs: number

  constructor(
    private readonly storage: BossAgentStorage,
    private readonly owners: OwnerService,
    private readonly runtime: HarnessRuntime,
    options: { stablePresetId?: string; now?: () => Date; ticketTtlMs?: number } = {},
  ) {
    this.stablePresetId = options.stablePresetId
    this.now = options.now ?? (() => new Date())
    this.ticketTtlMs = options.ticketTtlMs ?? 60_000
    if (!Number.isSafeInteger(this.ticketTtlMs) || this.ticketTtlMs < 1000 || this.ticketTtlMs > 300_000) {
      throw new Error('capability-ticket-ttl-invalid')
    }
  }

  /**
   * ACC-OMU-002：Boss Agent 映射/projection/ticket 等同步写入必须与实时账号复核处于
   * 同一 BEGIN IMMEDIATE 事务。禁用事务也取写锁，因此二者串行：禁用先提交时
   * 这里 fail-closed；本事务先提交时，禁用随后删除登录会话并撤销连接。
   * 禁止把该事务跨到任何 await 原生 RPC。
   */
  private activeTransaction(
    principal: OwnerPrincipal,
    write: (tx: TransactionScope) => void,
  ): void {
    this.storage.transaction((tx) => {
      this.owners.assertActive(principal, tx)
      write(tx)
    })
  }

  private forwardGuard(principal: OwnerPrincipal): () => void {
    return () => this.owners.assertActive(principal)
  }

  private runWhenActive(
    principal: OwnerPrincipal,
    sql: string,
    ...params: unknown[]
  ): void {
    this.activeTransaction(principal, (tx) => {
      const changed = tx.prepare(sql).run(...params)
      if (Number(changed.changes) !== 1) throw new Error('session-ownership-denied')
    })
  }

  async stablePreset(principal?: OwnerPrincipal): Promise<string> {
    const generation = this.runtime.metadata().runtimeGeneration
    if (this.stablePresetId && this.stablePresetGeneration === generation) return this.stablePresetId
    const result = await this.runtime.rpc<{ presets?: Array<{ id: string; broken?: boolean; isDefault?: boolean }> }>(
      'agentPresets/list', {}, principal ? this.forwardGuard(principal) : undefined,
    )
    if (result.httpStatus !== 200 || result.errorCode || !Array.isArray(result.value?.presets)) {
      throw new Error('harness-preset-list-failed')
    }
    const candidates = result.value.presets.filter((preset) => !preset.broken)
    const preset = this.stablePresetId
      ? candidates.find((candidate) => candidate.id === this.stablePresetId)
      : candidates.find((candidate) => candidate.isDefault) ?? candidates[0]
    if (!preset) throw new Error('stable-harness-preset-unavailable')
    this.stablePresetId = preset.id
    this.stablePresetGeneration = generation
    return preset.id
  }

  async ensureButlerProjection(principal: OwnerPrincipal): Promise<void> {
    this.owners.assertActive(principal)
    const butler = this.owners.getPublishedEmployee(principal, 'ai-butler')
    if (!butler) throw new Error('published-employee-definition-required')
    const existing = this.projection(principal, {
      employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: butler.version,
    })
    if (!existing) {
      await this.projectEmployee(principal, {
        employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: butler.version,
      }, { setDefault: false })
      this.owners.assertActive(principal)
    }
    // defaults 里可能残留指向 draft 版本或已删除员工的旧值（DO NOTHING 会把它
    // 留着，createSession 按 defaults 找 projection 就 403）。只有 defaults 缺失
    // 或指向无效投影时才以智能助手兜底；用户显式 projectEmployee/setDefault 写入的
    // 默认员工不得被静默覆写为智能助手（K2-EVAL-02 L1：无条件覆写会让无参
    // createSession 落到 ai-butler 而非用户显式选择的专家员工）。
    const current = this.storage.prepare<{ employee_definition_id: string; employee_definition_version: number }>(
      `SELECT employee_definition_id,employee_definition_version
       FROM boss_agent_owner_employee_defaults WHERE tenant_id=? AND user_id=?`,
    ).get(principal.tenantId, principal.userId)
    if (
      !current
      || !Number.isSafeInteger(current.employee_definition_version)
      || !this.projection(principal, {
        employeeDefinitionId: current.employee_definition_id,
        employeeDefinitionVersion: current.employee_definition_version,
      })
      // 默认员工本来就是智能助手时，跟随最新 published 版本（Owner 编辑智能助手后
      // 发布新版，默认仍指旧版投影）。
      || (current.employee_definition_id === 'ai-butler'
        && current.employee_definition_version < butler.version)
    ) {
      this.runWhenActive(
        principal,
        `INSERT INTO boss_agent_owner_employee_defaults
          (tenant_id,user_id,employee_definition_id,employee_definition_version,updated_at)
         VALUES (?,?,?,?,?)
         ON CONFLICT(tenant_id,user_id) DO UPDATE
           SET employee_definition_id=excluded.employee_definition_id,
             employee_definition_version=excluded.employee_definition_version,
             updated_at=excluded.updated_at`,
        principal.tenantId, principal.userId, 'ai-butler', butler.version, this.now().toISOString(),
      )
    }
  }

  async ensureButlerSession(principal: OwnerPrincipal): Promise<void> {
    this.owners.assertActive(principal)
    const butler = this.owners.getPublishedEmployee(principal, 'ai-butler')
    if (!butler) throw new Error('published-employee-definition-required')
    await this.ensureButlerProjection(principal)
    const ownerWorkspaceId = await this.ensureOwnerWorkspace(principal)
    const existing = this.storage.prepare<{ employee_session_id: string }>(
      `SELECT employee_session_id FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND employee_definition_id='ai-butler'
         AND employee_definition_version=? AND workspace_id=?
       ORDER BY created_at,rowid LIMIT 1`,
    ).get(principal.tenantId, principal.userId, butler.version, ownerWorkspaceId)
    if (existing) return
    await this.createSession(principal, {
      employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: butler.version, workspaceId: ownerWorkspaceId,
    })
  }

  async currentButlerSession(principal: OwnerPrincipal): Promise<EmployeeSessionMapping> {
    this.owners.assertActive(principal)
    const workspaceDirectory = this.workspacePath(principal, 'boss')
    await this.ensureWorkspaceDirectory(workspaceDirectory)
    await this.ensureButlerSession(principal)
    const butler = this.owners.getPublishedEmployee(principal, 'ai-butler')
    if (!butler) throw new Error('published-employee-definition-required')
    const ownerWorkspaceId = await this.ensureOwnerWorkspace(principal)
    const existing = this.storage.prepare<SessionRow>(
      `SELECT * FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND employee_definition_id='ai-butler'
         AND employee_definition_version=? AND workspace_id=?
       ORDER BY created_at,rowid LIMIT 1`,
    ).get(principal.tenantId, principal.userId, butler.version, ownerWorkspaceId)
    if (!existing?.workspace_id) return this.createSession(principal, {
      employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: butler.version, workspaceId: ownerWorkspaceId,
    })
    if (existing.state === 'recovery_required') {
      return this.replaceRecoveredSession(principal, existing.employee_session_id)
    }
    if (existing.runtime_generation !== this.runtime.metadata().runtimeGeneration) {
      try {
        return await this.reconcileSession(principal, existing.employee_session_id)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'harness-session-recovery-required') throw error
        return this.replaceRecoveredSession(principal, existing.employee_session_id)
      }
    }
    const workspaceId = existing.workspace_id
    if (workspaceId) {
      await this.normalizeOwnerWorkspaceTitle(principal, workspaceId)
      this.cacheOwnerWorkspace(principal, workspaceId)
    }
    return this.publicMapping(existing)
  }

  /**
   * 当前默认员工会话（插件数据网关执行身份）：解析 boss_agent_owner_employee_defaults
   * 指向的已投影员工（无默认时兜底智能助手，与 createSession 同一口径），复用既有
   * 会话或补建。插件数据访问必须运行在绑定了连接与行级范围的员工身份下，
   * 智能助手仅做调度不持数据面，因此不能像 currentButlerSession 一样固定 ai-butler。
   */
  async currentDefaultSession(principal: OwnerPrincipal): Promise<EmployeeSessionMapping> {
    this.owners.assertActive(principal)
    const selected = this.storage.prepare<{
      employee_definition_id: string
      employee_definition_version: number
    }>(
      `SELECT employee_definition_id,employee_definition_version
       FROM boss_agent_owner_employee_defaults WHERE tenant_id=? AND user_id=?`,
    ).get(principal.tenantId, principal.userId)
    if (!selected) return this.currentButlerSession(principal)
    const existing = this.storage.prepare<SessionRow>(
      `SELECT * FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND employee_definition_id=? AND employee_definition_version=?
       ORDER BY created_at,rowid LIMIT 1`,
    ).get(principal.tenantId, principal.userId, selected.employee_definition_id, selected.employee_definition_version)
    if (!existing) return this.createSession(principal, {
      employeeDefinitionId: selected.employee_definition_id,
      employeeDefinitionVersion: selected.employee_definition_version,
    })
    if (existing.state === 'recovery_required') {
      return this.replaceRecoveredSession(principal, existing.employee_session_id)
    }
    if (existing.runtime_generation !== this.runtime.metadata().runtimeGeneration) {
      try {
        return await this.reconcileSession(principal, existing.employee_session_id)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'harness-session-recovery-required') throw error
        return this.replaceRecoveredSession(principal, existing.employee_session_id)
      }
    }
    return this.publicMapping(existing)
  }

  async projectEmployee(
    principal: OwnerPrincipal,
    input: { employeeDefinitionId: string; employeeDefinitionVersion: number },
    options: { setDefault?: boolean } = {},
  ): Promise<EmployeeDefinition & { presetId: string }> {
    this.owners.assertActive(principal)
    const employee = this.owners.getEmployee(
      principal, input.employeeDefinitionId, input.employeeDefinitionVersion,
    )
    if (!employee || employee.status !== 'published') throw new Error('published-employee-definition-required')
    const presetId = await this.stablePreset(principal)
    const timestamp = this.now().toISOString()
    this.storage.transaction((tx) => {
      this.owners.assertActive(principal, tx)
      tx.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(tenant_id,employee_definition_id,employee_definition_version) DO UPDATE SET
           preset_id=excluded.preset_id,snapshot_json=excluded.snapshot_json,projected_at=excluded.projected_at`,
      ).run(
        principal.tenantId, employee.employeeId, employee.version, presetId,
        JSON.stringify(employeeSnapshot(employee)), timestamp,
      )
      if (options.setDefault ?? true) {
        tx.prepare(
          `INSERT INTO boss_agent_owner_employee_defaults
            (tenant_id,user_id,employee_definition_id,employee_definition_version,updated_at)
           VALUES (?,?,?,?,?)
           ON CONFLICT(tenant_id,user_id) DO UPDATE SET
             employee_definition_id=excluded.employee_definition_id,
             employee_definition_version=excluded.employee_definition_version,
             updated_at=excluded.updated_at`,
        ).run(principal.tenantId, principal.userId, employee.employeeId, employee.version, timestamp)
      }
    })
    return { ...employee, presetId }
  }

  projectionForSession(sessionId: string): EmployeeRuntimeProjection {
    const row = this.storage.prepare<SessionRow & ProjectionRow>(
      `SELECT session.*,projection.snapshot_json,projection.preset_id AS projection_preset_id
       FROM boss_agent_owner_employee_sessions session
       JOIN boss_agent_owner_employee_projections projection
         ON projection.tenant_id=session.tenant_id
        AND projection.employee_definition_id=session.employee_definition_id
        AND projection.employee_definition_version=session.employee_definition_version
       WHERE session.harness_session_id=?`,
    ).get(sessionId)
    if (!row) throw new Error('session-ownership-denied')
    let snapshot: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(row.snapshot_json)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid')
      snapshot = parsed as Record<string, unknown>
    } catch {
      throw new Error('employee-projection-invalid')
    }
    return {
      presetId: row.projection_preset_id ?? row.preset_id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      employeeDefinitionId: row.employee_definition_id,
      employeeDefinitionVersion: row.employee_definition_version,
      snapshot,
      runtimeGeneration: row.runtime_generation,
    }
  }

  async projectionForPrincipal(principal: OwnerPrincipal, sessionId: string): Promise<EmployeeRuntimeProjection> {
    this.owners.assertActive(principal)
    const projection = this.projectionForSession(sessionId)
    if (projection.tenantId !== principal.tenantId || projection.userId !== principal.userId) {
      throw new Error('session-ownership-denied')
    }
    // F3（codex r1）：旧代映射保持代际 fencing——重启后旧代 session/prompt 一律
    // runtime-generation-fenced 拒绝（tests/owner-web/gateway.test.ts 锁定）。
    // 会话复活走显式恢复链（unarchive → reconcile），不在读投影时静默对齐。
    this.assertCurrentSession(principal, this.employeeSessionIdForNative(principal, sessionId))
    return projection
  }

  nativeRuntimeContext(sessionId: string): NativeRuntimeContext | undefined {
    return this.nativeContext(sessionId, false)
  }

  nativeRuntimeProjection(sessionId: string): NativeRuntimeContext | undefined {
    return this.nativeContext(sessionId, this.nativeResumeInFlight.has(sessionId))
  }

  private nativeContext(sessionId: string, resumeInFlight: boolean): NativeRuntimeContext | undefined {
    const row = this.storage.prepare<SessionRow>(
      'SELECT * FROM boss_agent_owner_employee_sessions WHERE harness_session_id=?',
    ).get(sessionId)
    if (!row) return undefined
    // SEC-OMU-002：employee_sessions 无角色列，身份实时查 principals 表派生，
    // 禁用/强制改密/行缺失在此 fail-closed；禁止回退为硬编码 admin。
    const principal = this.owners.requireActivePrincipal(row.tenant_id, row.user_id)
    if (!resumeInFlight) this.assertCurrentSession(principal, row.employee_session_id)
    return {
      principal,
      employeeSessionId: row.employee_session_id,
      projection: this.projectionForSession(sessionId),
    }
  }

  ownedHarnessSessionIds(principal: OwnerPrincipal): readonly string[] {
    this.owners.assertActive(principal)
    return this.storage.prepare<{ harness_session_id: string }>(
      `SELECT harness_session_id FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=?`,
    ).all(principal.tenantId, principal.userId).map((row) => row.harness_session_id)
  }

  async createSession(principal: OwnerPrincipal, input: CreateSessionInput = {}): Promise<EmployeeSessionMapping> {
    if (input.reuseBlank !== true || input.sessionId !== undefined) {
      return this.createSessionInternal(principal, input)
    }
    const key = JSON.stringify([
      principal.tenantId, principal.userId, input.employeeDefinitionId ?? null,
      input.employeeDefinitionVersion ?? null, input.workspaceId ?? null,
    ])
    const pending = this.blankSessionCreates.get(key)
    if (pending) return pending
    const operation = this.createSessionInternal(principal, input)
    this.blankSessionCreates.set(key, operation)
    try {
      return await operation
    } finally {
      if (this.blankSessionCreates.get(key) === operation) this.blankSessionCreates.delete(key)
    }
  }

  private async createSessionInternal(
    principal: OwnerPrincipal,
    input: CreateSessionInput,
  ): Promise<EmployeeSessionMapping> {
    this.owners.assertActive(principal)
    if (input.workspaceId !== undefined && input.workspaceId.length === 0) {
      throw new Error('native-workspace-id-invalid')
    }
    // R3 R-1 收口（owner/native 两平面单一卡口）：外部入参携带的非空 workspaceId
    // 必须命中本 Principal 归属集合（持久化会话行 ∪ 进程内托管缓存），否则任意裸
    // id 可把会话收养到宿主/他人工作区并反向投毒 ownedWorkspaceIds，绕开 native
    // 平面谓词与 workspace/follow 帧过滤。适配器内部调用只传
    // ensureOwner/ensureEmployeeWorkspace 已 rememberManagedWorkspace 的托管 id，
    // 或不传 workspaceId 走下方托管兜底，故不受此谓词影响。
    if (typeof input.workspaceId === 'string' && input.workspaceId.length > 0
      && !this.ownedWorkspaceIds(principal).has(input.workspaceId)) {
      throw new Error('native-workspace-ownership-denied')
    }
    if (input.sessionId !== undefined) {
      if (input.sessionId.length === 0) throw new Error('native-session-id-invalid')
      const owned = this.ownedSession(principal, input.sessionId)
      if (!owned || owned.harness_session_id !== input.sessionId) throw new Error('session-ownership-denied')
      const workspaceId = input.workspaceId ?? owned.workspace_id ?? undefined
      await this.openNative(principal, owned.harness_session_id, owned.preset_id, workspaceId)
      const metadata = this.runtime.metadata()
      this.runWhenActive(
        principal,
        `UPDATE boss_agent_owner_employee_sessions
         SET workspace_id=?,runtime_generation=?,profile_version=?,harness_commit=?,
           state='reconciled',updated_at=?
         WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
        workspaceId ?? null, metadata.runtimeGeneration, metadata.profileVersion, metadata.harnessCommit,
        this.now().toISOString(), owned.employee_session_id, principal.tenantId, principal.userId,
      )
      return this.publicMapping(this.ownedSession(principal, owned.employee_session_id)!)
    }
    await this.ensureButlerProjection(principal)
    const projection = this.projection(principal, input)
    if (!projection) throw new Error('published-employee-projection-required')
    const workspaceId = input.workspaceId
      ?? (projection.employee_definition_id === 'ai-butler'
        ? await this.ensureOwnerWorkspace(principal)
        : await this.ensureEmployeeWorkspace(
            principal, projection.employee_definition_id, projection.employee_definition_version,
          ))
    // 工作区创建含多次 await：恢复执行后必须先复核，禁止禁用后插入新映射。
    this.owners.assertActive(principal)
    if (input.reuseBlank === true) {
      const reusable = await this.findReusableBlankSession(
        principal, projection.employee_definition_id, projection.employee_definition_version, workspaceId,
      )
      if (reusable) return this.reconcileSession(principal, reusable.employee_session_id)
    }
    const employeeSessionId = randomUUID()
    const nativeSessionId = randomUUID()
    const metadata = this.runtime.metadata()
    const timestamp = this.now().toISOString()
    this.runWhenActive(
      principal,
      `INSERT INTO boss_agent_owner_employee_sessions
        (employee_session_id,harness_session_id,previous_harness_session_id,workspace_id,tenant_id,user_id,
         employee_definition_id,employee_definition_version,preset_id,runtime_generation,
         profile_version,harness_commit,state,created_at,updated_at)
       VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,'active',?,?)`,
      employeeSessionId, nativeSessionId, workspaceId, principal.tenantId, principal.userId,
      projection.employee_definition_id, projection.employee_definition_version, projection.preset_id,
      metadata.runtimeGeneration, metadata.profileVersion, metadata.harnessCommit, timestamp, timestamp,
    )
    try {
      // INSERT 与本调用之间没有 await；仍在原生转发前做一次实时边界复核。
      this.owners.assertActive(principal)
      await this.createNativeSession(principal, projection.preset_id, workspaceId, nativeSessionId)
    } catch (error) {
      this.storage.prepare(
        'DELETE FROM boss_agent_owner_employee_sessions WHERE employee_session_id=?',
      ).run(employeeSessionId)
      throw error
    }
    return this.publicMapping(this.ownedSession(principal, employeeSessionId)!)
  }

  /** 只复用原生目录明确标记为空白的会话；目录不可用或元数据未知时返回 null。 */
  private async findReusableBlankSession(
    principal: OwnerPrincipal,
    employeeDefinitionId: string,
    employeeDefinitionVersion: number,
    workspaceId: string,
  ): Promise<SessionRow | null> {
    const candidates = this.storage.prepare<SessionRow>(
      `SELECT * FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND employee_definition_id=?
         AND employee_definition_version=? AND workspace_id=? AND archived_at IS NULL
       ORDER BY created_at DESC,rowid DESC`,
    ).all(principal.tenantId, principal.userId, employeeDefinitionId, employeeDefinitionVersion, workspaceId)
    if (candidates.length === 0) return null
    const listed = await this.runtime.rpc<{
      items?: Array<{ sessionId?: string; blank?: boolean }>
    }>('session/list', { _request: {} }, this.forwardGuard(principal))
    this.owners.assertActive(principal)
    if (listed.httpStatus !== 200 || listed.errorCode || !Array.isArray(listed.value?.items)) return null
    const blankIds = new Set(listed.value.items
      .filter((item) => item.sessionId !== undefined && item.blank === true)
      .map((item) => item.sessionId))
    return candidates.find((candidate) => blankIds.has(candidate.harness_session_id)) ?? null
  }

  listSessions(principal: OwnerPrincipal): EmployeeSessionMapping[] {
    this.owners.assertActive(principal)
    // 归档行不出列表（数据仍在库，恢复入口另行提供）；新会话排最前。
    return this.storage.prepare<SessionRow>(
      `SELECT * FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND archived_at IS NULL
       ORDER BY created_at DESC, rowid DESC`,
    ).all(principal.tenantId, principal.userId).map((row) => this.publicMapping(row))
  }

  /**
   * 归档一条会话（0034）：先走 harness workspace/archiveSession（原生确认、
   * 运行中拒绝由 harness 负责）；harness 侧会话已不存在（旧代僵尸映射）时
   * 本地归档兜底。映射行只打 archived_at 标记，数据不动、可恢复。
   * @returns the harness WorkspaceArchiveValue echo（僵尸映射归档时为 undefined：
   * harness 没有运行，客户端 model 的即时回显由网关补 targetId 合成）。
   */
  async archiveSession(principal: OwnerPrincipal, sessionId: string): Promise<{
    archivedSessionIds?: string[]
    pinnedSessionIds?: string[]
  } | undefined> {
    this.owners.assertActive(principal)
    const owned = this.ownedSession(principal, sessionId)
    if (!owned) throw new Error('session-ownership-denied')
    const listed = await this.runtime.rpc<{ items?: Array<{ sessionId?: string }> }>(
      'session/list', { _request: {} }, this.forwardGuard(principal),
    )
    // 禁用可能发生在 session/list 在途期间；第二个原生写 RPC 发出前必须重验。
    this.owners.assertActive(principal)
    const known = listed.httpStatus === 200 && !listed.errorCode
      && listed.value?.items?.some((item) => item.sessionId === owned.harness_session_id)
    let echo: { archivedSessionIds?: string[]; pinnedSessionIds?: string[] } | undefined
    if (known) {
      const archived = await this.runtime.rpc<{ archivedSessionIds?: string[]; pinnedSessionIds?: string[] }>(
        'workspace/archiveSession', { request: { sessionId: owned.harness_session_id } },
        this.forwardGuard(principal),
      )
      if (archived.httpStatus !== 200 || archived.errorCode) {
        throw new Error(archived.errorCode ?? 'harness-session-archive-failed')
      }
      echo = archived.value
    }
    this.runWhenActive(
      principal,
      `UPDATE boss_agent_owner_employee_sessions SET archived_at=?,updated_at=?
       WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
      this.now().toISOString(), this.now().toISOString(),
      owned.employee_session_id, principal.tenantId, principal.userId,
    )
    return echo
  }

  /**
   * 恢复一条已归档会话：清除本地标记；harness 侧仍认识该会话时同步
   * unarchive，让它回到原生工作区列表。
   * @returns the harness WorkspaceArchiveValue echo（僵尸映射恢复时为 undefined）。
   */
  async unarchiveSession(principal: OwnerPrincipal, sessionId: string): Promise<{
    archivedSessionIds?: string[]
    pinnedSessionIds?: string[]
  } | undefined> {
    this.owners.assertActive(principal)
    const owned = this.ownedSession(principal, sessionId)
    if (!owned) throw new Error('session-ownership-denied')
    if (!owned.archived_at) return undefined
    const listed = await this.runtime.rpc<{ items?: Array<{ sessionId?: string }> }>(
      'session/list', { _request: {} }, this.forwardGuard(principal),
    )
    // 与 archive 相同：session/list 恢复后、unarchive 原生写 RPC 前重验。
    this.owners.assertActive(principal)
    const known = listed.httpStatus === 200 && !listed.errorCode
      && listed.value?.items?.some((item) => item.sessionId === owned.harness_session_id)
    let echo: { archivedSessionIds?: string[]; pinnedSessionIds?: string[] } | undefined
    if (known) {
      const unarchived = await this.runtime.rpc<{ archivedSessionIds?: string[]; pinnedSessionIds?: string[] }>(
        'workspace/unarchiveSession', { request: { sessionId: owned.harness_session_id } },
        this.forwardGuard(principal),
      )
      if (unarchived.httpStatus !== 200 || unarchived.errorCode) {
        throw new Error(unarchived.errorCode ?? 'harness-session-unarchive-failed')
      }
      echo = unarchived.value
    }
    this.runWhenActive(
      principal,
      `UPDATE boss_agent_owner_employee_sessions SET archived_at=NULL,updated_at=?
       WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
      this.now().toISOString(),
      owned.employee_session_id, principal.tenantId, principal.userId,
    )
    return echo
  }

  /**
   * 归档集合（原生 WorkspaceArchiveValue 形状）：harness registry 的权威
   * 归档/置顶集合，加上本地落库的归档标记（僵尸映射 harness 已不认识，
   * 只存在于 boss_agent_owner_employee_sessions）。客户端 model 用 harness 部分
   * 即时回显，侧边栏列表依本地部分过滤。
   */
  archiveState(principal: OwnerPrincipal, harnessState: {
    archivedSessionIds?: string[]
    pinnedSessionIds?: string[]
  } = {}): {
    archivedSessionIds: string[]
    pinnedSessionIds: string[]
  } {
    this.owners.assertActive(principal)
    const localArchived = this.storage.prepare<{ harness_session_id: string }>(
      `SELECT harness_session_id FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND archived_at IS NOT NULL`,
    ).all(principal.tenantId, principal.userId).map((row) => row.harness_session_id)
    return {
      archivedSessionIds: [...new Set([...(harnessState.archivedSessionIds ?? []), ...localArchived])],
      pinnedSessionIds: harnessState.pinnedSessionIds ?? [],
    }
  }

  /**
   * 已归档会话清单（恢复入口的数据源）：本地归档标记（含僵尸映射）按
   * archived_at 倒序返回，带活跃标记（harness 侧仍认识 → 可直接恢复；
   * 僵尸映射同样可恢复，数据从未删除）。标题不在映射行里，由网关从
   * 原生目录补齐。
   */
  listArchivedSessions(principal: OwnerPrincipal): EmployeeSessionMapping[] {
    this.owners.assertActive(principal)
    return this.storage.prepare<SessionRow>(
      `SELECT * FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND archived_at IS NOT NULL
       ORDER BY archived_at DESC, rowid DESC`,
    ).all(principal.tenantId, principal.userId).map((row) => this.publicMapping(row))
  }

  /**
   * 收养 harness 客户端自建的会话。harness 页面加载时会客户端侧生成一个空白
   * 会话 id（不经过 session/create），Owner 在该空白会话里发第一条消息时，
   * 网关的归属检查会发现它不在 boss_agent_owner_employee_sessions 里 → 403。
   * 本 Owner 形态下 harness 单租户单用户（Owner 即 harness 用户），会话目录里
   * 存在的未知会话一律收养为 butler 会话，不再拒绝。
   */
  async adoptHarnessSession(principal: OwnerPrincipal, harnessSessionId: string): Promise<void> {
    this.owners.assertActive(principal)
    if (this.ownedSession(principal, harnessSessionId)) return
    // 会话必须真实存在于 harness 目录（防伪造 sessionId 探测）。
    const listed = await this.runtime.rpc<{ items?: Array<{ sessionId?: string }> }>('session/list', { _request: {} }, this.forwardGuard(principal))
    if (listed.httpStatus !== 200 || listed.errorCode
      || !listed.value?.items?.some((item) => item.sessionId === harnessSessionId)) {
      throw new Error('native-session-ownership-denied')
    }
    await this.ensureButlerProjection(principal)
    const butler = this.owners.getPublishedEmployee(principal, 'ai-butler')
    if (!butler) throw new Error('published-employee-definition-required')
    const projection = this.projection(principal, {
      employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: butler.version,
    })
    if (!projection) throw new Error('published-employee-projection-required')
    const ownerWorkspaceId = await this.ensureOwnerWorkspace(principal)
    const metadata = this.runtime.metadata()
    const timestamp = this.now().toISOString()
    this.runWhenActive(
      principal,
      `INSERT INTO boss_agent_owner_employee_sessions
        (employee_session_id,harness_session_id,previous_harness_session_id,workspace_id,tenant_id,user_id,
         employee_definition_id,employee_definition_version,preset_id,runtime_generation,
         profile_version,harness_commit,state,created_at,updated_at)
       VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,'reconciled',?,?)`,
      randomUUID(), harnessSessionId, ownerWorkspaceId, principal.tenantId, principal.userId,
      'ai-butler', butler.version, projection.preset_id, metadata.runtimeGeneration,
      metadata.profileVersion, metadata.harnessCommit, timestamp, timestamp,
    )
  }

  assertCurrentSession(
    principal: OwnerPrincipal,
    sessionId: string,
    storage: Pick<BossAgentStorage, 'prepare'> = this.storage,
  ): SessionRow {
    const owned = this.ownedSession(principal, sessionId, storage)
    if (!owned) throw new Error('session-ownership-denied')
    if (owned.runtime_generation !== this.runtime.metadata().runtimeGeneration) {
      throw new Error('runtime-generation-fenced')
    }
    if (owned.state === 'recovery_required') throw new Error('harness-session-recovery-required')
    return owned
  }

  async resumeSession(principal: OwnerPrincipal, sessionId: string): Promise<EmployeeSessionMapping> {
    const owned = this.assertCurrentSession(principal, sessionId)
    // TASK-OMU-07: an already-persisted workspace always wins on resume. Only
    // old rows that still use the shared Boss workspace are repointed to the
    // dedicated employee directory; zero-migration compatibility otherwise.
    const legacySharedWorkspace = owned.employee_definition_id !== 'ai-butler'
      && owned.workspace_id === 'workspace-owner'
    const workspaceId = owned.employee_definition_id === 'ai-butler' || !legacySharedWorkspace
      ? owned.workspace_id
      : await this.ensureEmployeeWorkspace(
          principal, owned.employee_definition_id, owned.employee_definition_version,
        )
    const fileRoot = owned.workspace_id
      ? this.workspacePathOfPersisted(principal, owned.workspace_id)
      : undefined
    // Harness pins a Session to its stored cwd: an existing Session cannot
    // attach to a different Workspace. When the owner mapping still points the
    // employee Session at the shared butler Workspace, replace the native
    // Session with a fresh one created inside the employee Workspace.
    // TASK-OMU-07: keep an existing persisted workspace mapping on resume; only
    // legacy rows that still point at the old shared Boss workspace need moving.
    const needsReplacement = legacySharedWorkspace
      && workspaceId !== undefined
      && workspaceId !== owned.workspace_id
    if (needsReplacement) {
      const native = await this.createNativeSession(principal, owned.preset_id, workspaceId ?? undefined)
      const metadata = this.runtime.metadata()
      this.runWhenActive(
        principal,
        `UPDATE boss_agent_owner_employee_sessions
         SET previous_harness_session_id=harness_session_id,harness_session_id=?,workspace_id=?,
           runtime_generation=?,profile_version=?,harness_commit=?,state='reconciled',updated_at=?
         WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
        native.sessionId, workspaceId, metadata.runtimeGeneration,
        metadata.profileVersion, metadata.harnessCommit, this.now().toISOString(),
        owned.employee_session_id, principal.tenantId, principal.userId,
      )
      return this.publicMapping(this.ownedSession(principal, owned.employee_session_id)!)
    }
    await this.openNative(principal, owned.harness_session_id, owned.preset_id, workspaceId ?? undefined, fileRoot)
    this.owners.assertActive(principal)
    if (workspaceId && workspaceId !== owned.workspace_id) {
      this.runWhenActive(
        principal,
        `UPDATE boss_agent_owner_employee_sessions SET workspace_id=?,updated_at=?
         WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
        workspaceId, this.now().toISOString(),
        owned.employee_session_id, principal.tenantId, principal.userId,
      )
      return this.publicMapping({
        ...owned,
        workspace_id: workspaceId,
      })
    }
    return this.publicMapping(owned)
  }

  /** 把已有会话升级到最新已发布员工版本，保留 Owner 会话映射与任务数据。 */
  async upgradeSession(principal: OwnerPrincipal, employeeSessionId: string): Promise<EmployeeSessionMapping> {
    this.owners.assertActive(principal)
    const owned = this.ownedSession(principal, employeeSessionId)
    if (!owned) throw new Error('session-ownership-denied')
    if (owned.employee_definition_id === 'ai-butler') return this.reconcileSession(principal, employeeSessionId)
    const latest = this.owners.getPublishedEmployee(principal, owned.employee_definition_id)
    if (!latest) throw new Error('published-employee-definition-required')
    if (owned.employee_definition_version >= latest.version) return this.reconcileSession(principal, employeeSessionId)
    await this.projectEmployee(principal, {
      employeeDefinitionId: owned.employee_definition_id,
      employeeDefinitionVersion: latest.version,
    }, { setDefault: false })
    const projection = this.projection(principal, {
      employeeDefinitionId: owned.employee_definition_id,
      employeeDefinitionVersion: latest.version,
    })
    if (!projection) throw new Error('published-employee-projection-required')
    const workspaceId = owned.workspace_id
      ?? await this.ensureEmployeeWorkspace(
        principal, owned.employee_definition_id, latest.version,
      )
    this.owners.assertActive(principal)
    const native = await this.createNativeSession(principal, projection.preset_id, workspaceId)
    const metadata = this.runtime.metadata()
    const timestamp = this.now().toISOString()
    this.runWhenActive(
      principal,
      `UPDATE boss_agent_owner_employee_sessions
       SET previous_harness_session_id=harness_session_id,harness_session_id=?,
         employee_definition_version=?,preset_id=?,workspace_id=?,runtime_generation=?,
         profile_version=?,harness_commit=?,state='reconciled',updated_at=?
       WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
      native.sessionId, latest.version, projection.preset_id, workspaceId,
      metadata.runtimeGeneration, metadata.profileVersion, metadata.harnessCommit,
      timestamp, owned.employee_session_id, principal.tenantId, principal.userId,
    )
    return this.publicMapping(this.ownedSession(principal, employeeSessionId)!)
  }

  async reconcileSession(principal: OwnerPrincipal, employeeSessionId: string): Promise<EmployeeSessionMapping> {
    const owned = this.ownedSession(principal, employeeSessionId)
    if (!owned) throw new Error('session-ownership-denied')
    const listed = await this.runtime.rpc<{ items?: Array<{ sessionId?: string }> }>('session/list', { _request: {} }, this.forwardGuard(principal))
    this.owners.assertActive(principal)
    const persisted = listed.httpStatus === 200 && !listed.errorCode
      && listed.value?.items?.some((item) => item.sessionId === owned.harness_session_id)
    // 2026-11-22 主用户裁决：不设"已冻结/待恢复"——以前的会话随时可能继续聊。
    // 原生会话文件丢失时不再标 recovery_required 卡流程，直接自动换绑新原生
    // 会话（历史业务数据在 boss_agent_tasks 等表里从未删除，business/recovery 可查）。
    if (!persisted) {
      return this.replaceRecoveredSession(principal, owned.employee_session_id)
    }
    try {
      await this.openNative(principal, owned.harness_session_id, owned.preset_id, owned.workspace_id ?? undefined)
    } catch (error) {
      // 禁用/强制改密等授权错误不得被当成“原生会话丢失”并触发换绑。
      if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
      return this.replaceRecoveredSession(principal, owned.employee_session_id)
    }
    this.owners.assertActive(principal)
    this.runWhenActive(
      principal,
      `UPDATE boss_agent_owner_employee_sessions
       SET runtime_generation=?,profile_version=?,harness_commit=?,state='reconciled',updated_at=?
       WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
      this.runtime.metadata().runtimeGeneration,
      this.runtime.metadata().profileVersion,
      this.runtime.metadata().harnessCommit,
      this.now().toISOString(), owned.employee_session_id, principal.tenantId, principal.userId,
    )
    return this.publicMapping(this.ownedSession(principal, employeeSessionId)!)
  }

  async replaceRecoveredSession(principal: OwnerPrincipal, employeeSessionId: string): Promise<EmployeeSessionMapping> {
    const owned = this.ownedSession(principal, employeeSessionId)
    if (!owned) throw new Error('session-ownership-denied')
    // 不再要求 state==='recovery_required'（该状态已随 2026-11-22 裁决退役）。
    // 调用面只有"原生会话丢失/打不开"与 legacy recovery_required 行，均应换绑。
    const native = await this.createNativeSession(principal, owned.preset_id, owned.workspace_id ?? undefined)
    const metadata = this.runtime.metadata()
    this.runWhenActive(
      principal,
      `UPDATE boss_agent_owner_employee_sessions
       SET previous_harness_session_id=harness_session_id,harness_session_id=?,runtime_generation=?,
         profile_version=?,harness_commit=?,state='reconciled',updated_at=?
       WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
      native.sessionId, metadata.runtimeGeneration, metadata.profileVersion, metadata.harnessCommit,
      this.now().toISOString(), owned.employee_session_id, principal.tenantId, principal.userId,
    )
    return this.publicMapping(this.ownedSession(principal, employeeSessionId)!)
  }

  issueCapabilityTicket(
    principal: OwnerPrincipal,
    input: { employeeSessionId: string; turnRequestId: string; runtimeCallId: string },
  ): { ticket: string; expiresAt: string } {
    if (!input.turnRequestId || !input.runtimeCallId) throw new Error('capability-call-binding-required')
    const token = randomBytes(32).toString('base64url')
    const expiresAt = new Date(this.now().getTime() + this.ticketTtlMs).toISOString()
    this.activeTransaction(principal, (tx) => {
      const owned = this.assertCurrentSession(principal, input.employeeSessionId, tx)
      tx.prepare(
        `INSERT INTO boss_agent_owner_capability_tickets
          (token_hash,tenant_id,user_id,employee_session_id,turn_request_id,runtime_call_id,
           runtime_generation,expires_at,used_at)
         VALUES (?,?,?,?,?,?,?,?,NULL)`,
      ).run(
        hash(token), principal.tenantId, principal.userId, owned.employee_session_id,
        input.turnRequestId, input.runtimeCallId, this.runtime.metadata().runtimeGeneration, expiresAt,
      )
    })
    return { ticket: token, expiresAt }
  }

  authorizeCapabilityTicket(
    principal: OwnerPrincipal,
    input: { ticket: string; employeeSessionId: string; turnRequestId: string; runtimeCallId: string },
  ): { employeeSessionId: string; turnRequestId: string; runtimeCallId: string; runtimeGeneration: string } {
    return this.storage.transaction((tx) => {
      const row = tx.prepare<{
        token_hash: string; tenant_id: string; user_id: string; employee_session_id: string
        turn_request_id: string; runtime_call_id: string; runtime_generation: string
        expires_at: string; used_at: string | null
      }>('SELECT * FROM boss_agent_owner_capability_tickets WHERE token_hash=?').get(hash(input.ticket))
      if (
        !row || row.tenant_id !== principal.tenantId || row.user_id !== principal.userId
        || row.employee_session_id !== input.employeeSessionId
        || row.turn_request_id !== input.turnRequestId || row.runtime_call_id !== input.runtimeCallId
      ) throw new Error('capability-ticket-binding-denied')
      if (row.runtime_generation !== this.runtime.metadata().runtimeGeneration) throw new Error('runtime-generation-fenced')
      if (row.used_at) throw new Error('capability-ticket-replayed')
      if (Date.parse(row.expires_at) <= this.now().getTime()) throw new Error('capability-ticket-expired')
      this.assertCurrentSession(principal, row.employee_session_id, tx)
      const changed = tx.prepare(
        'UPDATE boss_agent_owner_capability_tickets SET used_at=? WHERE token_hash=? AND used_at IS NULL',
      ).run(this.now().toISOString(), row.token_hash)
      if (changed.changes !== 1) throw new Error('capability-ticket-replayed')
      return {
        employeeSessionId: row.employee_session_id,
        turnRequestId: row.turn_request_id,
        runtimeCallId: row.runtime_call_id,
        runtimeGeneration: row.runtime_generation,
      }
    })
  }

  recoverBusinessTasks(principal: OwnerPrincipal, employeeSessionId: string): readonly Record<string, unknown>[] {
    if (!this.ownedSession(principal, employeeSessionId)) throw new Error('session-ownership-denied')
    return this.storage.prepare<Record<string, unknown>>(
      `SELECT task.task_id AS taskId,task.call_id AS callId,task.status,task.idempotency_key AS idempotencyKey,
        task.failure_reason AS failureReason,task.created_at AS createdAt,task.ended_at AS endedAt,
        operation.status AS operationStatus,operation.response_json AS resultJson,operation.reason AS operationReason
       FROM boss_agent_tasks task
       LEFT JOIN boss_agent_owner_operations operation
         ON operation.tenant_id=task.tenant AND operation.user_id=task.subject
        AND operation.action='analysis.execute' AND operation.key=task.idempotency_key
       WHERE task.session_id=? AND task.tenant=? AND task.subject=? ORDER BY task.created_at,task.call_id`,
    ).all(employeeSessionId, principal.tenantId, principal.userId)
  }

  private projection(
    principal: OwnerPrincipal,
    input: { employeeDefinitionId?: string; employeeDefinitionVersion?: number },
  ): ProjectionRow | undefined {
    let employeeId = input.employeeDefinitionId
    let employeeVersion = input.employeeDefinitionVersion
    if (!employeeId) {
      const selected = this.storage.prepare<{
        employee_definition_id: string; employee_definition_version: number
      }>(
        `SELECT employee_definition_id,employee_definition_version
         FROM boss_agent_owner_employee_defaults WHERE tenant_id=? AND user_id=?`,
      ).get(principal.tenantId, principal.userId)
      employeeId = selected?.employee_definition_id
      employeeVersion = selected?.employee_definition_version
    }
    if (!employeeId || !Number.isSafeInteger(employeeVersion)) return undefined
    return this.storage.prepare<ProjectionRow>(
      `SELECT * FROM boss_agent_owner_employee_projections
       WHERE tenant_id=? AND employee_definition_id=? AND employee_definition_version=?`,
    ).get(principal.tenantId, employeeId, employeeVersion)
  }

  private employeeSessionIdForNative(principal: OwnerPrincipal, sessionId: string): string {
    const row = this.storage.prepare<{ employee_session_id: string }>(
      `SELECT employee_session_id FROM boss_agent_owner_employee_sessions
       WHERE harness_session_id=? AND tenant_id=? AND user_id=?`,
    ).get(sessionId, principal.tenantId, principal.userId)
    if (!row) throw new Error('session-ownership-denied')
    return row.employee_session_id
  }

  private async createNativeSession(
    principal: OwnerPrincipal,
    presetId: string,
    workspaceId?: string,
    sessionId = randomUUID(),
  ): Promise<{ sessionId: string }> {
    await this.openNative(principal, sessionId, presetId, workspaceId)
    // openNative 含 await；禁用恢复后不得继续发送第二个原生 RPC。
    this.owners.assertActive(principal)
    const selected = await this.runtime.rpc<unknown>(
      'agentPresets/select',
      { agentId: sessionId, agentPreset: presetId },
      this.forwardGuard(principal),
    )
    if (selected.httpStatus !== 200 || selected.errorCode || selected.value !== presetId) {
      throw new Error('harness-stable-preset-select-failed')
    }
    return { sessionId }
  }

  /**
   * TASK-OMU-07: workspace directories are keyed by tenant + principal so two
   * accounts in the same runtime cannot read each other's Boss/employee files.
   * The deprecated flat path is still accepted when resuming an old mapping
   * (no migration, no rewrite of persisted workspace_id).
   */
  private workspaceSegment(value: string, code: string): string {
    const clean = value.replace(/[/\\:.]/g, '-')
    if (clean === '') {
      throw new Error(code)
    }
    return clean.length <= 64 ? clean : hash(`${value}:${clean}`).slice(0, 16)
  }

  private workspacePath(principal: OwnerPrincipal, kind: 'boss' | 'employee', employeeName?: string): string {
    const tenant = this.workspaceSegment(principal.tenantId, 'workspace-tenant-invalid')
    const user = this.workspaceSegment(principal.userId, 'workspace-user-invalid')
    if (kind === 'boss') {
      return join(dirname(this.runtime.home), 'Boss Agent-租户工作区', tenant, user, 'Boss Agent 默认工作区')
    }
    const employee = this.workspaceSegment(employeeName ?? '', 'workspace-employee-invalid')
    return join(dirname(this.runtime.home), 'Boss Agent-AI-员工工作区', tenant, user, employee)
  }

  private ownerWorkspaceCacheKey(principal: OwnerPrincipal): string {
    return `${this.runtime.metadata().runtimeGeneration}:${principal.tenantId}:${principal.userId}`
  }

  private cacheOwnerWorkspace(principal: OwnerPrincipal, workspaceId: string): void {
    this.ownerWorkspaceIds.set(this.ownerWorkspaceCacheKey(principal), workspaceId)
    this.rememberManagedWorkspace(principal, workspaceId)
  }

  private principalKey(principal: OwnerPrincipal): string {
    return `${principal.tenantId}#${principal.userId}`
  }

  private rememberManagedWorkspace(principal: OwnerPrincipal, workspaceId: string): void {
    const key = this.principalKey(principal)
    const ids = this.managedWorkspaceIds.get(key) ?? new Set<string>()
    ids.add(workspaceId)
    this.managedWorkspaceIds.set(key, ids)
  }

  /**
   * TEST-OMU-080/081：Principal 归属工作区 id 全集 = 持久化会话行的
   * workspace_id ∪ 进程内托管缓存。网关据此过滤 workspace/follow 帧并拒绝
   * 把外部 session/create 锚定到非托管工作区。
   */
  ownedWorkspaceIds(principal: OwnerPrincipal): ReadonlySet<string> {
    this.owners.assertActive(principal)
    const ids = new Set<string>(this.managedWorkspaceIds.get(this.principalKey(principal)))
    const rows = this.storage.prepare<{ workspace_id: string | null }>(
      `SELECT DISTINCT workspace_id FROM boss_agent_owner_employee_sessions
       WHERE tenant_id=? AND user_id=? AND workspace_id IS NOT NULL`,
    ).all(principal.tenantId, principal.userId)
    for (const row of rows) {
      if (row.workspace_id) ids.add(row.workspace_id)
    }
    return ids
  }

  /**
   * TEST-OMU-082（R3 安全复审 F3 根禁闭）：外部 workspace/create 的 path 必须
   * 解析在该 Principal 的两个托管根（Boss Agent-租户工作区/Boss Agent-AI-员工工作区）之内；
   * 本谓词只做 resolve/relative 纯词法计算，覆盖 `..` 逃逸与绝对路径越界。
   * 符号链接外指不在本谓词覆盖范围（无 realpath/lstat），残余风险与裁决见
   * R3-CLOSURE §10.3（R-2：当前无可达写面，NOFOLLOW/openat2 硬化另立项）。
   * 适配器自身的服务端创建走内部方法，不经此谓词。
   */
  isManagedWorkspacePath(principal: OwnerPrincipal, inputPath: unknown): boolean {
    this.owners.assertActive(principal)
    if (typeof inputPath !== 'string' || inputPath.length === 0) return false
    const resolved = resolve(inputPath)
    return this.managedWorkspaceRoots(principal).some((root) => {
      const rel = relative(root, resolved)
      return rel === '' || (rel !== '..' && !rel.startsWith('..') && !isAbsolute(rel))
    })
  }

  private managedWorkspaceRoots(principal: OwnerPrincipal): string[] {
    const root = dirname(this.runtime.home)
    const tenant = this.workspaceSegment(principal.tenantId, 'workspace-tenant-invalid')
    const user = this.workspaceSegment(principal.userId, 'workspace-user-invalid')
    return [
      join(root, 'Boss Agent-租户工作区', tenant, user),
      join(root, 'Boss Agent-AI-员工工作区', tenant, user),
    ]
  }

  private workspacePathOfPersisted(principal: OwnerPrincipal, workspaceId: string): string {
    const legacy = join(dirname(this.runtime.home), 'Boss Agent 默认工作区')
    if (workspaceId === 'workspace-owner') return legacy
    return this.workspacePath(principal, 'boss')
  }

  private async ensureWorkspaceDirectory(workspaceDirectory: string): Promise<void> {
    await mkdir(workspaceDirectory, { recursive: true, mode: 0o700 })
    const info = await stat(workspaceDirectory)
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) {
      throw new Error('workspace-directory-permission-denied')
    }
  }

  private async ensureOwnerWorkspace(principal: OwnerPrincipal): Promise<string> {
    const cacheKey = this.ownerWorkspaceCacheKey(principal)
    const cached = this.ownerWorkspaceIds.get(cacheKey)
    if (cached) return cached
    const workspaceDirectory = this.workspacePath(principal, 'boss')
    await this.ensureWorkspaceDirectory(workspaceDirectory)
    this.owners.assertActive(principal)
    const result = await this.runtime.rpc<{
      workspace?: { workspaceId?: string; title?: string; path?: string }
    }>('workspace/create', { request: { path: workspaceDirectory } }, this.forwardGuard(principal))
    this.owners.assertActive(principal)
    const workspace = result.value?.workspace
    const workspaceId = workspace?.workspaceId
    if (result.httpStatus !== 200 || result.errorCode || !workspaceId) {
      throw new Error(result.errorCode ?? 'harness-workspace-create-failed')
    }
    if (workspace?.title !== 'Boss Agent 默认工作区') {
      const renamed = await this.runtime.rpc('workspace/rename', {
        request: { workspaceId, title: 'Boss Agent 默认工作区' },
      }, this.forwardGuard(principal))
      if (renamed.httpStatus !== 200 || renamed.errorCode) {
        throw new Error(renamed.errorCode ?? 'harness-workspace-rename-failed')
      }
      this.owners.assertActive(principal)
    }
    this.cacheOwnerWorkspace(principal, workspaceId)
    return workspaceId
  }

  /**
   * One-time, idempotent title normalization for the mapped owner workspace.
   * Steady-state butler sessions created before the Chinese default title was
   * introduced keep their original harness title; rename it so the surface shows
   * the expected `Boss Agent 默认工作区` label. Only invoked when the session is
   * already in the current runtime generation, so the workspace is reachable.
   */
  private async normalizeOwnerWorkspaceTitle(
    principal: OwnerPrincipal,
    workspaceId: string,
  ): Promise<void> {
    if (!workspaceId) return
    this.owners.assertActive(principal)
    try {
      await this.runtime.rpc('workspace/rename', {
        request: { workspaceId, title: 'Boss Agent 默认工作区' },
      }, this.forwardGuard(principal))
    } catch (error) {
      // 普通标题失败可忽略；底层凭据等待后的撤权拒绝不得被容错吞掉。
      if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
    }
  }

  /**
   * Renaming an employee Workspace is cosmetic. Harness enforces global title
   * uniqueness, so an older registration from a different profile path may
   * already own the expected title (observed after a runtime home migration:
   * `workspace/name-conflict` broke every "对话" click). Keep the created
   * Workspace usable under its existing title instead of blocking the session.
   */
  private async normalizeEmployeeWorkspaceTitle(
    principal: OwnerPrincipal,
    workspaceId: string,
    expectedTitle: string,
  ): Promise<void> {
    if (!workspaceId) return
    this.owners.assertActive(principal)
    try {
      await this.runtime.rpc('workspace/rename', {
        request: { workspaceId, title: expectedTitle },
      }, this.forwardGuard(principal))
    } catch (error) {
      if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
    }
  }

  /**
   * Per-employee Workspace: each published AI employee session gets its own
   * harness Workspace so its history and files stay separate from the butler's
   * default workspace. Creation is idempotent per (path) per harness contract,
   * so a re-projection or restart reuses the same workspace.
   */
  private async ensureEmployeeWorkspace(
    principal: OwnerPrincipal,
    employeeDefinitionId: string,
    employeeDefinitionVersion: number,
  ): Promise<string> {
    const generation = this.runtime.metadata().runtimeGeneration
    const cacheKey = `${principal.tenantId}:${principal.userId}:${employeeDefinitionId}:${employeeDefinitionVersion}`
    const cached = this.employeeWorkspaceIds.get(cacheKey)
    if (cached) return cached
    const employee = this.storage.prepare<{ name: string }>(
      `SELECT name FROM boss_agent_owner_employee_definitions
       WHERE tenant_id=? AND employee_id=? AND version=?`,
    ).get(principal.tenantId, employeeDefinitionId, employeeDefinitionVersion)
    const displayName = employee?.name ?? employeeDefinitionId
    const workspaceDirectory = this.workspacePath(principal, 'employee', displayName)
    await this.ensureWorkspaceDirectory(workspaceDirectory)
    this.owners.assertActive(principal)
    const result = await this.runtime.rpc<{
      workspace?: { workspaceId?: string; title?: string }
    }>('workspace/create', { request: { path: workspaceDirectory } }, this.forwardGuard(principal))
    this.owners.assertActive(principal)
    const workspaceId = result.value?.workspace?.workspaceId
    if (result.httpStatus !== 200 || result.errorCode || !workspaceId) {
      throw new Error(result.errorCode ?? 'harness-workspace-create-failed')
    }
    const expectedTitle = `AI 员工-${displayName}`
    if (result.value?.workspace?.title !== expectedTitle) {
      await this.normalizeEmployeeWorkspaceTitle(principal, workspaceId, expectedTitle)
      this.owners.assertActive(principal)
    }
    this.employeeWorkspaceIds.set(cacheKey, workspaceId)
    this.rememberManagedWorkspace(principal, workspaceId)
    return workspaceId
  }

  private async openNative(
    principal: OwnerPrincipal,
    sessionId: string,
    presetId: string,
    workspaceId?: string,
    fileRoot?: string,
  ): Promise<void> {
    const resolvedWorkspaceId = workspaceId ?? await this.ensureOwnerWorkspace(principal)
    if (fileRoot) await this.ensureWorkspaceDirectory(fileRoot)
    this.owners.assertActive(principal)
    this.nativeResumeInFlight.add(sessionId)
    try {
      const result = await this.runtime.rpc<{ sessionId?: string }>('session/create', {
        request: {
          sessionId,
          workspaceId: resolvedWorkspaceId,
          agentPreset: presetId,
        },
      }, this.forwardGuard(principal))
      if (result.httpStatus !== 200 || result.errorCode || result.value?.sessionId !== sessionId) {
        throw new Error(result.errorCode ?? 'harness-session-create-failed')
      }
    } finally {
      this.nativeResumeInFlight.delete(sessionId)
    }
  }

  private ownedSession(
    principal: OwnerPrincipal,
    sessionId: string,
    storage: Pick<BossAgentStorage, 'prepare'> = this.storage,
  ): SessionRow | undefined {
    this.owners.assertActive(principal, storage)
    if (!sessionId) return undefined
    return storage.prepare<SessionRow>(
      `SELECT * FROM boss_agent_owner_employee_sessions
       WHERE (employee_session_id=? OR harness_session_id=?) AND tenant_id=? AND user_id=?`,
    ).get(sessionId, sessionId, principal.tenantId, principal.userId)
  }

  private publicMapping(row: SessionRow): EmployeeSessionMapping {
    const current = this.runtime.metadata().runtimeGeneration
    return {
      sessionId: row.harness_session_id,
      employeeSessionId: row.employee_session_id,
      employeeDefinitionId: row.employee_definition_id,
      employeeDefinitionVersion: row.employee_definition_version,
      presetId: row.preset_id,
      runtimeGeneration: row.runtime_generation,
      profileVersion: row.profile_version,
      harnessCommit: row.harness_commit,
      ...row.previous_harness_session_id ? { previousSessionId: row.previous_harness_session_id } : {},
      ...row.workspace_id ? { workspaceId: row.workspace_id } : {},
      state: row.state,
    }
  }
}

function employeeSnapshot(employee: EmployeeDefinition): Record<string, unknown> {
  return {
    name: employee.name,
    persona: employee.persona,
    skills: employee.skills,
    connectionIds: employee.connectionIds,
    tools: employee.tools,
    scopes: employee.scopes,
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}
