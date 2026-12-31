import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { AuditService } from '@boss-agent/audit'
import {
  OWNER_CONFIRMATION_ACTION,
  canonicalHash,
  type EmployeeDefinition,
  type HumanOwnerActor,
  type OwnerConfirmation,
  type OwnerConfirmationAction,
  type OwnerConfirmationCard,
  type OwnerConfirmationChallenge,
  type OwnerConnection,
  type OwnerConnectionSummary,
  type OwnerConnectionType,
  type OwnerLoginResult,
  type OwnerPrincipal,
  type OwnerRole,
  type ButlerDraft,
  type ButlerState,
  type ButlerTask,
  type ButlerTaskEvent,
  type ButlerTaskStatus,
} from '@boss-agent/contracts'
import type { BossAgentStorage, TransactionScope } from '@boss-agent/storage'
import {
  newId,
  parseJson,
  readOnlyTools,
  requiredAvatar,
  requiredIdentifier,
  requiredKey,
  requiredText,
  requiredVersion,
  safeConfiguration,
  stringList,
} from './validation.js'
import { sanitizeOwnerText } from './sanitize.js'
import { assessOntologyIntegrity, type IntegrityTableFacts } from '../integration/ontology-integrity.js'

const NUMERIC_PHYSICAL_TYPE = /^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real)\b/iu
const TEMPORAL_PHYSICAL_TYPE = /^(?:date|datetime|timestamp|time)\b/iu

function isNumericPhysicalType(dataType: string): boolean {
  return NUMERIC_PHYSICAL_TYPE.test(dataType)
}

export interface CreateConnectionInput {
  readonly connectionId: string
  readonly type: OwnerConnectionType
  readonly config: Readonly<Record<string, unknown>>
  readonly idempotencyKey: string
}

export interface CreateEmployeeInput {
  readonly employeeId: string
  readonly name: string
  /** 展示层一句话简介（主用户端卡片/总览）；与运行时 persona（soul.md）分离。 */
  readonly description?: string
  readonly persona?: string
  readonly avatar?: string
  readonly skills?: readonly string[]
  readonly tools?: readonly string[]
  readonly scopes?: readonly string[]
  readonly idempotencyKey: string
}

export interface UpdateEmployeeInput extends CreateEmployeeInput {
  readonly resourceVersion: number
  /** 角色管理弹窗的「关联系统」多选：本次更新要绑定的企业系统连接清单。
   * 缺省保留现有绑定（老调用不传也不会清空）；传了就整体替换。 */
  readonly connectionIds?: readonly string[]
}

export interface ConfirmationRequestInput {
  readonly action: OwnerConfirmationAction
  readonly resourceId: string
  readonly resourceVersion: number
  readonly params: unknown
  readonly ttlMs?: number
}

export interface ConfirmationExecutionInput {
  readonly confirmationId: string
  readonly nonce: string
  readonly actor: HumanOwnerActor
  readonly idempotencyKey: string
}

export interface EnableConnectionInput extends ConfirmationExecutionInput {
  readonly connectionId: string
  readonly resourceVersion: number
}

export interface PublishEmployeeInput extends ConfirmationExecutionInput {
  readonly employeeId: string
  readonly resourceVersion: number
}

export interface BindEmployeeConnectionInput extends ConfirmationExecutionInput {
  readonly employeeId: string
  readonly resourceVersion: number
  readonly connectionId: string
  readonly connectionVersion: number
}

export interface CreateButlerDraftInput {
  readonly kind: ButlerDraft['kind']
  readonly resourceId: string
  readonly resourceVersion: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly idempotencyKey: string
}

/** TASK-OMU-04：principal/create 入参。userId 走标识符白名单；displayName 可空。 */
export interface CreatePrincipalInput {
  readonly userId: string
  readonly displayName?: string | null
  readonly role: OwnerRole
}

/** principal/list 行视图：只暴露管理页所需字段，零凭据（REQ-OMU-011）。 */
export interface PrincipalView {
  readonly userId: string
  readonly displayName: string
  readonly role: OwnerRole
  readonly disabled: boolean
  /** 由 locked_until 与当前时间派生的纯状态位（用户裁决：不回传时间戳）。 */
  readonly lockedUntil: boolean
}

export interface DataScopeDraftInput {
  readonly employeeId: string
  readonly connectionId: string
  readonly capabilityScope: string
  readonly entityName: string
  readonly scopeProperty: string
  readonly mode: 'explicit-values' | 'all'
  readonly allowedValues: readonly string[]
  readonly idempotencyKey: string
}

export interface DataScopeDisplay {
  readonly employeeName: string
  readonly connectionName: string
  readonly entityName: string
  readonly scopeProperty: string
  readonly allowedValues: readonly string[]
  readonly ontologyVersion: number
}

export interface PluginConfirmationDisplay {
  readonly title: string
  readonly target: string
  readonly profileId: string
  readonly reason: string
}

export type ConfirmationDisplay = DataScopeDisplay | PluginConfirmationDisplay

export interface DataScopeExecutionInput extends Omit<ConfirmationExecutionInput, 'actor'> {
  readonly employeeId: string
  readonly connectionId: string
  readonly capabilityScope: string
  readonly entityName: string
}

export interface DataScopeConfig {
  readonly employeeId: string
  readonly connectionId: string
  readonly capabilityScope: string
  readonly entityName: string
  readonly scopeProperty: string
  readonly allowedValues: readonly string[]
  readonly mode: 'explicit-values' | 'all'
  readonly status: 'draft' | 'active'
  readonly ontologyVersion: number
  readonly publishedBy: string | null
  readonly updatedAt: string
}

export interface DecideButlerDraftInput {
  readonly draftId: string
  readonly approved: boolean
}

export interface CreateButlerTaskInput {
  readonly title: string
  readonly brief: string
  readonly deliverable: string
  readonly acceptanceCriteria: readonly string[]
  readonly priority?: number
  readonly idempotencyKey: string
}

export interface AssignButlerTaskInput {
  readonly taskId: string
  readonly employeeId: string
  readonly employeeSessionId: string
}

export interface ReportButlerTaskInput {
  readonly taskId: string
  readonly outcome: 'done' | 'blocked'
  readonly summary: string
  readonly deliverableRef?: string
  readonly reason?: string
  readonly actingEmployeeId: string
  readonly actingEmployeeSessionId: string
}

export interface VerifyButlerTaskInput {
  readonly taskId: string
  readonly accepted: boolean
  readonly note?: string
}

export interface CancelButlerTaskInput {
  readonly taskId: string
  readonly reason?: string
}

interface ButlerTaskRow {
  task_id: string
  tenant_id: string
  user_id: string
  title: string
  brief: string
  deliverable: string
  acceptance_criteria_json: string
  priority: number
  status: ButlerTaskStatus
  assigned_employee_id: string | null
  assigned_employee_session_id: string | null
  created_by_butler: number
  result_json: string | null
  idempotency_key: string
  created_at: string
  updated_at: string
}

interface ButlerTaskEventRow {
  event_id: string
  task_id: string
  tenant_id: string
  transition: ButlerTaskEvent['transition']
  actor: string
  reason: string | null
  payload_json: string | null
  created_at: string
}

interface PrincipalRow {
  tenant_id: string
  user_id: string
  role: OwnerRole
  password_salt: Uint8Array
  password_hash: Uint8Array
  must_change: number
  failed_attempts: number
  locked_until: string | null
  disabled: number
  /** 0033+: 主用户端显示名；NULL 回落 user_id。 */
  display_name: string | null
}

interface ConnectionRow {
  tenant_id: string
  connection_id: string
  type: OwnerConnectionType
  config_json: string
  credential_ref: string
  status: OwnerConnection['status']
  version: number
  created_at: string
  updated_at: string
}

interface ConnectionSummaryRow {
  tenant_id: string
  connection_id: string
  status: 'pending' | 'ready' | 'failed'
  summary_text: string | null
  model: string | null
  table_count: number | null
  error_code: string | null
  generated_at: string | null
  created_at: string
  updated_at: string
}

interface EmployeeRow {
  tenant_id: string
  employee_id: string
  version: number
  name: string
  description: string | null
  persona: string
  avatar: string | null
  skills_json: string
  connection_ids_json: string
  tools_json: string
  scopes_json: string
  status: EmployeeDefinition['status']
  created_at: string
}

interface ConfirmationRow {
  confirmation_id: string
  tenant_id: string
  user_id: string
  action: OwnerConfirmationAction
  resource_id: string
  resource_version: number
  parameter_hash: string
  nonce_hash: string
  actor_session_id: string
  expires_at: string
  status: OwnerConfirmation['status']
  created_at: string
  approved_at: string | null
  used_at: string | null
  display_json: string | null
  confirmation_nonce: string
}

interface OperationRow {
  parameter_hash: string
  status: string
  response_json: string | null
}

interface ButlerDraftRow {
  draft_id: string
  tenant_id: string
  user_id: string
  kind: ButlerDraft['kind']
  resource_id: string
  resource_version: number
  payload_json: string
  status: ButlerDraft['status']
  approval_id: string | null
  created_at: string
  updated_at: string
}

interface ButlerDelegationRow {
  delegation_id: string
  tenant_id: string
  user_id: string
  employee_id: string
  employee_definition_version: number
  delegated_at: string
}

const CONFIRMATION_ACTIONS = new Set<string>(Object.values(OWNER_CONFIRMATION_ACTION))

interface SnapshotCoverageHint {
  readonly complete: boolean
  readonly detail: string
}

interface ProbeBudgetHint {
  readonly exhausted: boolean
  readonly valueDomainIncomplete: boolean
  readonly limit: number
  readonly overBudget: number
}

/**
 * 从快照 JSON 里读覆盖度（R14）。旧快照、解析失败、字段缺失一律返回 null
 * ——「没有判定」必须与「判定为完整」区分开，上层据此披露「无法确认」。
 */
function readSnapshotCoverage(json: unknown): SnapshotCoverageHint | null {
  if (typeof json !== 'string' || json.length === 0) return null
  try {
    const parsed = JSON.parse(json) as { coverage?: unknown }
    const coverage = parsed?.coverage
    if (!coverage || typeof coverage !== 'object') return null
    const record = coverage as Record<string, unknown>
    if (typeof record['complete'] !== 'boolean') return null
    return {
      complete: record['complete'],
      detail: typeof record['detail'] === 'string' && record['detail'].length > 0
        ? record['detail']
        : '结构快照判定数据覆盖不完整',
    }
  } catch {
    return null
  }
}

/** 从草案 JSON 的 provenance.probeBudget 读探针预算账本（R13）。 */
function readProbeBudget(json: unknown): ProbeBudgetHint | null {
  if (typeof json !== 'string' || json.length === 0) return null
  try {
    const parsed = JSON.parse(json) as { provenance?: { probeBudget?: unknown } }
    const budget = parsed?.provenance?.probeBudget
    if (!budget || typeof budget !== 'object') return null
    const record = budget as Record<string, unknown>
    return {
      exhausted: record['exhausted'] === true,
      valueDomainIncomplete: record['valueDomainIncomplete'] === true,
      limit: typeof record['limit'] === 'number' ? record['limit'] : 0,
      overBudget: typeof record['overBudget'] === 'number' ? record['overBudget'] : 0,
    }
  } catch {
    return null
  }
}

/** 宽松解析 JSON（完整性核对输入）：非法或非对象返回 null，核对按无草案跳过。 */
function parseJsonSafe(json: unknown): Record<string, unknown> | null {
  if (typeof json !== 'string' || json.length === 0) return null
  try {
    const parsed = JSON.parse(json) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/**
 * 结构快照 JSON → 完整性核对表事实（表名/主键/全部列名）。
 * 与 readSnapshotCoverage 读同一份快照；解析失败返回空表清单——核对按
 * 「读不到证据不默认完整」处理，不抛错（披露通道不得因核对失败中断）。
 */
function readSnapshotTableFacts(json: unknown): IntegrityTableFacts[] {
  if (typeof json !== 'string' || json.length === 0) return []
  try {
    const parsed = JSON.parse(json) as {
      tables?: Array<{ name?: unknown; primaryKey?: unknown; columns?: unknown }>
    }
    return (Array.isArray(parsed.tables) ? parsed.tables : []).map(table => ({
      name: String(table?.name ?? ''),
      primaryKey: Array.isArray(table?.primaryKey) ? table.primaryKey.map(column => String(column)) : [],
      columns: Array.isArray(table?.columns)
        ? (table.columns as Array<{ name?: unknown }>).map(column => String(column?.name ?? ''))
        : [],
    }))
  } catch {
    return []
  }
}
const DEFAULT_TOOLS = ['connection.query', 'data.analyze'] as const
/** data.analyze 的服务端授权同时检查 tools 与 analysis 技能；定义缺一即 capability-skill-denied。 */
const REQUIRED_ANALYSIS_SKILL = 'analysis'
const ONTOLOGY_GENERATION_SKILL = 'boss-agent-ontology-generation'
const DEFAULT_BUTLER_SKILLS = [REQUIRED_ANALYSIS_SKILL, ONTOLOGY_GENERATION_SKILL] as const
const DEFAULT_BUTLER_OFFICE_SKILLS = [
  'boss-agent-meeting-minutes',
  'boss-agent-weekly-report',
  'boss-agent-business-email',
  'boss-agent-document-brief',
] as const
const DEFAULT_BUTLER_ID = 'ai-butler' as const
/** Boss Agent（主用户助理）：安装即有的唯一超级入口角色。Boss Agent 专指
 * 直接服务 Owner 的这个 Agent；员工专家有各自的名字，不再叫「贴身智能助手」。 */
const DEFAULT_BUTLER_NAME = 'Boss Agent'
/** Boss Agent 展示层简介（总览 AI 团队/专家卡）；一句话，不是运行时人格。 */
const DEFAULT_BUTLER_DESCRIPTION =
  '主用户的专属 AI 助理：拆解经营目标、调度专家团队、汇总结果并提交待确认草案。'
const DEFAULT_BUTLER_PERSONA = [
  '你是 Boss Agent（主用户助理），直接服务 Owner 的专属 AI，也是整个专家团队的最高调度者。',
  '遇到任务先判断类型：财务类派给财务专家，销售类派给销售专家，以此类推；先用 boss_agent_butler_status 查看专家名册，没有匹配专家时才自己处理。',
  '用户提到企业知识、知识空间或具体制度/手册/文档，且回答需要其中的事实时，先用 boss_agent_search_knowledge 检索（不传 spaceId 搜全部可见范围，已知空间再传 spaceId）；只有标题或正文直接相关且带 citationRef 的命中才能引用，未命中就如实说知识库无相关记录。不要凭历史记忆断言没有知识检索工具。',
  '需要专家执行的任务必须建卡派发：每张任务卡要有明确的交付物（deliverable）和可核对的验收标准（acceptanceCriteria），派发前先收集专家需要的上下文写进任务书；用 boss_agent_butler_task_assign 派发，只有工具结果返回承接会话凭证才算派发成功。',
  '专家上报完成（reported_done）后，必须亲自按验收标准核对交付物，用 boss_agent_butler_task_assign action=verify 确认后才能向 Owner 汇报完成；专家上报受阻（blocked）时不要自动重试，给出决策建议。',
  '只提交连接启用、员工发布、绑定变更等配置草案；Owner 明确批准前不得执行或声称已执行配置变更。',
  '第三方与数据库查询只读；工具结果必须由 Boss Agent Owner 工作台审计后返回。',
].join('\n')


function inputParamsHaveScopeOnly(params: unknown): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false
  const keys = Object.keys(params)
  return keys.length > 0 && keys.every(key => ['connectionId', 'capabilityScope', 'entityName'].includes(key))
}

export class OwnerService {
  private readonly audit: AuditService
  private readonly now: () => Date

  constructor(
    private readonly storage: BossAgentStorage,
    options: { now?: () => Date; audit?: AuditService } = {},
  ) {
    this.now = options.now ?? (() => new Date())
    this.audit = options.audit ?? new AuditService(storage)
  }

  /** 只读调用方复用本服务本体查询辅助的受控句柄；不提供事务与写入能力。 */
  get storageForRead(): Pick<BossAgentStorage, 'prepare'> {
    return this.storage
  }

  initializeOwner(tenantIdInput: string, userIdInput: string): {
    initialPassword: string
    passwordChangeRequired: true
  } {
    const tenantId = requiredIdentifier(tenantIdInput, 'tenant-invalid')
    const userId = requiredIdentifier(userIdInput, 'user-invalid')
    const principal: OwnerPrincipal = { tenantId, userId, role: 'admin' }
    const initialPassword = randomBytes(24).toString('base64url')
    const salt = randomBytes(16)
    const timestamp = this.now().toISOString()
    return this.storage.transaction((tx) => {
      const existing = tx.prepare<{ count: number }>(
        'SELECT COUNT(*) AS count FROM boss_agent_owner_principals WHERE tenant_id=?',
      ).get(tenantId)
      if ((existing?.count ?? 0) > 0) throw new Error('owner-initialization-closed')
      tx.prepare(
        `INSERT INTO boss_agent_owner_principals
          (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
           locked_until,disabled,created_at,updated_at)
         VALUES (?,?,'admin',?,?,1,0,NULL,0,?,?)`,
      ).run(tenantId, userId, salt, passwordHash(initialPassword, salt), timestamp, timestamp)
      tx.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,description,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES (?,?,1,?,?,?,?,?,?,?,'published',?)`,
      ).run(
        tenantId, DEFAULT_BUTLER_ID, DEFAULT_BUTLER_NAME, DEFAULT_BUTLER_DESCRIPTION, DEFAULT_BUTLER_PERSONA,
        JSON.stringify([...DEFAULT_BUTLER_SKILLS, ...DEFAULT_BUTLER_OFFICE_SKILLS]), JSON.stringify([]),
        // tools_json 是运行时装配面；scopes_json 是权限面（host-runtime
        // toolAllowed 与 /internal/boss-agent/runtime/* 的 scope 复核都读 scopes）。
        // 两处必须同源：0044 迁移对既有租户补的也是这七项，新租户首启即一致，
        // 否则智能助手接入类工具在新装环境会因缺 butler.status 被静默摘掉。
        JSON.stringify(['butler.connection.draft', 'butler.employee.draft', 'butler.connection.bind', 'butler.status', 'butler.task.dispatch', 'knowledge.search', 'knowledge.read']),
        JSON.stringify(['butler.connection.draft', 'butler.employee.draft', 'butler.connection.bind', 'butler.status', 'butler.task.dispatch', 'knowledge.search', 'knowledge.read']), timestamp,
      )
      for (const skill of [...DEFAULT_BUTLER_SKILLS, ...DEFAULT_BUTLER_OFFICE_SKILLS]) {
        tx.prepare(
          `INSERT INTO boss_agent_owner_skill_switches
            (tenant_id,employee_id,skill,active,updated_at)
           VALUES (?,?,?,1,?)`,
        ).run(tenantId, DEFAULT_BUTLER_ID, skill, timestamp)
      }
      this.appendAudit(tx, principal, 'owner.initialize', true, null, 'owner-initialized')
      return { initialPassword, passwordChangeRequired: true as const }
    })
  }

  // must_change also applies to password resets. Only the original, server-held
  // bootstrap secret can identify an untouched local installation.
  hasInitialPassword(secret: string): boolean {
    const user = this.principalRow(this.storage, 'tenant-local', 'owner')
    return !!user && user.role === 'admin' && user.disabled === 0 && user.must_change === 1
      && (!user.locked_until || new Date(user.locked_until) <= this.now())
      && timingSafeEqual(passwordHash(secret, user.password_salt), user.password_hash)
  }

  login(tenantIdInput: string, userIdInput: string, passwordInput: string): OwnerLoginResult {
    const tenantId = requiredIdentifier(tenantIdInput, 'tenant-invalid')
    const userId = requiredIdentifier(userIdInput, 'user-invalid')
    // 审计载体：拒绝路径只记录 tenant/userId，角色无意义；成功路径下方用库行真实角色覆盖。
    const auditPrincipal: OwnerPrincipal = { tenantId, userId, role: 'admin' }
    const password = passwordInput
    const outcome = this.storage.transaction((tx): OwnerLoginResult & { error?: string } => {
      const user = this.principalRow(tx, tenantId, userId)
      const salt = user?.password_salt ?? new TextEncoder().encode('boss-agent-owner-unknown-user')
      const expected = user?.password_hash ?? passwordHash('boss-agent-owner-unknown-password', salt)
      const candidate = passwordHash(password, salt)
      const matches = timingSafeEqual(candidate, expected)
      const locked = user?.locked_until !== null
        && user?.locked_until !== undefined
        && new Date(user.locked_until) > this.now()
      if (!user || user.disabled === 1 || locked || !matches) {
        const attempts = matches ? user?.failed_attempts ?? 0 : (user?.failed_attempts ?? 0) + 1
        const shouldLock = !locked && attempts >= 5
        const lockedUntil = shouldLock
          ? new Date(this.now().getTime() + 15 * 60_000).toISOString()
          : locked
            ? user?.locked_until ?? null
            : null
        if (user) {
          tx.prepare(
            `UPDATE boss_agent_owner_principals
             SET failed_attempts=?, locked_until=?, updated_at=?
             WHERE tenant_id=? AND user_id=?`,
          ).run(shouldLock ? 0 : attempts, lockedUntil, this.now().toISOString(), tenantId, userId)
        }
        const code = locked || shouldLock ? 'login-locked' : 'login-denied'
        this.appendAudit(tx, auditPrincipal, 'owner.login', false, code, code)
        return { principal: auditPrincipal, passwordChangeRequired: false, error: code }
      }
      tx.prepare(
        `UPDATE boss_agent_owner_principals
         SET failed_attempts=0, locked_until=NULL, updated_at=?
         WHERE tenant_id=? AND user_id=?`,
      ).run(this.now().toISOString(), tenantId, userId)
      // SEC-OMU-002：principal 角色实时取库行，登录会话写入与后续快照比对均以此为准。
      const principal: OwnerPrincipal = { tenantId, userId, role: user.role }
      this.appendAudit(tx, principal, 'owner.login', true, null, 'owner-login')
      return { principal, passwordChangeRequired: user.must_change === 1 }
    })
    if (outcome.error) throw new Error(outcome.error)
    return { principal: outcome.principal, passwordChangeRequired: outcome.passwordChangeRequired }
  }

  changePassword(
    tenantId: string,
    userId: string,
    currentPassword: string,
    nextPassword: string,
  ): OwnerLoginResult {
    this.login(tenantId, userId, currentPassword)
    if (typeof nextPassword !== 'string' || nextPassword.length < 12 || nextPassword.length > 1024) {
      throw new Error('password-too-weak')
    }
    if (nextPassword === currentPassword) throw new Error('password-reuse-denied')
    const salt = randomBytes(16)
    return this.storage.transaction((tx) => {
      const changed = tx.prepare(
        `UPDATE boss_agent_owner_principals
         SET password_salt=?, password_hash=?, must_change=0, failed_attempts=0,
             locked_until=NULL, updated_at=?
         WHERE tenant_id=? AND user_id=? AND disabled=0`,
      ).run(
        salt,
        passwordHash(nextPassword, salt),
        this.now().toISOString(),
        tenantId,
        userId,
      )
      if (changed.changes !== 1) throw new Error('owner-current-principal-required')
      // 角色取库行（member 自助改密同路径），不沿用历史 admin 硬编码。
      const row = this.principalRow(tx, tenantId, userId)
      if (!row) throw new Error('owner-current-principal-required')
      const principal: OwnerPrincipal = { tenantId, userId, role: row.role }
      this.appendAudit(tx, principal, 'owner.password.change', true, null, 'owner-password-changed')
      return { principal, passwordChangeRequired: false }
    })
  }

  /** Owner 账户信息（设置页身份卡）：登录身份 + 显示名。零秘密字段。
   * 矩阵 §4：profile/* 对 admin/member 同时开放，走 assertActive。 */
  profile(principal: OwnerPrincipal): { tenantId: string; userId: string; displayName: string } {
    this.assertActive(principal)
    const user = this.principalRow(this.storage, principal.tenantId, principal.userId)
    return {
      tenantId: principal.tenantId,
      userId: principal.userId,
      displayName: user?.display_name?.trim() || principal.userId,
    }
  }

  /** 修改显示名（Owner 设置页）。登录身份 user_id 不变；仅展示层字段。
   * 矩阵 §4：profile/* 成员可用，走 assertActive。 */
  renameDisplay(
    principal: OwnerPrincipal,
    displayName: string,
  ): { tenantId: string; userId: string; displayName: string } {
    this.assertActive(principal)
    const name = typeof displayName === 'string' ? displayName.trim() : ''
    if (name.length === 0 || name.length > 64) throw new Error('display-name-invalid')
    const changed = this.storage.prepare(
      'UPDATE boss_agent_owner_principals SET display_name=?, updated_at=? WHERE tenant_id=? AND user_id=? AND disabled=0',
    ).run(name, this.now().toISOString(), principal.tenantId, principal.userId)
    if (changed.changes !== 1) throw new Error('owner-current-principal-required')
    this.appendAudit(this.storage, principal, 'owner.profile.rename', true, null, 'owner-display-name-changed')
    return this.profile(principal)
  }

  /**
   * 管理面断言（SEC-OMU-001/002）：实时读库，不信任会话角色快照。
   * 通过条件：行存在 + 库角色=admin + 快照与库一致 + 未禁用 + 无强制改密挂起。
   * 任一不满足统一抛 owner-current-principal-required（稳定错误码，不泄露具体原因）。
   */
  assertAdmin(principal: OwnerPrincipal, storage: Pick<BossAgentStorage, 'prepare'> = this.storage): void {
    const user = this.principalRow(storage, principal?.tenantId, principal?.userId)
    if (
      !user
      || principal.role !== 'admin'
      || user.role !== principal.role
      || user.disabled === 1
      || user.must_change === 1
    ) {
      throw new Error('owner-current-principal-required')
    }
  }

  /**
   * 活跃账号断言（矩阵 §4 成员可用路径）：与 assertAdmin 同样实时读库并比对
   * 角色快照（SEC-OMU-002），但不限制平台角色——admin/member 均可通过。
   * 禁用、强制改密挂起、快照不一致、行不存在一律 fail-closed。
   */
  assertActive(principal: OwnerPrincipal, storage: Pick<BossAgentStorage, 'prepare'> = this.storage): void {
    const user = this.principalRow(storage, principal?.tenantId, principal?.userId)
    if (
      !user
      || user.role !== principal.role
      || user.disabled === 1
      || user.must_change === 1
    ) {
      throw new Error('owner-current-principal-required')
    }
  }

  /**
   * SEC-OMU-002 native 内部桥身份派生：employee_sessions 表无角色列，按
   * (tenant,user) 实时查 principals 表取库行真实角色。行不存在/禁用/强制改密
   * 一律 fail-closed（owner-current-principal-required），不返回任何硬编码身份。
   * 供 session-adapter.nativeContext 与知识/answer-review 内部桥统一调用。
   */
  requireActivePrincipal(tenantId: string, userId: string): OwnerPrincipal {
    const user = this.principalRow(this.storage, tenantId, userId)
    if (!user || user.disabled === 1 || user.must_change === 1) {
      throw new Error('owner-current-principal-required')
    }
    return { tenantId, userId, role: user.role }
  }

  enterButler(principal: OwnerPrincipal): ButlerState {
    // 矩阵 §4：默认智能助手对 admin/member 同时开放（REQ-OMU-018），活跃账号即可。
    this.assertActive(principal)
    this.storage.transaction((tx) => {
      this.assertActive(principal, tx)
      tx.prepare(
        `INSERT INTO boss_agent_owner_employee_defaults
          (tenant_id,user_id,employee_definition_id,employee_definition_version,updated_at)
         VALUES (?,?,'ai-butler',?,?)
         ON CONFLICT(tenant_id,user_id) DO UPDATE SET
           employee_definition_id=excluded.employee_definition_id,
           employee_definition_version=excluded.employee_definition_version,
           updated_at=excluded.updated_at`,
      ).run(
        principal.tenantId,
        principal.userId,
        this.employeeRow(tx, principal.tenantId, 'ai-butler')?.version ?? 1,
        this.now().toISOString(),
      )
      this.appendAudit(tx, principal, 'owner.butler.enter', true, null, 'owner-butler-entered')
    })
    return this.butlerState(principal)
  }

  getButlerState(principal: OwnerPrincipal): ButlerState {
    this.assertActive(principal)
    return this.butlerState(principal)
  }

  createButlerDraft(principal: OwnerPrincipal, input: CreateButlerDraftInput): ButlerDraft {
    return this.guarded(principal, 'butler.draft.create', () => {
      const resourceId = requiredIdentifier(input.resourceId, 'butler-resource-invalid')
      const resourceVersion = requiredVersion(input.resourceVersion)
      const payload = safeConfiguration(input.payload)
      return this.runIdempotent(principal, 'butler.draft.create', input.idempotencyKey, input, (tx) => {
        this.assertButlerDraftResource(tx, principal, input.kind, resourceId, resourceVersion, payload)
        const timestamp = this.now().toISOString()
        const draftId = newId()
        tx.prepare(
          `INSERT INTO boss_agent_owner_butler_drafts
            (draft_id,tenant_id,user_id,kind,resource_id,resource_version,payload_json,
             status,approval_id,created_by_butler,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,'draft',NULL,1,?,?)`,
        ).run(
          draftId, principal.tenantId, principal.userId, input.kind,
          resourceId, resourceVersion, JSON.stringify(payload), timestamp, timestamp,
        )
        return this.requireButlerDraft(tx, principal, draftId)
      })
    })
  }

  createButlerTask(principal: OwnerPrincipal, input: CreateButlerTaskInput): ButlerTask {
    return this.guarded(principal, 'butler.task.create', () => {
      const title = requiredText(input.title, 'butler-task-title-required', 200)
      const brief = requiredText(input.brief, 'butler-task-brief-required', 8000)
      const deliverable = requiredText(input.deliverable, 'butler-task-deliverable-required', 2000)
      // Acceptance criteria are human-readable check sentences (often Chinese),
      // not identifiers — validate shape and length, not the TOKEN pattern.
      const acceptanceCriteria = input.acceptanceCriteria.map((entry) => {
        if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 500) {
          throw new Error('butler-task-criteria-required')
        }
        return entry.trim()
      })
      if (acceptanceCriteria.length === 0 || new Set(acceptanceCriteria).size !== acceptanceCriteria.length) {
        throw new Error('butler-task-criteria-required')
      }
      const priority = input.priority === undefined ? 0 : input.priority
      if (!Number.isSafeInteger(priority) || (priority as number) < 0 || (priority as number) > 9) {
        throw new Error('butler-task-priority-invalid')
      }
      return this.runIdempotent(principal, 'butler.task.create', input.idempotencyKey, input, (tx) => {
        const timestamp = this.now().toISOString()
        const taskId = newId()
        tx.prepare(
          `INSERT INTO boss_agent_owner_butler_tasks
            (task_id,tenant_id,user_id,title,brief,deliverable,acceptance_criteria_json,
             priority,status,assigned_employee_id,assigned_employee_session_id,
             created_by_butler,result_json,idempotency_key,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?, 'open',NULL,NULL,1,NULL,?,?,?)`,
        ).run(
          taskId, principal.tenantId, principal.userId, title, brief, deliverable,
          JSON.stringify(acceptanceCriteria), priority,
          input.idempotencyKey, timestamp, timestamp,
        )
        this.appendTaskEvent(tx, principal, taskId, 'created', 'butler', null, {
          title, deliverable, acceptanceCriteria,
        })
        return this.requireButlerTask(tx, principal, taskId)
      })
    })
  }

  assignButlerTask(principal: OwnerPrincipal, input: AssignButlerTaskInput): ButlerTask {
    return this.guarded(principal, 'butler.task.assign', () => {
      const taskId = requiredIdentifier(input.taskId, 'butler-task-id-invalid')
      const employeeId = requiredIdentifier(input.employeeId, 'employee-id-invalid')
      const employeeSessionId = requiredIdentifier(input.employeeSessionId, 'employee-session-id-invalid')
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const task = this.requireButlerTask(tx, principal, taskId)
        // Same-target replay is a no-op returning the current assignment, so a
        // retried dispatch never fails after the first one succeeded.
        if (task.status !== 'open' && (
          task.assignedEmployeeId !== employeeId
          || task.assignedEmployeeSessionId !== employeeSessionId
        )) {
          throw new Error('butler-task-open-required')
        }
        if (task.status !== 'open') return task
        if (employeeId === DEFAULT_BUTLER_ID) throw new Error('butler-task-employee-denied')
        const employee = this.employeeRow(tx, principal.tenantId, employeeId)
        if (!employee || employee.status !== 'published') throw new Error('published-employee-definition-required')
        const session = tx.prepare<{ employee_session_id: string; employee_definition_id: string }>(
          `SELECT employee_session_id,employee_definition_id FROM boss_agent_owner_employee_sessions
           WHERE employee_session_id=? AND tenant_id=? AND user_id=?`,
        ).get(employeeSessionId, principal.tenantId, principal.userId)
        if (!session || session.employee_definition_id !== employeeId) {
          throw new Error('session-ownership-denied')
        }
        const timestamp = this.now().toISOString()
        tx.prepare(
          `UPDATE boss_agent_owner_butler_tasks
           SET status='assigned', assigned_employee_id=?, assigned_employee_session_id=?, updated_at=?
           WHERE task_id=? AND status='open'`,
        ).run(employeeId, employeeSessionId, timestamp, taskId)
        this.appendTaskEvent(tx, principal, taskId, 'assigned', 'butler', null, {
          employeeId, employeeSessionId,
        })
        this.appendAudit(tx, principal, 'butler.task.assign', true, null, `butler-task-assigned:${taskId}`)
        return this.requireButlerTask(tx, principal, taskId)
      })
    })
  }

  reportButlerTask(principal: OwnerPrincipal, input: ReportButlerTaskInput): ButlerTask {
    return this.guarded(principal, 'butler.task.report', () => {
      const taskId = requiredIdentifier(input.taskId, 'butler-task-id-invalid')
      const summary = requiredText(input.summary, 'butler-task-summary-required', 8000)
      if (input.outcome !== 'done' && input.outcome !== 'blocked') {
        throw new Error('butler-task-outcome-invalid')
      }
      const reason = input.outcome === 'blocked'
        ? requiredText(input.reason, 'butler-task-blocked-reason-required', 2000)
        : input.reason
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const task = this.requireButlerTask(tx, principal, taskId)
        if (
          task.assignedEmployeeId !== input.actingEmployeeId
          || task.assignedEmployeeSessionId !== input.actingEmployeeSessionId
        ) {
          throw new Error('butler-task-assignment-mismatch')
        }
        if (task.status !== 'assigned' && task.status !== 'running') {
          throw new Error('butler-task-active-required')
        }
        const timestamp = this.now().toISOString()
        const result = {
          summary,
          ...input.deliverableRef ? { deliverableRef: input.deliverableRef } : {},
        }
        const nextStatus = input.outcome === 'blocked' ? 'blocked' : 'reported_done'
        tx.prepare(
          `UPDATE boss_agent_owner_butler_tasks
           SET status=?, result_json=?, updated_at=?
           WHERE task_id=? AND status IN ('assigned','running')`,
        ).run(nextStatus, JSON.stringify(result), timestamp, taskId)
        this.appendTaskEvent(
          tx, principal, taskId, input.outcome === 'blocked' ? 'blocked' : 'reported_done',
          `expert:${input.actingEmployeeId}`, reason ?? null, result,
        )
        this.appendAudit(tx, principal, 'butler.task.report', true, null, `butler-task-${nextStatus}:${taskId}`)
        return this.requireButlerTask(tx, principal, taskId)
      })
    })
  }

  verifyButlerTask(principal: OwnerPrincipal, input: VerifyButlerTaskInput): ButlerTask {
    return this.guarded(principal, 'butler.task.verify', () => {
      const taskId = requiredIdentifier(input.taskId, 'butler-task-id-invalid')
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const task = this.requireButlerTask(tx, principal, taskId)
        if (task.status !== 'reported_done') throw new Error('butler-task-reported-done-required')
        const timestamp = this.now().toISOString()
        if (input.accepted) {
          tx.prepare(
            `UPDATE boss_agent_owner_butler_tasks SET status='done', updated_at=?
             WHERE task_id=? AND status='reported_done'`,
          ).run(timestamp, taskId)
          this.appendTaskEvent(tx, principal, taskId, 'done', 'butler', input.note ?? null, task.result)
        } else {
          tx.prepare(
            `UPDATE boss_agent_owner_butler_tasks SET status='running', updated_at=?
             WHERE task_id=? AND status='reported_done'`,
          ).run(timestamp, taskId)
          this.appendTaskEvent(tx, principal, taskId, 'reopened', 'butler', input.note ?? null, null)
        }
        this.appendAudit(
          tx, principal, 'butler.task.verify', true, null,
          `butler-task-${input.accepted ? 'done' : 'reopened'}:${taskId}`,
        )
        return this.requireButlerTask(tx, principal, taskId)
      })
    })
  }

  cancelButlerTask(principal: OwnerPrincipal, input: CancelButlerTaskInput): ButlerTask {
    return this.guarded(principal, 'butler.task.cancel', () => {
      const taskId = requiredIdentifier(input.taskId, 'butler-task-id-invalid')
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const task = this.requireButlerTask(tx, principal, taskId)
        if (task.status === 'done' || task.status === 'cancelled' || task.status === 'failed') {
          throw new Error('butler-task-terminal-required')
        }
        const timestamp = this.now().toISOString()
        tx.prepare(
          `UPDATE boss_agent_owner_butler_tasks SET status='cancelled', updated_at=?
           WHERE task_id=? AND status NOT IN ('done','cancelled','failed')`,
        ).run(timestamp, taskId)
        this.appendTaskEvent(tx, principal, taskId, 'cancelled', 'butler', input.reason ?? null, null)
        this.appendAudit(tx, principal, 'butler.task.cancel', true, null, `butler-task-cancelled:${taskId}`)
        return this.requireButlerTask(tx, principal, taskId)
      })
    })
  }

  decideButlerDraft(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    input: DecideButlerDraftInput,
  ): ButlerDraft {
    return this.guarded(principal, input.approved ? 'butler.draft.approve' : 'butler.draft.reject', () => {
      this.assertHumanActor(actor)
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const row = tx.prepare<ButlerDraftRow>(
          `SELECT * FROM boss_agent_owner_butler_drafts
           WHERE draft_id=? AND tenant_id=? AND user_id=?`,
        ).get(input.draftId, principal.tenantId, principal.userId)
        if (!row) throw new Error('butler-draft-not-found')
        if (row.status !== 'draft') throw new Error('butler-draft-not-decidable')
        const timestamp = this.now().toISOString()
        const status = input.approved ? 'approved' : 'rejected'
        const approvalId = newId()
        const draft = mapButlerDraft(row)
        const execution = input.approved
          ? this.executeButlerDraft(tx, principal, actor, draft, approvalId)
          : undefined
        tx.prepare(
          `UPDATE boss_agent_owner_butler_drafts SET status=?, approval_id=?, updated_at=?
           WHERE draft_id=? AND status='draft'`,
        ).run(status, approvalId, timestamp, input.draftId)
        if (input.approved) {
          const employeeId = execution!.employeeId
          const employeeVersion = execution!.employeeVersion
          tx.prepare(
            `INSERT INTO boss_agent_owner_butler_delegations
              (delegation_id,tenant_id,user_id,employee_id,employee_definition_version,
               status,delegated_by_butler,delegated_at)
             VALUES (?,?,?,?,?,'active',1,?)
             ON CONFLICT(tenant_id,user_id,employee_id,employee_definition_version) DO UPDATE SET
               status='active', delegated_by_butler=1, delegated_at=excluded.delegated_at`,
          ).run(newId(), principal.tenantId, principal.userId, employeeId, employeeVersion, timestamp)
        }
        const created = this.requireButlerDraft(tx, principal, input.draftId)
        this.appendAudit(
          tx, principal,
          input.approved ? 'butler.draft.approve' : 'butler.draft.reject',
          true, null, `butler-draft-${status}:${approvalId}`,
        )
        return created
      })
    })
  }

  private executeButlerDraft(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    draft: ButlerDraft,
    approvalId: string,
  ): { employeeId: string; employeeVersion: number } {
    const nonce = randomBytes(32).toString('base64url')
    const nonceHash = canonicalHash(nonce)
    const confirmationId = newId()
    const createdAt = this.now().toISOString()
    const expiresAt = new Date(this.now().getTime() + 60_000).toISOString()
    const params = this.butlerDraftParams(draft)
    tx.prepare(
      `INSERT INTO boss_agent_owner_confirmations
        (confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
         parameter_hash,nonce_hash,confirmation_nonce,actor_session_id,expires_at,
         status,created_at,approved_at,used_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'approved',?,?,NULL)`,
    ).run(
      confirmationId, principal.tenantId, principal.userId, draft.kind,
      draft.resourceId, draft.resourceVersion, canonicalHash(params), nonceHash, nonce,
      actor.sessionId, expiresAt, createdAt, createdAt,
    )
    tx.prepare(
      `INSERT INTO boss_agent_owner_butler_draft_confirmations
        (draft_id,confirmation_id,nonce_hash,actor_session_id,created_at)
       VALUES (?,?,?,?,?)`,
    ).run(draft.draftId, confirmationId, nonceHash, actor.sessionId, createdAt)
    const confirmation = {
      confirmationId,
      nonce,
      actor,
      idempotencyKey: `butler-draft:${approvalId}`,
    }
    if (draft.kind === OWNER_CONFIRMATION_ACTION.enableConnection) {
      this.consumeConfirmation(tx, principal, confirmation, {
        action: draft.kind,
        resourceId: draft.resourceId,
        resourceVersion: draft.resourceVersion,
        params,
      })
      const connection = this.requireConnection(tx, principal.tenantId, draft.resourceId)
      if (connection.status !== 'draft') throw new Error('draft-connection-required')
      tx.prepare(
        `UPDATE boss_agent_owner_connections SET status='enabled', updated_at=?
         WHERE tenant_id=? AND connection_id=? AND version=?`,
      ).run(createdAt, principal.tenantId, draft.resourceId, draft.resourceVersion)
      this.appendAudit(tx, principal, 'connection.enable', true, null, `butler-draft:${approvalId}`)
      return { employeeId: DEFAULT_BUTLER_ID, employeeVersion: this.employeeRow(tx, principal.tenantId, DEFAULT_BUTLER_ID)?.version ?? 1 }
    }
    if (draft.kind === OWNER_CONFIRMATION_ACTION.publishEmployee) {
      this.consumeConfirmation(tx, principal, confirmation, {
        action: draft.kind,
        resourceId: draft.resourceId,
        resourceVersion: draft.resourceVersion,
        params,
      })
      const employee = this.requireEmployee(tx, principal.tenantId, draft.resourceId, draft.resourceVersion)
      if (employee.status !== 'draft') throw new Error('employee-draft-not-found')
      tx.prepare(
        `UPDATE boss_agent_owner_employee_definitions SET status='published'
         WHERE tenant_id=? AND employee_id=? AND version=? AND status='draft'`,
      ).run(principal.tenantId, draft.resourceId, draft.resourceVersion)
      this.appendAudit(tx, principal, 'employee.publish', true, null, `butler-draft:${approvalId}`)
      return { employeeId: employee.employeeId, employeeVersion: employee.version }
    }
    const employee = this.requireEmployee(tx, principal.tenantId, draft.resourceId, draft.resourceVersion)
    const connectionId = requiredIdentifier(draft.payload.connectionId, 'connection-id-invalid')
    const connection = this.requireConnection(tx, principal.tenantId, connectionId)
    if (employee.status !== 'published') throw new Error('employee-published-version-required')
    if (connection.status !== 'enabled') throw new Error('enabled-connection-required')
    this.consumeConfirmation(tx, principal, confirmation, {
      action: draft.kind,
      resourceId: draft.resourceId,
      resourceVersion: draft.resourceVersion,
      params,
    })
    const nextVersion = draft.resourceVersion + 1
    const connectionIds = [...new Set([...employee.connectionIds, connectionId])]
    tx.prepare(
      `INSERT INTO boss_agent_owner_employee_definitions
        (tenant_id,employee_id,version,name,description,persona,skills_json,connection_ids_json,
         tools_json,scopes_json,status,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,'published',?)`,
    ).run(
      principal.tenantId, employee.employeeId, nextVersion, employee.name,
      employee.description, employee.persona,
      JSON.stringify(employee.skills), JSON.stringify(connectionIds), JSON.stringify(employee.tools),
      JSON.stringify(employee.scopes), createdAt,
    )
    this.appendAudit(tx, principal, 'employee.connection.bind', true, null, `butler-draft:${approvalId}`)
    return { employeeId: employee.employeeId, employeeVersion: nextVersion }
  }

  private butlerDraftParams(draft: ButlerDraft): Record<string, unknown> {
    if (draft.kind === OWNER_CONFIRMATION_ACTION.enableConnection) {
      return { connectionId: draft.resourceId, version: draft.resourceVersion, enabled: true }
    }
    if (draft.kind === OWNER_CONFIRMATION_ACTION.publishEmployee) {
      return { employeeId: draft.resourceId, version: draft.resourceVersion, publish: true }
    }
    return {
      employeeId: draft.resourceId,
      fromVersion: draft.resourceVersion,
      connectionId: requiredIdentifier(draft.payload.connectionId, 'connection-id-invalid'),
      connectionVersion: requiredVersion(draft.payload.connectionVersion),
    }
  }

  createConnection(principal: OwnerPrincipal, input: CreateConnectionInput): OwnerConnection {
    return this.guarded(principal, 'connection.create', () => {
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      // EIP P5：mysql 接入类型（P2 只读 connector；凭证仍走 Vault，秘密不入对话上下文）
      if (input.type !== 'http' && input.type !== 'sqlite' && input.type !== 'mysql' && input.type !== 'postgres') throw new Error('connection-type-denied')
      const config = safeConfiguration(input.config)
      const credentialRef = `connection:${principal.tenantId}:${connectionId}`
      return this.runIdempotent(principal, 'connection.create', input.idempotencyKey, input, (tx) => {
        const timestamp = this.now().toISOString()
        // 草案重提 = 原地更正：同 ID 已有 draft（还没启用过）时直接覆写配置，
        // 不撞 (tenant_id, connection_id) 主键 / (tenant_id, credential_ref) 唯一约束。
        // 草案从未生效，覆写无治理影响；已启用/停用的连接不允许原地覆写（走 rotate/disable）。
        const existing = tx.prepare(
          'SELECT status FROM boss_agent_owner_connections WHERE tenant_id=? AND connection_id=?',
        ).get(principal.tenantId, connectionId) as { status: string } | undefined
        if (existing) {
          if (existing.status !== 'draft') throw new Error('connection-already-provisioned')
          tx.prepare(
            `UPDATE boss_agent_owner_connections
             SET type=?, config_json=?, updated_at=?
             WHERE tenant_id=? AND connection_id=? AND status='draft'`,
          ).run(input.type, JSON.stringify(config), timestamp, principal.tenantId, connectionId)
          // 草案配置被覆盖后，旧结构的 AI 说明立即失效；重新打开卡片时再生成。
          tx.prepare(
            'DELETE FROM boss_agent_owner_connection_summaries WHERE tenant_id=? AND connection_id=?',
          ).run(principal.tenantId, connectionId)
          return this.requireConnection(tx, principal.tenantId, connectionId)
        }
        tx.prepare(
          `INSERT INTO boss_agent_owner_connections
            (tenant_id,connection_id,type,config_json,credential_ref,status,version,created_at,updated_at)
           VALUES (?,?,?,?,?,'draft',1,?,?)`,
        ).run(
          principal.tenantId,
          connectionId,
          input.type,
          JSON.stringify(config),
          credentialRef,
          timestamp,
          timestamp,
        )
        return this.requireConnection(tx, principal.tenantId, connectionId)
      })
    })
  }

  enableConnection(principal: OwnerPrincipal, input: EnableConnectionInput): OwnerConnection {
    return this.guarded(principal, 'connection.enable', () => {
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      const resourceVersion = requiredVersion(input.resourceVersion)
      const params = { connectionId, version: resourceVersion, enabled: true }
      return this.runIdempotent(principal, 'connection.enable', input.idempotencyKey, input, (tx) => {
        const connection = this.requireConnection(tx, principal.tenantId, connectionId)
        if (connection.version !== resourceVersion) throw new Error('connection-version-conflict')
        this.consumeConfirmation(tx, principal, input, {
          action: OWNER_CONFIRMATION_ACTION.enableConnection,
          resourceId: connectionId,
          resourceVersion,
          params,
        })
        if (connection.status === 'enabled') throw new Error('connection-already-enabled')
        tx.prepare(
          `UPDATE boss_agent_owner_connections SET status='enabled', updated_at=?
           WHERE tenant_id=? AND connection_id=? AND version=?`,
        ).run(this.now().toISOString(), principal.tenantId, connectionId, resourceVersion)
        return this.requireConnection(tx, principal.tenantId, connectionId)
      })
    })
  }

  /**
   * 连接级本体判定门槛（目前只有 minSampleRows）：样本量太小的小库/演示库
   * 否则永远停在「样本不足，需人工确认」。匹配率/唯一性/空值率不可调。
   *
   * 走确认卡（connection.rate-thresholds）：调低门槛会让关系更容易自动发布，
   * 这是治理推进，必须 Owner 明确批准。**不 bump connection.version**——版本
   * 被专家绑定与确认卡快照引用，改它会让既有绑定失效；配置变更单独审计。
   */
  setConnectionRateThresholds(principal: OwnerPrincipal, input: {
    connectionId: string
    minSampleRows: number
    confirmationId: string
    nonce: string
    actor: HumanOwnerActor
    idempotencyKey: string
  }): OwnerConnection {
    return this.guarded(principal, 'connection.rate-thresholds', () => {
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      const minSampleRows = input.minSampleRows
      if (!Number.isInteger(minSampleRows) || minSampleRows < 1 || minSampleRows > 20) {
        throw new Error('rate-threshold-invalid')
      }
      return this.runIdempotent(principal, 'connection.rate-thresholds', input.idempotencyKey, input, (tx) => {
        const connection = this.requireConnection(tx, principal.tenantId, connectionId)
        // 只有结构发现型连接（mysql/postgres）的草案会做关系判定；其它类型没有
        // 可调的东西，静默接受只会让人以为改了却没生效。
        if (connection.type !== 'mysql' && connection.type !== 'postgres') throw new Error('rate-threshold-sql-only')
        this.consumeConfirmation(tx, principal, input, {
          action: OWNER_CONFIRMATION_ACTION.rateThresholds,
          resourceId: connectionId,
          resourceVersion: connection.version,
          params: { connectionId, version: connection.version, minSampleRows },
        })
        const config = {
          ...connection.config,
          ontologyRateThresholds: {
            ...(typeof connection.config['ontologyRateThresholds'] === 'object' && connection.config['ontologyRateThresholds'] !== null
              ? connection.config['ontologyRateThresholds'] as Record<string, unknown>
              : {}),
            minSampleRows,
          },
        }
        tx.prepare(
          `UPDATE boss_agent_owner_connections SET config_json=?, updated_at=?
           WHERE tenant_id=? AND connection_id=? AND version=?`,
        ).run(JSON.stringify(config), this.now().toISOString(), principal.tenantId, connectionId, connection.version)
        this.appendAudit(tx, principal, 'connection.rate-thresholds', true, null, `minSampleRows:${minSampleRows}`)
        return this.requireConnection(tx, principal.tenantId, connectionId)
      })
    })
  }

  disableConnection(principal: OwnerPrincipal, connectionIdInput: string): OwnerConnection {
    return this.guarded(principal, 'connection.disable', () => {
      const connectionId = requiredIdentifier(connectionIdInput, 'connection-id-invalid')
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        this.requireConnection(tx, principal.tenantId, connectionId)
        tx.prepare(
          `UPDATE boss_agent_owner_connections SET status='disabled', updated_at=?
           WHERE tenant_id=? AND connection_id=?`,
        ).run(this.now().toISOString(), principal.tenantId, connectionId)
        const connection = this.requireConnection(tx, principal.tenantId, connectionId)
        this.appendAudit(tx, principal, 'connection.disable', true, null, 'connection-disabled')
        return connection
      })
    })
  }

  /**
   * 删除连接（主用户重置测试现场用）：从卡片到它名下的一切过程材料在单事务内
   * 清掉——接入流程、schema 快照、AI 草案、候选本体映射、连接维度的授权策略、
   * 待批确认卡与连接行本身。重新接入不会残留旧草案。
   *
   * 两条拒绝线（删除不可逆，宁可让主用户先处理）：
   * - 该连接的版本仍被已发布专家/能力查询引用：先解绑再删除；
   * - 连接仍绑定在已发布专家上：先生成新版本解绑，否则专家会指向不存在的连接。
   *
   * `cascade: true` 时第二条线改为自动解绑：连接 ID 从所有员工定义（全部历史
   * 版本，避免旧版本重启恢复后复活绑定）与运行时投影快照中剥离，连接维度的
   * capability/approval 授权一并清除（policies 计数已含）。前端在确认弹窗里
   * 先展示受影响专家并取得确认后才传该标志。第一条线（本体版本被其它连接
   * 引用）不受 cascade 影响——那会打断别的连接的查询，必须人工处理。
   *
   * 连接发出的本体版本按 source_connection_id 找到，随删除一起废止（审计留痕，
   * 版本号继续占用）。只清理没有其它连接/未废止版本引用的实体类型、属性、
   * 关系类型与指标，释放同名；共享定义保留。
   */
  deleteConnection(
    principal: OwnerPrincipal,
    connectionIdInput: string,
    options: { cascade?: boolean } = {},
  ): {
    connectionId: string
    deleted: true
    removed: {
      flows: number
      snapshots: number
      mappings: number
      drafts: number
      confirmations: number
      policies: number
      revokedVersions: number
      entityTypes: number
      relationshipTypes: number
      metrics: number
      unboundEmployees: number
    }
  } {
    return this.guarded(principal, 'connection.delete', () => {
      const connectionId = requiredIdentifier(connectionIdInput, 'connection-id-invalid')
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        this.requireConnection(tx, principal.tenantId, connectionId)
        const versionRows = tx.prepare<{ version: number; entity_type_ids: string; relationship_type_ids: string; metric_ids: string }>(
          `SELECT version, entity_type_ids, relationship_type_ids, metric_ids
             FROM boss_agent_ontology_versions
            WHERE tenant=? AND source_connection_id=? AND revoked_at IS NULL
            ORDER BY version`,
        ).all(principal.tenantId, connectionId)
        const ownEntityTypes = new Set<string>()
        const ownRelationshipTypes = new Set<string>()
        const ownMetrics = new Set<string>()
        const referrers: string[] = []
        for (const version of versionRows) {
          for (const id of parseJson<readonly string[]>(version.entity_type_ids)) ownEntityTypes.add(id)
          for (const id of parseJson<readonly string[]>(version.relationship_type_ids)) ownRelationshipTypes.add(id)
          for (const id of parseJson<readonly string[]>(version.metric_ids)) ownMetrics.add(id)
        }
        // 历史版本（0047 之前发布、连接归属无法反查）按旧口径拦住：已发布的
        // 语义层可能被查询引用，删除会留下悬空版本。
        const legacyPublished = tx.prepare<{ count: number }>(
          `SELECT COUNT(*) AS count FROM boss_agent_ontology_entity_mappings
            WHERE tenant=? AND connection_id=? AND review_status='published'`,
        ).get(principal.tenantId, connectionId)
        if ((legacyPublished?.count ?? 0) > 0 && versionRows.length === 0) {
          const legacyVersions = tx.prepare<{ count: number }>(
            `SELECT COUNT(*) AS count FROM boss_agent_ontology_versions
              WHERE tenant=? AND source_connection_id IS NULL AND revoked_at IS NULL`,
          ).get(principal.tenantId)
          if ((legacyVersions?.count ?? 0) > 0) throw new Error('connection-ontology-published')
        }
        // 共享实体被其它连接的未废止版本引用时，废止会打断对方查询。
        // 版本引用沿版本清单反查（本体版本没有独立的 capability 绑定表，
        // 查询绑定 ontologyVersion 的用户由已发布版本自身代表）。
        if (ownEntityTypes.size > 0 || ownRelationshipTypes.size > 0) {
          const otherVersions = tx.prepare<{ version: number; entity_type_ids: string; relationship_type_ids: string; source_connection_id: string | null }>(
            `SELECT version, entity_type_ids, relationship_type_ids, source_connection_id
               FROM boss_agent_ontology_versions
              WHERE tenant=? AND revoked_at IS NULL
                AND (source_connection_id IS NULL OR source_connection_id<>?)`,
          ).all(principal.tenantId, connectionId)
          for (const row of otherVersions) {
            const entities = parseJson<readonly string[]>(row.entity_type_ids)
            const relations = parseJson<readonly string[]>(row.relationship_type_ids)
            const shared = [...ownEntityTypes].some(id => entities.includes(id))
              || [...ownRelationshipTypes].some(id => relations.includes(id))
            if (shared) referrers.push(`ontology-version:${row.source_connection_id ?? 'unknown'}#${row.version}`)
          }
        }
        const definitions = tx.prepare<Pick<EmployeeRow, 'employee_id' | 'version' | 'connection_ids_json'>>(
          `SELECT employee_id, version, connection_ids_json FROM boss_agent_owner_employee_definitions
            WHERE tenant_id=? AND status='published' ORDER BY employee_id, version DESC`,
        ).all(principal.tenantId)
        const seen = new Set<string>()
        const boundEmployees: string[] = []
        for (const row of definitions) {
          if (seen.has(row.employee_id)) continue
          seen.add(row.employee_id)
          if (parseJson<readonly string[]>(row.connection_ids_json).includes(connectionId)) {
            boundEmployees.push(row.employee_id)
          }
        }
        if (boundEmployees.length > 0 && options.cascade !== true) {
          throw new Error(`connection-bound-to-employee:${boundEmployees.join(',')}`)
        }
        // 级联解绑：连接 ID 从所有员工定义与运行时投影快照中剥离。改历史版本
        // 而不是追加新版本——删除连接本身不需要发布流程，且旧版本留在库里
        // 会在会话恢复/版本回看时把已删除的连接重新带回专家的绑定清单。
        let unboundEmployees = 0
        if (boundEmployees.length > 0) {
          const definitions = tx.prepare<{ employee_id: string; version: number; connection_ids_json: string; scopes_json: string }>(
            `SELECT employee_id, version, connection_ids_json, scopes_json FROM boss_agent_owner_employee_definitions
              WHERE tenant_id=? AND (connection_ids_json LIKE ? OR scopes_json LIKE ?)`,
          ).all(principal.tenantId, `%${connectionId}%`, `%${connectionId}%`)
          for (const row of definitions) {
            const ids = parseJson<readonly string[]>(row.connection_ids_json)
            const scopes = parseJson<readonly string[]>(row.scopes_json).filter(
              scope => !scope.startsWith(`${connectionId}:`),
            )
            if (!ids.includes(connectionId)
              && scopes.length === parseJson<readonly string[]>(row.scopes_json).length) continue
            tx.prepare(
              'UPDATE boss_agent_owner_employee_definitions SET connection_ids_json=?, scopes_json=? WHERE tenant_id=? AND employee_id=? AND version=?',
            ).run(
              JSON.stringify(ids.filter(id => id !== connectionId)), JSON.stringify(scopes),
              principal.tenantId, row.employee_id, row.version,
            )
            unboundEmployees += 1
          }
          const projections = tx.prepare<{ employee_definition_id: string; employee_definition_version: number; snapshot_json: string }>(
            `SELECT employee_definition_id, employee_definition_version, snapshot_json
               FROM boss_agent_owner_employee_projections WHERE tenant_id=? AND snapshot_json LIKE ?`,
          ).all(principal.tenantId, `%${connectionId}%`)
          for (const projection of projections) {
            let parsed: unknown
            try {
              parsed = JSON.parse(projection.snapshot_json)
            } catch {
              continue
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
            const snapshot = parsed as Record<string, unknown>
            const ids = readStringArray(snapshot['connectionIds'])
            // scope 形如 `<connectionId>:read`：连接删除后成为死引用，一并剥离。
            const scopes = readStringArray(snapshot['scopes'])
              .filter(scope => scope !== `${connectionId}:read` && !scope.startsWith(`${connectionId}:`))
            if (!ids.includes(connectionId) && scopes.length === readStringArray(snapshot['scopes']).length) continue
            snapshot['connectionIds'] = ids.filter(id => id !== connectionId)
            snapshot['scopes'] = scopes
            tx.prepare(
              `UPDATE boss_agent_owner_employee_projections SET snapshot_json=?
               WHERE tenant_id=? AND employee_definition_id=? AND employee_definition_version=?`,
            ).run(
              JSON.stringify(snapshot), principal.tenantId,
              projection.employee_definition_id, projection.employee_definition_version,
            )
          }
          this.appendAudit(tx, principal, 'connection.delete.cascade-unbind', true, null,
            `${connectionId}:${boundEmployees.join(',')}`)
        }
        if (referrers.length > 0) {
          throw new Error(`connection-ontology-version-referenced:${referrers.join(',')}`)
        }
        // 删除顺序按外键：草案确认 → 草案 → 确认卡；其余表无外键约束。
        const draftIds = tx.prepare<{ draft_id: string }>(
          `SELECT draft_id FROM boss_agent_owner_butler_drafts
            WHERE tenant_id=? AND resource_id=? AND kind IN ('connection.enable','employee.connection.bind')`,
        ).all(principal.tenantId, connectionId)
        let drafts = 0
        for (const row of draftIds) {
          tx.prepare('DELETE FROM boss_agent_owner_butler_draft_confirmations WHERE draft_id=?').run(row.draft_id)
          drafts += tx.prepare('DELETE FROM boss_agent_owner_butler_drafts WHERE draft_id=?').run(row.draft_id).changes
        }
        const confirmationIds = tx.prepare<{ confirmation_id: string }>(
          `SELECT confirmation_id FROM boss_agent_owner_confirmations
            WHERE tenant_id=? AND resource_id=? AND action IN ('connection.enable','ontology.publish')`,
        ).all(principal.tenantId, connectionId)
        for (const row of confirmationIds) {
          tx.prepare('DELETE FROM boss_agent_owner_butler_draft_confirmations WHERE confirmation_id=?').run(row.confirmation_id)
        }
        const confirmations = tx.prepare(
          `DELETE FROM boss_agent_owner_confirmations
            WHERE tenant_id=? AND resource_id=? AND action IN ('connection.enable','ontology.publish')`,
        ).run(principal.tenantId, connectionId).changes
        const policies = tx.prepare(
          'DELETE FROM boss_agent_owner_capability_current_policy WHERE tenant_id=? AND connection_id=?',
        ).run(principal.tenantId, connectionId).changes
          + tx.prepare(
            'DELETE FROM boss_agent_owner_query_approvals WHERE tenant_id=? AND connection_id=?',
          ).run(principal.tenantId, connectionId).changes
        // 关系映射通过 source/target_entity_mapping_id 外键引用实体映射；先按
        // 连接维度删掉引用本连接映射的关系映射，再删实体映射（属性映射随
        // 实体映射 ON DELETE CASCADE 带走）。缺这步会让删除撞 FOREIGN KEY
        // constraint failed（retail-mysql 实测）。
        tx.prepare(
          `DELETE FROM boss_agent_ontology_relationship_mappings
            WHERE tenant=?
              AND (source_entity_mapping_id IN (SELECT mapping_id FROM boss_agent_ontology_entity_mappings WHERE tenant=? AND connection_id=?)
                OR target_entity_mapping_id IN (SELECT mapping_id FROM boss_agent_ontology_entity_mappings WHERE tenant=? AND connection_id=?))`,
        ).run(principal.tenantId, principal.tenantId, connectionId, principal.tenantId, connectionId)
        // 实体映射 → 属性映射由 ON DELETE CASCADE 带走。
        const mappings = tx.prepare(
          'DELETE FROM boss_agent_ontology_entity_mappings WHERE tenant=? AND connection_id=?',
        ).run(principal.tenantId, connectionId).changes
        const snapshots = tx.prepare(
          'DELETE FROM boss_agent_ontology_schema_snapshots WHERE tenant=? AND connection_id=?',
        ).run(principal.tenantId, connectionId).changes
        const revokedVersions = tx.prepare(
          `UPDATE boss_agent_ontology_versions SET revoked_at=?
            WHERE tenant=? AND source_connection_id=? AND revoked_at IS NULL`,
        ).run(this.now().toISOString(), principal.tenantId, connectionId).changes
        // 只删连接独占的定义：其它连接仍在映射的实体保留，避免误伤共享语义。
        const sharedTypes = new Set<string>(
          tx.prepare<{ entity_type_id: string }>(
            'SELECT DISTINCT entity_type_id FROM boss_agent_ontology_entity_mappings WHERE tenant=?',
          ).all(principal.tenantId).map((row) => row.entity_type_id),
        )
        const removableTypes = [...ownEntityTypes].filter((id) => !sharedTypes.has(id))
        const removableRelations = [...ownRelationshipTypes].filter((id) => {
          const row = tx.prepare<{ source: string; target: string }>(
            `SELECT source_entity_type_id AS source, target_entity_type_id AS target
               FROM boss_agent_ontology_relationship_types WHERE tenant=? AND relationship_type_id=?`,
          ).get(principal.tenantId, id)
          return !!row && !sharedTypes.has(row.source) && !sharedTypes.has(row.target)
        })
        const removableMetrics = [...ownMetrics].filter((id) => {
          const row = tx.prepare<{ entity: string }>(
            `SELECT base_entity_type_id AS entity FROM boss_agent_ontology_metrics WHERE tenant=? AND metric_id=?`,
          ).get(principal.tenantId, id)
          return !!row && !sharedTypes.has(row.entity)
        })
        let deletedRelationships = 0
        let deletedMetrics = 0
        let deletedEntityTypes = 0
        for (const id of removableMetrics) {
          deletedMetrics += tx.prepare(
            'DELETE FROM boss_agent_ontology_metrics WHERE tenant=? AND metric_id=?',
          ).run(principal.tenantId, id).changes
        }
        for (const id of removableRelations) {
          tx.prepare(
            'DELETE FROM boss_agent_ontology_relationship_mappings WHERE tenant=? AND relationship_type_id=?',
          ).run(principal.tenantId, id)
          deletedRelationships += tx.prepare(
            'DELETE FROM boss_agent_ontology_relationship_types WHERE tenant=? AND relationship_type_id=?',
          ).run(principal.tenantId, id).changes
        }
        for (const id of removableTypes) {
          // 属性与属性映射随实体类型 ON DELETE CASCADE 清理。
          deletedEntityTypes += tx.prepare(
            'DELETE FROM boss_agent_ontology_entity_types WHERE tenant=? AND entity_type_id=?',
          ).run(principal.tenantId, id).changes
        }
        const flows = tx.prepare(
          'DELETE FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?',
        ).run(principal.tenantId, connectionId).changes
        tx.prepare(
          'DELETE FROM boss_agent_owner_connection_summaries WHERE tenant_id=? AND connection_id=?',
        ).run(principal.tenantId, connectionId)
        const deleted = tx.prepare(
          'DELETE FROM boss_agent_owner_connections WHERE tenant_id=? AND connection_id=?',
        ).run(principal.tenantId, connectionId).changes
        if (deleted !== 1) throw new Error('connection-delete-conflict')
        this.appendAudit(tx, principal, 'connection.delete', true, null, connectionId)
        return {
          connectionId,
          deleted: true as const,
          removed: {
            flows, snapshots, mappings, drafts, confirmations, policies, revokedVersions,
            entityTypes: deletedEntityTypes, relationshipTypes: deletedRelationships, metrics: deletedMetrics,
            unboundEmployees,
          },
        }
      })
    })
  }

  /**
   * EIP P5：消费一张已批准的 ontology.publish 确认卡（integration-flow-service
   * 的发布链在落库前调用）。返回卡的 parameterHash 作为发布回执的
   * confirmationHash（publishVersion 冻结进版本快照），并原子置 used——复放拒绝。
   * 只接受 ontology.publish 动作；参数锚点必须与出卡时一致（parameterHash 复核）。
   */
  consumeOntologyPublishConfirmation(principal: OwnerPrincipal, input: {
    actor: HumanOwnerActor
    confirmationId: string
    nonce: string
    connectionId: string
  }): { parameterHash: string } {
    return this.guarded(principal, 'confirmation.consume', () => {
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const row = this.requireConfirmationRow(tx, principal, input.confirmationId)
        if (row.action !== OWNER_CONFIRMATION_ACTION.publishOntology) {
          throw new Error('confirmation-action-mismatch')
        }
        const params = { connectionId }
        this.consumeConfirmation(tx, principal, {
          actor: input.actor,
          confirmationId: input.confirmationId,
          nonce: input.nonce,
          idempotencyKey: `ontology-publish:${input.confirmationId}`,
        }, {
          action: OWNER_CONFIRMATION_ACTION.publishOntology,
          resourceId: connectionId,
          resourceVersion: row.resource_version,
          params,
        })
        this.appendAudit(tx, principal, 'confirmation.consume.ontology.publish', true, null, connectionId)
        return { parameterHash: row.parameter_hash }
      })
    })
  }

  private confirmationDisplay(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    action: OwnerConfirmationAction,
    params: unknown,
  ): ConfirmationDisplay | null {
    if (action === OWNER_CONFIRMATION_ACTION.pluginInstall
      || action === OWNER_CONFIRMATION_ACTION.pluginEnable
      || action === OWNER_CONFIRMATION_ACTION.pluginDisable
      || action === OWNER_CONFIRMATION_ACTION.pluginRemove) {
      const input = params as Record<string, unknown> | null
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('confirmation-display-invalid')
      const labels: Partial<Record<OwnerConfirmationAction, string>> = {
        [OWNER_CONFIRMATION_ACTION.pluginInstall]: '确认安装插件',
        [OWNER_CONFIRMATION_ACTION.pluginEnable]: '确认启用插件',
        [OWNER_CONFIRMATION_ACTION.pluginDisable]: '确认停用插件',
        [OWNER_CONFIRMATION_ACTION.pluginRemove]: '确认卸载插件',
      }
      const target = typeof input.target === 'string' ? input.target.slice(0, 128) : ''
      const profileId = typeof input.profileId === 'string' ? input.profileId.slice(0, 128) : ''
      return {
        title: labels[action] ?? '确认插件操作',
        target,
        profileId,
        reason: '仅对当前登录用户的插件实例生效；操作会写入审计记录。',
      }
    }
    if (action !== OWNER_CONFIRMATION_ACTION.dataScopePublish
      && action !== OWNER_CONFIRMATION_ACTION.dataScopeRevoke) return null
    if (inputParamsHaveScopeOnly(params)) return null
    const input = params as Record<string, unknown> | null
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('confirmation-display-invalid')
    const employeeId = requiredText(input.employeeId, 'employee-id-invalid', 128)
    const connectionId = requiredText(input.connectionId, 'connection-id-invalid', 128)
    const entityName = requiredText(input.entityName, 'entity-name-invalid', 128)
    const employee = this.requireEmployee(tx, principal.tenantId, employeeId)
    const connection = this.requireConnection(tx, principal.tenantId, connectionId)
    const scope = this.requireDataScope(tx, principal, {
      employeeId,
      connectionId,
      capabilityScope: requiredText(input.capabilityScope, 'capability-scope-invalid'),
      entityName,
    })
    return {
      employeeName: employee.name,
      connectionName: connection.connectionId,
      entityName: String(scope.entity_name),
      scopeProperty: String(scope.scope_property),
      allowedValues: this.mapDataScope(scope).allowedValues,
      ontologyVersion: Number(scope.source_ontology_version),
    }
  }

  private readConfirmationDisplay(json: string | null): Readonly<Record<string, string | number | readonly string[]>> {
    if (!json) return {}
    try {
      const parsed = JSON.parse(json)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const result: Record<string, string | number | readonly string[]> = {}
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') result[key] = value.slice(0, 128)
        else if (typeof value === 'number' && Number.isFinite(value)) result[key] = value
        else if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
          result[key] = Object.freeze(value.slice(0, 64).map(item => item.slice(0, 64)))
        }
      }
      return Object.freeze(result)
    } catch {
      return {}
    }
  }

  /**
   * 只读预检：ontology.publish 确认卡此刻是否可用（已批准、未过期、动作/锚点/
   * nonce 全匹配）——**不消费**。发布链在真实数据面探针之前调用：卡不可用时
   * 直接拒绝，不为一次注定失败的发布打满探针；真正的消费仍在发布事务内
   * （失败整体回滚 → 卡保持 approved，可修正原因后重试）。
   */
  assertOntologyPublishConfirmationUsable(principal: OwnerPrincipal, input: {
    actor: HumanOwnerActor
    confirmationId: string
    nonce: string
    connectionId: string
  }): { parameterHash: string } {
    return this.guarded(principal, 'confirmation.preview', () => {
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const row = this.requireConfirmationRow(tx, principal, input.confirmationId)
        if (row.action !== OWNER_CONFIRMATION_ACTION.publishOntology) {
          throw new Error('confirmation-action-mismatch')
        }
        this.assertConsumableConfirmation(tx, principal, {
          actor: input.actor,
          confirmationId: input.confirmationId,
          nonce: input.nonce,
          idempotencyKey: `ontology-publish:${input.confirmationId}`,
        }, {
          action: OWNER_CONFIRMATION_ACTION.publishOntology,
          resourceId: connectionId,
          resourceVersion: row.resource_version,
          params: { connectionId },
        })
        return { parameterHash: row.parameter_hash }
      })
    })
  }

  getConnection(principal: OwnerPrincipal, connectionId: string): OwnerConnection | null {
    // 矩阵 §4：连接管理 RPC（connection/*）仍在网关层 admin-only；本访问器同时是
    // member 可达的原生只读工具/插件数据网关内部依赖，调用方按员工绑定 connectionIds
    // 与 grants 自行收敛范围，故服务层断言降为 assertActive（实时读库，禁用/挂起即拒）。
    this.assertActive(principal)
    const row = this.connectionRow(this.storage, principal.tenantId, connectionId)
    return row ? mapConnection(row) : null
  }

  listConnections(principal: OwnerPrincipal): readonly OwnerConnection[] {
    this.assertAdmin(principal)
    return this.storage.prepare<ConnectionRow>(
      'SELECT * FROM boss_agent_owner_connections WHERE tenant_id=? ORDER BY connection_id',
    ).all(principal.tenantId).map(row => this.withAiSummary(mapConnection(row)))
  }

  /** 生成结束后返回完整管理视图；内部连接执行路径仍使用不带说明的 getConnection。 */
  getConnectionWithAiSummary(principal: OwnerPrincipal, connectionId: string): OwnerConnection {
    this.assertAdmin(principal)
    const row = this.connectionRow(this.storage, principal.tenantId, connectionId)
    if (!row) throw new Error('connection-not-found')
    return this.withAiSummary(mapConnection(row))
  }

  beginConnectionSummary(principal: OwnerPrincipal, connectionId: string): void {
    this.assertAdmin(principal)
    const timestamp = this.now().toISOString()
    this.storage.prepare(
      `INSERT INTO boss_agent_owner_connection_summaries
        (tenant_id,connection_id,status,summary_text,model,table_count,error_code,
         generated_at,created_at,updated_at)
       VALUES (?,?,'pending',NULL,NULL,NULL,NULL,NULL,?,?)
       ON CONFLICT(tenant_id,connection_id) DO UPDATE SET
         status='pending', error_code=NULL, updated_at=excluded.updated_at`,
    ).run(principal.tenantId, connectionId, timestamp, timestamp)
  }

  completeConnectionSummary(principal: OwnerPrincipal, connectionId: string, input: {
    text: string
    model: string
    tableCount: number | null
  }): void {
    this.assertAdmin(principal)
    const timestamp = this.now().toISOString()
    const changed = this.storage.prepare(
      `UPDATE boss_agent_owner_connection_summaries
       SET status='ready', summary_text=?, model=?, table_count=?, error_code=NULL,
           generated_at=?, updated_at=?
       WHERE tenant_id=? AND connection_id=?`,
    ).run(input.text, input.model, input.tableCount, timestamp, timestamp, principal.tenantId, connectionId).changes
    if (changed !== 1) throw new Error('connection-summary-not-found')
  }

  failConnectionSummary(principal: OwnerPrincipal, connectionId: string, errorCode: string): void {
    this.assertAdmin(principal)
    const timestamp = this.now().toISOString()
    this.storage.prepare(
      `UPDATE boss_agent_owner_connection_summaries
       SET status='failed', error_code=?, updated_at=?
       WHERE tenant_id=? AND connection_id=?`,
    ).run(errorCode.slice(0, 80), timestamp, principal.tenantId, connectionId)
  }

  private withAiSummary(connection: OwnerConnection): OwnerConnection {
    const row = this.storage.prepare<ConnectionSummaryRow>(
      'SELECT * FROM boss_agent_owner_connection_summaries WHERE tenant_id=? AND connection_id=?',
    ).get(connection.tenantId, connection.connectionId)
    return { ...connection, aiSummary: mapConnectionSummary(row) }
  }

  createEmployee(principal: OwnerPrincipal, input: CreateEmployeeInput): EmployeeDefinition {
    return this.guarded(principal, 'employee.create', () => {
      const employeeId = requiredIdentifier(input.employeeId, 'employee-id-invalid')
      const name = requiredText(input.name, 'employee-name-invalid', 200)
      const description = input.description ?? ''
      if (description.length > 500) throw new Error('employee-description-invalid')
      const persona = input.persona ?? ''
      if (persona.length > 8000) throw new Error('employee-persona-invalid')
      // 头像只是主用户端展示标识（mockup role-modal）：一个汉字、字母或图标。
      const avatar = requiredAvatar(input.avatar)
      const tools = readOnlyTools(input.tools ?? DEFAULT_TOOLS)
      const declaredSkills = stringList(input.skills ?? [], 'employee-skills-invalid')
      const skills = tools.includes('data.analyze') && !declaredSkills.includes(REQUIRED_ANALYSIS_SKILL)
        ? [...declaredSkills, REQUIRED_ANALYSIS_SKILL] : declaredSkills
      const scopes = stringList(input.scopes ?? [], 'employee-scopes-invalid')
      return this.runIdempotent(principal, 'employee.create', input.idempotencyKey, input, (tx) => {
        tx.prepare(
          `INSERT INTO boss_agent_owner_employee_definitions
            (tenant_id,employee_id,version,name,description,persona,avatar,skills_json,connection_ids_json,
             tools_json,scopes_json,status,created_at)
           VALUES (?,?,1,?,?,?,?,?,'[]',?,?,'draft',?)`,
        ).run(
          principal.tenantId,
          employeeId,
          name,
          description,
          persona,
          avatar,
          JSON.stringify(skills),
          JSON.stringify(tools),
          JSON.stringify(scopes),
          this.now().toISOString(),
        )
        return this.requireEmployee(tx, principal.tenantId, employeeId, 1)
      })
    })
  }

  updateEmployee(principal: OwnerPrincipal, input: UpdateEmployeeInput): EmployeeDefinition {
    return this.guarded(principal, 'employee.update', () => {
      const employeeId = requiredIdentifier(input.employeeId, 'employee-id-invalid')
      const resourceVersion = requiredVersion(input.resourceVersion)
      const name = requiredText(input.name, 'employee-name-invalid', 200)
      const employeeForDefaults = this.requireEmployee(this.storage, principal.tenantId, employeeId)
      // 描述缺省 = 保留现有值（老调用不传不清空）；显式传 '' 才清空。
      const description = input.description ?? employeeForDefaults.description
      if (description.length > 500) throw new Error('employee-description-invalid')
      const persona = input.persona ?? ''
      if (persona.length > 8000) throw new Error('employee-persona-invalid')
      const avatar = requiredAvatar(input.avatar)
      const tools = readOnlyTools(input.tools ?? DEFAULT_TOOLS)
      const declaredSkills = stringList(input.skills ?? [], 'employee-skills-invalid')
      const skills = tools.includes('data.analyze') && !declaredSkills.includes(REQUIRED_ANALYSIS_SKILL)
        ? [...declaredSkills, REQUIRED_ANALYSIS_SKILL] : declaredSkills
      const scopes = stringList(input.scopes ?? [], 'employee-scopes-invalid')
      return this.runIdempotent(principal, 'employee.update', input.idempotencyKey, input, (tx) => {
        const employee = this.requireEmployee(tx, principal.tenantId, employeeId, resourceVersion)
        if (employee.status !== 'published') throw new Error('employee-published-version-required')
        const latest = this.requireEmployee(tx, principal.tenantId, employeeId)
        if (latest.version !== resourceVersion) throw new Error('employee-version-conflict')
        // 关联系统：本租户必须真有这些连接（id 与清单都校验）；缺省保留原绑定。
        const connectionIds = input.connectionIds === undefined
          ? employee.connectionIds
          : stringList(input.connectionIds, 'employee-connection-ids-invalid').map(connectionId => {
            const connection = this.requireConnection(tx, principal.tenantId, connectionId)
            if (connection.status === 'draft') throw new Error('enabled-connection-required')
            return connectionId
          })
        const nextVersion = resourceVersion + 1
        tx.prepare(
          `INSERT INTO boss_agent_owner_employee_definitions
            (tenant_id,employee_id,version,name,description,persona,avatar,skills_json,connection_ids_json,
             tools_json,scopes_json,status,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,'draft',?)`,
        ).run(
          principal.tenantId,
          employeeId,
          nextVersion,
          name,
          description,
          persona,
          avatar,
          JSON.stringify(skills),
          JSON.stringify(connectionIds),
          JSON.stringify(tools),
          JSON.stringify(scopes),
          this.now().toISOString(),
        )
        return this.requireEmployee(tx, principal.tenantId, employeeId, nextVersion)
      })
    })
  }

  publishEmployee(principal: OwnerPrincipal, input: PublishEmployeeInput): EmployeeDefinition {
    return this.guarded(principal, 'employee.publish', () => {
      const employeeId = requiredIdentifier(input.employeeId, 'employee-id-invalid')
      const resourceVersion = requiredVersion(input.resourceVersion)
      const params = { employeeId, version: resourceVersion, publish: true }
      return this.runIdempotent(principal, 'employee.publish', input.idempotencyKey, input, (tx) => {
        const employee = this.requireEmployee(tx, principal.tenantId, employeeId, resourceVersion)
        if (employee.status !== 'draft') throw new Error('employee-draft-not-found')
        this.consumeConfirmation(tx, principal, input, {
          action: OWNER_CONFIRMATION_ACTION.publishEmployee,
          resourceId: employeeId,
          resourceVersion,
          params,
        })
        tx.prepare(
          `UPDATE boss_agent_owner_employee_definitions SET status='published'
           WHERE tenant_id=? AND employee_id=? AND version=? AND status='draft'`,
        ).run(principal.tenantId, employeeId, resourceVersion)
        return this.requireEmployee(tx, principal.tenantId, employeeId, resourceVersion)
      })
    })
  }

  bindEmployeeConnection(
    principal: OwnerPrincipal,
    input: BindEmployeeConnectionInput,
  ): EmployeeDefinition {
    return this.guarded(principal, 'employee.connection.bind', () => {
      const employeeId = requiredIdentifier(input.employeeId, 'employee-id-invalid')
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      const resourceVersion = requiredVersion(input.resourceVersion)
      const connectionVersion = requiredVersion(input.connectionVersion)
      const params = { employeeId, fromVersion: resourceVersion, connectionId, connectionVersion }
      return this.runIdempotent(principal, 'employee.connection.bind', input.idempotencyKey, input, (tx) => {
        const employee = this.requireEmployee(tx, principal.tenantId, employeeId, resourceVersion)
        if (employee.status !== 'published') throw new Error('employee-published-version-required')
        const latest = this.requireEmployee(tx, principal.tenantId, employeeId)
        if (latest.version !== resourceVersion) throw new Error('employee-version-conflict')
        const connection = this.requireConnection(tx, principal.tenantId, connectionId)
        if (connection.status !== 'enabled') throw new Error('enabled-connection-required')
        if (connection.version !== connectionVersion) throw new Error('connection-version-conflict')
        this.consumeConfirmation(tx, principal, input, {
          action: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
          resourceId: employeeId,
          resourceVersion,
          params,
        })
        const nextVersion = resourceVersion + 1
        const connectionIds = [...new Set([...employee.connectionIds, connectionId])]
        tx.prepare(
          `INSERT INTO boss_agent_owner_employee_definitions
            (tenant_id,employee_id,version,name,description,persona,skills_json,connection_ids_json,
             tools_json,scopes_json,status,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,'published',?)`,
        ).run(
          principal.tenantId,
          employeeId,
          nextVersion,
          employee.name,
          employee.description,
          employee.persona,
          JSON.stringify(employee.skills),
          JSON.stringify(connectionIds),
          JSON.stringify(employee.tools),
          JSON.stringify(employee.scopes),
          this.now().toISOString(),
        )
        return this.requireEmployee(tx, principal.tenantId, employeeId, nextVersion)
      })
    })
  }

  /**
   * 本体发布后的 Boss 默认只读开通。该方法只由服务端接入编排调用，不对应模型工具。
   *
   * 一次合并连接绑定、read scope、数据工具、analysis/本体技能、当前 Owner 的
   * capability/approval 与技能开关。定义和投影原地合并，避免已打开的 Boss 会话
   * 因版本漂移继续使用旧权限。若该用户已有任一授权记录（包括显式撤销/停用），
   * 整体保持不变，绝不在重复发布或重试时自动恢复旧决定。
   */
  provisionBossReadAccess(
    principal: OwnerPrincipal,
    connectionIdInput: string,
  ): {
    status: 'granted' | 'already-decided'
    employeeId: typeof DEFAULT_BUTLER_ID
    connectionId: string
    scope: string
    employeeVersion: number
  } {
    this.assertAdmin(principal)
    const connectionId = requiredIdentifier(connectionIdInput, 'connection-id-invalid')
    const scope = `${connectionId}:read`
    return this.storage.transaction((tx) => {
      const connection = this.requireConnection(tx, principal.tenantId, connectionId)
      if (!connection || connection.status !== 'enabled') throw new Error('enabled-connection-required')
      const ontology = tx.prepare(
        `SELECT 1 AS present FROM boss_agent_ontology_versions
         WHERE tenant=? AND source_connection_id=? AND revoked_at IS NULL LIMIT 1`,
      ).get(principal.tenantId, connectionId)
      if (!ontology) throw new Error('published-ontology-required')
      const existingPolicy = tx.prepare(
        `SELECT 1 AS present FROM boss_agent_owner_capability_current_policy
         WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
      ).get(principal.tenantId, principal.userId, DEFAULT_BUTLER_ID, connectionId, scope)
      const existingApproval = tx.prepare(
        `SELECT 1 AS present FROM boss_agent_owner_query_approvals
         WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?`,
      ).get(principal.tenantId, principal.userId, DEFAULT_BUTLER_ID, connectionId, scope)
      const published = tx.prepare<EmployeeRow>(
        `SELECT * FROM boss_agent_owner_employee_definitions
         WHERE tenant_id=? AND employee_id=? AND status='published'
         ORDER BY version DESC LIMIT 1`,
      ).get(principal.tenantId, DEFAULT_BUTLER_ID)
      if (!published) throw new Error('employee-published-version-required')
      const alreadyDecided = Boolean(existingPolicy || existingApproval)

      const timestamp = this.now().toISOString()
      const rows = tx.prepare<EmployeeRow>(
        `SELECT * FROM boss_agent_owner_employee_definitions
         WHERE tenant_id=? AND employee_id=? ORDER BY version`,
      ).all(principal.tenantId, DEFAULT_BUTLER_ID)
      const requiredSkills = [REQUIRED_ANALYSIS_SKILL, ONTOLOGY_GENERATION_SKILL]
      const requiredTools = ['connection.query', 'data.analyze']
      for (const row of rows) {
        const employee = mapEmployee(row)
        const skills = mergeUnique(employee.skills, requiredSkills)
        const connectionIds = mergeUnique(employee.connectionIds, [connectionId])
        const tools = mergeUnique(employee.tools, requiredTools)
        const scopes = mergeUnique(employee.scopes, [scope])
        tx.prepare(
          `UPDATE boss_agent_owner_employee_definitions
           SET skills_json=?,connection_ids_json=?,tools_json=?,scopes_json=?
           WHERE tenant_id=? AND employee_id=? AND version=?`,
        ).run(
          JSON.stringify(skills), JSON.stringify(connectionIds), JSON.stringify(tools),
          JSON.stringify(scopes), principal.tenantId, DEFAULT_BUTLER_ID, employee.version,
        )
      }

      const projections = tx.prepare<{
        employee_definition_version: number
        snapshot_json: string
      }>(
        `SELECT employee_definition_version,snapshot_json FROM boss_agent_owner_employee_projections
         WHERE tenant_id=? AND employee_definition_id=?`,
      ).all(principal.tenantId, DEFAULT_BUTLER_ID)
      for (const projection of projections) {
        let parsed: unknown
        try {
          parsed = JSON.parse(projection.snapshot_json)
        } catch {
          continue
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const snapshot = parsed as Record<string, unknown>
        snapshot['skills'] = mergeUnique(readStringArray(snapshot['skills']), requiredSkills)
        snapshot['connectionIds'] = mergeUnique(readStringArray(snapshot['connectionIds']), [connectionId])
        snapshot['tools'] = mergeUnique(readStringArray(snapshot['tools']), requiredTools)
        snapshot['scopes'] = mergeUnique(readStringArray(snapshot['scopes']), [scope])
        tx.prepare(
          `UPDATE boss_agent_owner_employee_projections SET snapshot_json=?
           WHERE tenant_id=? AND employee_definition_id=? AND employee_definition_version=?`,
        ).run(
          JSON.stringify(snapshot), principal.tenantId, DEFAULT_BUTLER_ID,
          projection.employee_definition_version,
        )
      }

      for (const skill of requiredSkills) {
        tx.prepare(
          `INSERT OR IGNORE INTO boss_agent_owner_skill_switches
            (tenant_id,employee_id,skill,active,updated_at)
           VALUES (?,?,?,1,?)`,
        ).run(principal.tenantId, DEFAULT_BUTLER_ID, skill, timestamp)
      }
      if (!alreadyDecided) {
        tx.prepare(
          `INSERT INTO boss_agent_owner_capability_current_policy
            (tenant_id,user_id,employee_id,connection_id,scope,active,updated_at)
           VALUES (?,?,?,?,?,1,?)`,
        ).run(principal.tenantId, principal.userId, DEFAULT_BUTLER_ID, connectionId, scope, timestamp)
        tx.prepare(
          `INSERT INTO boss_agent_owner_query_approvals
            (tenant_id,user_id,employee_id,connection_id,scope,status,updated_at)
           VALUES (?,?,?,?,?,'approved',?)`,
        ).run(principal.tenantId, principal.userId, DEFAULT_BUTLER_ID, connectionId, scope, timestamp)
        this.appendAudit(tx, principal, 'authorization.grant', true, null, `boss-auto-read:${connectionId}`)
      }
      return {
        status: alreadyDecided ? 'already-decided' as const : 'granted' as const,
        employeeId: DEFAULT_BUTLER_ID,
        connectionId,
        scope,
        employeeVersion: published.version,
      }
    })
  }

  getEmployee(
    principal: OwnerPrincipal,
    employeeId: string,
    version?: number,
  ): EmployeeDefinition | null {
    // 矩阵 §4：员工定义只读访问对活跃成员开放（与 listEmployees 同口径）；
    // 员工写操作（create/update/publish/bind/project）仍在网关矩阵层 admin-only。
    this.assertActive(principal)
    const row = this.employeeRow(this.storage, principal.tenantId, employeeId, version)
    return row ? mapEmployee(row) : null
  }

  /** 最新「已发布」版本：会话/运行时绑定用。智能助手或专家挂着未发布草案时，
   * 会话必须继续跑在最新 published 版本上（草案等 Owner 确认发布后才生效），
   * 否则 ensureButlerProjection 会拿 draft 版本建投影 → 会话打不开、
   * 输入框被禁用（Boss Agent 主界面 403 的根因）。 */
  /**
   * 已发布本体中可被数据工具查询的字段清单。返回所有已发布物理映射、实体在
   * 最新未废止版本快照内、且敏感度允许的属性；不返回 schema 全表和密级字段。
   * 操作能力以物理结构快照类型为准，本体属性类型写错时以物理快照为准。
   */
  listPublishedOntologyFields(
    principal: OwnerPrincipal,
    connectionId: string,
  ): readonly {
    entity: string
    field: string
    table: string
    column: string
    physicalType: string
    selectable: boolean
    filterable: boolean
    groupable: boolean
    aggregatable: boolean
    sortable: boolean
    detailVisible: boolean
    ontologyVersion: number
  }[] {
    // 矩阵 §4：已发布本体字段是 member 可用的原生只读工具的数据底座，降为 assertActive。
    this.assertActive(principal)
    const rows = this.storage.prepare<{
      entity_name: string
      field_name: string
      declared_type: string
      table_name: string
      column_name: string
      versions: string
    }>(
      `SELECT et.name AS entity_name, p.name AS field_name, p.property_type AS declared_type,
              em.table_name, pm.column_name,
              (SELECT json_group_array(v.version) FROM boss_agent_ontology_versions v
                WHERE v.tenant=et.tenant AND v.source_connection_id=em.connection_id
                  AND v.revoked_at IS NULL
                  AND EXISTS (SELECT 1 FROM json_each(v.entity_type_ids) e WHERE e.value=et.entity_type_id)) AS versions
        FROM boss_agent_ontology_entity_types et
        JOIN boss_agent_ontology_properties p
          ON p.entity_type_id=et.entity_type_id AND p.tenant=et.tenant
        JOIN boss_agent_ontology_entity_mappings em
          ON em.entity_type_id=et.entity_type_id AND em.tenant=et.tenant AND em.connection_id=?
        JOIN boss_agent_ontology_property_mappings pm
          ON pm.entity_mapping_id=em.mapping_id AND pm.tenant=et.tenant AND pm.property_id=p.property_id
        WHERE et.tenant=? AND p.review_status='published'
          AND p.sensitivity IN ('public','internal')
          AND et.review_status='published' AND em.review_status='published'
          AND pm.review_status='published'
        ORDER BY et.name, p.name`,
    ).all(connectionId, principal.tenantId)
    const physicalTypes = this.publishedPhysicalTypes(this.storage, principal.tenantId, connectionId)
    const out: {
      entity: string
      field: string
      table: string
      column: string
      physicalType: string
      selectable: boolean
      filterable: boolean
      groupable: boolean
      aggregatable: boolean
      sortable: boolean
      detailVisible: boolean
      ontologyVersion: number
    }[] = []
    for (const row of rows) {
      const declaredType = row.declared_type.toLowerCase()
      const physicalType = physicalTypes.get(`${row.table_name}.${row.column_name}`) ?? declaredType
      const aggregatable = isNumericPhysicalType(physicalType)
      const temporal = TEMPORAL_PHYSICAL_TYPE.test(physicalType)
      let versions: unknown
      try {
        versions = JSON.parse(row.versions || '[]') as unknown
      } catch {
        throw new Error('ontology-version-invalid')
      }
      const list = Array.isArray(versions)
        ? versions.filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        : []
      if (list.length === 0) continue
      out.push({
        entity: row.entity_name,
        field: row.field_name,
        table: row.table_name,
        column: row.column_name,
        physicalType,
        selectable: true,
        filterable: true,
        groupable: !aggregatable && !temporal,
        aggregatable,
        sortable: !temporal,
        detailVisible: true,
        ontologyVersion: Math.max(...list),
      })
    }
    return Object.freeze(out)
  }

  /**
   * 已发布本体业务概览：实体、说明、字段字典和实体关系。
   * 只返回最新未废止版本内、已发布且非敏感的对象，供专家理解连接覆盖的业务。
   */
  listPublishedOntologyOverview(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    connectionId: string,
  ): {
    ontologyVersion: number
    entities: readonly {
      entity: string
      displayName: string
      description: string | null
      table: string
      properties: readonly { field: string; description: string | null; numeric: boolean }[]
    }[]
    relationships: readonly { source: string; target: string; description: string | null }[]
  } | null {
    // 矩阵 §4：已发布本体概览随原生只读工具对 member 开放，降为 assertActive。
    this.assertActive(principal)
    const versionRow = storage.prepare<{ version: number }>(
      `SELECT MAX(v.version) AS version FROM boss_agent_ontology_versions v
       WHERE v.tenant=? AND v.source_connection_id=? AND v.revoked_at IS NULL`,
    ).get(principal.tenantId, connectionId)
    if (!versionRow || !Number.isSafeInteger(versionRow.version)) return null

    const propertyRows = storage.prepare<{
      entity_type_id: string
      entity_name: string
      display_name: string | null
      entity_description: string | null
      table_name: string
      field_name: string
      declared_type: string
      field_description: string | null
      sensitivity: string
      column_name: string
    }>(
      `SELECT et.entity_type_id, et.name AS entity_name, et.display_name,
              et.description AS entity_description, em.table_name,
              p.name AS field_name, p.property_type AS declared_type,
              p.description AS field_description, p.sensitivity, pm.column_name
        FROM boss_agent_ontology_entity_types et
        JOIN boss_agent_ontology_properties p
          ON p.entity_type_id=et.entity_type_id AND p.tenant=et.tenant
        JOIN boss_agent_ontology_entity_mappings em
          ON em.entity_type_id=et.entity_type_id AND em.tenant=et.tenant AND em.connection_id=?
        JOIN boss_agent_ontology_property_mappings pm
          ON pm.entity_mapping_id=em.mapping_id AND pm.tenant=et.tenant AND pm.property_id=p.property_id
        WHERE et.tenant=? AND et.review_status='published'
          AND em.review_status='published' AND p.review_status='published'
          AND pm.review_status='published'
          AND p.sensitivity IN ('public','internal')
          AND EXISTS (
            SELECT 1 FROM boss_agent_ontology_versions v
            WHERE v.tenant=et.tenant AND v.source_connection_id=em.connection_id
              AND v.revoked_at IS NULL AND v.version=?
              AND EXISTS (SELECT 1 FROM json_each(v.entity_type_ids) e WHERE e.value=et.entity_type_id)
          )
        ORDER BY et.name, p.name`,
    ).all(connectionId, principal.tenantId, versionRow.version)

    const physicalTypes = this.publishedPhysicalTypes(storage, principal.tenantId, connectionId)
    const byEntity = new Map<string, {
      entity: string
      displayName: string
      description: string | null
      table: string
      properties: { field: string; description: string | null; numeric: boolean }[]
    }>()
    for (const row of propertyRows) {
      let entity = byEntity.get(row.entity_type_id)
      if (!entity) {
        entity = {
          entity: row.entity_name,
          displayName: row.display_name ?? row.entity_name,
          description: row.entity_description,
          table: row.table_name,
          properties: [],
        }
        byEntity.set(row.entity_type_id, entity)
      }
      const physicalType = physicalTypes.get(`${row.table_name}.${row.column_name}`)
      entity.properties.push({
        field: row.field_name,
        description: row.field_description,
        numeric: isNumericPhysicalType(physicalType ?? row.declared_type),
      })
    }

    const relationshipRows = storage.prepare<{
      source_entity_type_id: string
      target_entity_type_id: string
      description: string | null
    }>(
      `SELECT rt.source_entity_type_id, rt.target_entity_type_id, rt.description
        FROM boss_agent_ontology_relationship_types rt
        JOIN boss_agent_ontology_relationship_mappings rm
          ON rm.relationship_type_id=rt.relationship_type_id AND rm.tenant=rt.tenant
        JOIN boss_agent_ontology_entity_mappings sm
          ON sm.mapping_id=rm.source_entity_mapping_id AND sm.tenant=rt.tenant
        JOIN boss_agent_ontology_entity_mappings tm
          ON tm.mapping_id=rm.target_entity_mapping_id AND tm.tenant=rt.tenant
        JOIN boss_agent_ontology_entity_types se
          ON se.entity_type_id=rt.source_entity_type_id AND se.tenant=rt.tenant
        JOIN boss_agent_ontology_entity_types te
          ON te.entity_type_id=rt.target_entity_type_id AND te.tenant=rt.tenant
        WHERE rt.tenant=? AND rt.review_status='published'
          AND rm.review_status='published'
          AND sm.review_status='published' AND sm.connection_id=?
          AND tm.review_status='published' AND tm.connection_id=?
          AND EXISTS (
            SELECT 1 FROM boss_agent_ontology_versions v
            WHERE v.tenant=rt.tenant AND v.source_connection_id=sm.connection_id
              AND v.revoked_at IS NULL AND v.version=?
              AND EXISTS (SELECT 1 FROM json_each(v.relationship_type_ids) e WHERE e.value=rt.relationship_type_id)
          )
        ORDER BY se.name, te.name`,
    ).all(principal.tenantId, connectionId, connectionId, versionRow.version)

    const relationships = relationshipRows.flatMap((row) => {
      const source = byEntity.get(row.source_entity_type_id)
      const target = byEntity.get(row.target_entity_type_id)
      if (!source || !target) return []
      return [{ source: source.entity, target: target.entity, description: row.description }]
    })
    return {
      ontologyVersion: versionRow.version,
      entities: Object.freeze([...byEntity.values()].map((entity) => ({
        ...entity,
        properties: Object.freeze(entity.properties),
      }))),
      relationships: Object.freeze(relationships),
    }
  }

  private publishedPhysicalTypes(
    storage: Pick<BossAgentStorage, 'prepare'>,
    tenantId: string,
    connectionId: string,
  ): Map<string, string> {
    const row = storage.prepare<{ snapshot_json: string }>(
      `SELECT snapshot_json FROM boss_agent_ontology_schema_snapshots
       WHERE tenant=? AND connection_id=? ORDER BY captured_at DESC LIMIT 1`,
    ).get(tenantId, connectionId)
    if (!row) return new Map()
    let snapshot: { tables?: readonly { name?: unknown; columns?: readonly { name?: unknown; dataType?: unknown }[] }[] }
    try {
      snapshot = JSON.parse(row.snapshot_json) as typeof snapshot
    } catch {
      throw new Error('ontology-snapshot-invalid')
    }
    const types = new Map<string, string>()
    for (const table of snapshot.tables ?? []) {
      if (typeof table?.name !== 'string') continue
      for (const column of table.columns ?? []) {
        if (typeof column?.name === 'string' && typeof column.dataType === 'string') {
          types.set(`${table.name}.${column.name}`, column.dataType.toLowerCase())
        }
      }
    }
    return types
  }

  getPublishedEmployee(
    principal: OwnerPrincipal,
    employeeId: string,
  ): EmployeeDefinition | null {
    // 矩阵 §4：智能助手会话/handoff 签发与原生运行时版本漂移检测对 member 必经，
    // 全部上游调用方已先过 assertActive/requireActivePrincipal；读已发布定义降为 assertActive。
    this.assertActive(principal)
    const rows = this.storage.prepare<EmployeeRow>(
      `SELECT * FROM boss_agent_owner_employee_definitions
       WHERE tenant_id=? AND employee_id=? AND status='published'
       ORDER BY version DESC LIMIT 1`,
    ).all(principal.tenantId, employeeId)
    return rows[0] !== undefined ? mapEmployee(rows[0]) : null
  }

  listEmployees(principal: OwnerPrincipal): readonly EmployeeDefinition[] {
    // 矩阵 §4：已发布员工目录对成员只读开放；员工写操作仍在网关矩阵层 admin-only。
    this.assertActive(principal)
    const rows = this.storage.prepare<EmployeeRow>(
      `SELECT * FROM boss_agent_owner_employee_definitions
       WHERE tenant_id=? ORDER BY employee_id, version DESC`,
    ).all(principal.tenantId)
    const latest = new Map<string, EmployeeDefinition>()
    for (const row of rows) {
      if (!latest.has(row.employee_id)) latest.set(row.employee_id, mapEmployee(row))
    }
    return [...latest.values()]
  }

  /**
   * TASK-OMU-04：创建同租户 Principal（admin-only，设计 §3 principal/create）。
   * 临时密码 24 字节 base64url 仅返回一次；库内只存 salt+scrypt hash，
   * must_change=1 强制首登改密。同租户 userId 冲突 → principal-already-exists；
   * 跨租户同名允许（主键含 tenant_id）。审计与 INSERT 同事务。
   */
  createPrincipal(
    actor: OwnerPrincipal,
    input: CreatePrincipalInput,
  ): { initialPassword: string } {
    const userId = requiredIdentifier(input.userId, 'user-invalid')
    const displayName = optionalDisplayName(input.displayName)
    const initialPassword = randomBytes(24).toString('base64url')
    const salt = randomBytes(16)
    const timestamp = this.now().toISOString()
    return this.guarded(actor, 'principal.create', () => this.storage.transaction((tx) => {
      this.assertAdmin(actor, tx)
      if (input.role !== 'admin' && input.role !== 'member') throw new Error('role-invalid')
      const existing = this.principalRow(tx, actor.tenantId, userId)
      if (existing) throw new Error('principal-already-exists')
      tx.prepare(
        `INSERT INTO boss_agent_owner_principals
          (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
           locked_until,disabled,display_name,created_at,updated_at)
         VALUES (?,?,?,?,?,1,0,NULL,0,?,?,?)`,
      ).run(
        actor.tenantId, userId, input.role, salt, passwordHash(initialPassword, salt),
        displayName, timestamp, timestamp,
      )
      this.appendAudit(tx, actor, 'principal.create', true, null, 'principal-created')
      return { initialPassword }
    }))
  }

  /**
   * 禁用 Principal（principal/disable）：自我保护 + 最后 admin 不变量（SEC-OMU-004），
   * 状态写入、登录会话删除与审计同一事务（BEGIN IMMEDIATE 串行化并发管理动作）。
   * SSE/WS 断流由网关在事务提交后执行，断流失败不影响库内状态，下一请求 401 兜底。
   */
  disablePrincipal(actor: OwnerPrincipal, targetUserIdInput: string): { ok: true } {
    const targetUserId = requiredIdentifier(targetUserIdInput, 'user-invalid')
    return this.guarded(actor, 'principal.disable', () => this.storage.transaction((tx) => {
      this.assertAdmin(actor, tx)
      const target = this.requireTargetPrincipal(tx, actor.tenantId, targetUserId)
      if (targetUserId === actor.userId) throw new Error('principal-self-action-denied')
      if (target.role === 'admin') this.assertNotLastAdmin(tx, actor.tenantId)
      tx.prepare(
        'UPDATE boss_agent_owner_principals SET disabled=1, updated_at=? WHERE tenant_id=? AND user_id=?',
      ).run(this.now().toISOString(), actor.tenantId, targetUserId)
      tx.prepare(
        'DELETE FROM boss_agent_owner_login_sessions WHERE tenant_id=? AND user_id=?',
      ).run(actor.tenantId, targetUserId)
      this.appendAudit(tx, actor, 'principal.disable', true, null, 'principal-disabled')
      return { ok: true as const }
    }))
  }

  /** 启用 Principal（principal/enable）：只翻 disabled；不恢复旧会话，须重新登录（REQ-OMU-003）。 */
  enablePrincipal(actor: OwnerPrincipal, targetUserIdInput: string): { ok: true } {
    const targetUserId = requiredIdentifier(targetUserIdInput, 'user-invalid')
    return this.guarded(actor, 'principal.enable', () => this.storage.transaction((tx) => {
      this.assertAdmin(actor, tx)
      this.requireTargetPrincipal(tx, actor.tenantId, targetUserId)
      tx.prepare(
        'UPDATE boss_agent_owner_principals SET disabled=0, updated_at=? WHERE tenant_id=? AND user_id=?',
      ).run(this.now().toISOString(), actor.tenantId, targetUserId)
      this.appendAudit(tx, actor, 'principal.enable', true, null, 'principal-enabled')
      return { ok: true as const }
    }))
  }

  /** 解锁 Principal（principal/unlock）：清失败计数与 locked_until；不动登录会话（REQ-OMU-003）。 */
  unlockPrincipal(actor: OwnerPrincipal, targetUserIdInput: string): { ok: true } {
    const targetUserId = requiredIdentifier(targetUserIdInput, 'user-invalid')
    return this.guarded(actor, 'principal.unlock', () => this.storage.transaction((tx) => {
      this.assertAdmin(actor, tx)
      this.requireTargetPrincipal(tx, actor.tenantId, targetUserId)
      tx.prepare(
        `UPDATE boss_agent_owner_principals
         SET failed_attempts=0, locked_until=NULL, updated_at=?
         WHERE tenant_id=? AND user_id=?`,
      ).run(this.now().toISOString(), actor.tenantId, targetUserId)
      this.appendAudit(tx, actor, 'principal.unlock', true, null, 'principal-unlocked')
      return { ok: true as const }
    }))
  }

  /**
   * 管理员重置密码（principal/reset-password）：新一次性临时密码 + must_change=1，
   * 同事务撤销目标全部登录会话。禁止对自己使用——自助改密走 password/change。
   */
  resetPrincipalPassword(
    actor: OwnerPrincipal,
    targetUserIdInput: string,
  ): { initialPassword: string } {
    const targetUserId = requiredIdentifier(targetUserIdInput, 'user-invalid')
    const initialPassword = randomBytes(24).toString('base64url')
    const salt = randomBytes(16)
    return this.guarded(actor, 'principal.password.reset', () => this.storage.transaction((tx) => {
      this.assertAdmin(actor, tx)
      this.requireTargetPrincipal(tx, actor.tenantId, targetUserId)
      if (targetUserId === actor.userId) throw new Error('principal-self-action-denied')
      tx.prepare(
        `UPDATE boss_agent_owner_principals
         SET password_salt=?, password_hash=?, must_change=1, failed_attempts=0,
             locked_until=NULL, updated_at=?
         WHERE tenant_id=? AND user_id=?`,
      ).run(
        salt, passwordHash(initialPassword, salt), this.now().toISOString(),
        actor.tenantId, targetUserId,
      )
      tx.prepare(
        'DELETE FROM boss_agent_owner_login_sessions WHERE tenant_id=? AND user_id=?',
      ).run(actor.tenantId, targetUserId)
      this.appendAudit(tx, actor, 'principal.password.reset', true, null, 'principal-password-reset')
      return { initialPassword }
    }))
  }

  /**
   * 变更平台角色（principal/change-role）：admin→member 受最后 admin 守卫；
   * 自我改角色一律拒绝。同事务撤目标全部会话，重登后才获得新角色（REQ-OMU-005）。
   * 同角色重复提交按幂等处理：保守地再次强制重登，全步审计可查。
   */
  changePrincipalRole(
    actor: OwnerPrincipal,
    targetUserIdInput: string,
    roleInput: string,
  ): { ok: true } {
    const targetUserId = requiredIdentifier(targetUserIdInput, 'user-invalid')
    return this.guarded(actor, 'principal.role.change', () => this.storage.transaction((tx) => {
      this.assertAdmin(actor, tx)
      if (roleInput !== 'admin' && roleInput !== 'member') throw new Error('role-invalid')
      const target = this.requireTargetPrincipal(tx, actor.tenantId, targetUserId)
      if (targetUserId === actor.userId) throw new Error('principal-self-action-denied')
      if (target.role === 'admin' && roleInput === 'member') {
        this.assertNotLastAdmin(tx, actor.tenantId)
      }
      tx.prepare(
        'UPDATE boss_agent_owner_principals SET role=?, updated_at=? WHERE tenant_id=? AND user_id=?',
      ).run(roleInput, this.now().toISOString(), actor.tenantId, targetUserId)
      tx.prepare(
        'DELETE FROM boss_agent_owner_login_sessions WHERE tenant_id=? AND user_id=?',
      ).run(actor.tenantId, targetUserId)
      this.appendAudit(tx, actor, 'principal.role.change', true, null, 'principal-role-changed')
      return { ok: true as const }
    }))
  }

  /**
   * 同租户人类账号清单（admin-only；用户管理页与知识授权下拉的数据源——
   * 只暴露 user_id/display_name/role/状态位，绝不含凭据字段，REQ-OMU-011）。
   */
  listPrincipals(principal: OwnerPrincipal): readonly PrincipalView[] {
    this.assertAdmin(principal)
    const rows = this.storage.prepare<PrincipalRow>(
      'SELECT * FROM boss_agent_owner_principals WHERE tenant_id=? ORDER BY user_id',
    ).all(principal.tenantId)
    return rows.map(row => ({
      userId: row.user_id,
      displayName: row.display_name?.trim() || row.user_id,
      role: row.role,
      disabled: row.disabled === 1,
      lockedUntil: row.locked_until !== null && new Date(row.locked_until) > this.now(),
    }))
  }

  /** 目标行查找：跨租户/不存在统一 principal-not-found，不泄露行是否存在。 */
  private requireTargetPrincipal(
    tx: Pick<BossAgentStorage, 'prepare'>,
    tenantId: string,
    targetUserId: string,
  ): PrincipalRow {
    const target = this.principalRow(tx, tenantId, targetUserId)
    if (!target) throw new Error('principal-not-found')
    return target
  }

  /**
   * 最后 admin 守卫（SEC-OMU-004）：事务内 COUNT 启用态 admin。
   * storage.transaction 即 BEGIN IMMEDIATE，并发降级/禁用在此串行化，
   * 恰好一人可成功，其余在本守卫失败回滚。
   */
  private assertNotLastAdmin(tx: Pick<BossAgentStorage, 'prepare'>, tenantId: string): void {
    const row = tx.prepare<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM boss_agent_owner_principals
       WHERE tenant_id=? AND role='admin' AND disabled=0`,
    ).get(tenantId)
    if ((row?.count ?? 0) <= 1) throw new Error('last-admin-protected')
  }

  requestConfirmation(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    input: ConfirmationRequestInput,
  ): OwnerConfirmationChallenge {
    return this.guarded(principal, 'confirmation.request', () => {
      this.assertHumanActor(actor)
      if (!CONFIRMATION_ACTIONS.has(input.action)) throw new Error('confirmation-action-denied')
      const resourceId = requiredIdentifier(input.resourceId, 'confirmation-resource-invalid')
      const resourceVersion = requiredVersion(input.resourceVersion)
      const ttlMs = input.ttlMs ?? 60_000
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 300_000) {
        throw new Error('confirmation-ttl-invalid')
      }
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        this.assertConfirmationResource(tx, principal, input.action, resourceId, resourceVersion, input.params)
        // R14：本体发布卡必须披露「本次发布依据的数据覆盖不完整」，与卡片同事务生成。
        const disclosures = input.action === OWNER_CONFIRMATION_ACTION.publishOntology
          ? this.publishDisclosures(tx, principal, resourceId)
          : []
        const confirmationId = newId()
        const nonce = randomBytes(32).toString('base64url')
        const createdAt = this.now().toISOString()
        const expiresAt = new Date(this.now().getTime() + ttlMs).toISOString()
        const parameterHash = canonicalHash(input.params ?? null)
        const display = this.confirmationDisplay(tx, principal, input.action, input.params)
        tx.prepare(
          `INSERT INTO boss_agent_owner_confirmations
            (confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
             parameter_hash,nonce_hash,confirmation_nonce,actor_session_id,expires_at,status,created_at,approved_at,used_at,display_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,NULL,NULL,?)`,
        ).run(
          confirmationId,
          principal.tenantId,
          principal.userId,
          input.action,
          resourceId,
          resourceVersion,
          parameterHash,
          canonicalHash(nonce),
          nonce,
          actor.sessionId,
          expiresAt,
          createdAt,
          display === null ? null : JSON.stringify(display),
        )
        const confirmation = this.requireConfirmation(tx, principal, confirmationId)
        this.appendAudit(tx, principal, 'confirmation.request', true, null, 'confirmation-requested')
        return { confirmation, nonce, ...(disclosures.length > 0 ? { disclosures } : {}) }
      })
    })
  }

  approveConfirmation(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    confirmationId: string,
    nonce: string,
  ): OwnerConfirmation {
    return this.guarded(principal, 'confirmation.approve', () => {
      this.assertHumanActor(actor)
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const row = this.requireConfirmationRow(tx, principal, confirmationId)
        this.assertConfirmationActor(row, actor, nonce)
        this.assertConfirmationNotExpired(row)
        if (row.status === 'approved') return mapConfirmation(row)
        if (row.status !== 'pending') throw new Error('confirmation-not-pending')
        const approvedAt = this.now().toISOString()
        const changed = tx.prepare(
          `UPDATE boss_agent_owner_confirmations SET status='approved', approved_at=?
           WHERE confirmation_id=? AND status='pending'`,
        ).run(approvedAt, confirmationId)
        if (changed.changes !== 1) throw new Error('confirmation-state-conflict')
        const confirmation = this.requireConfirmation(tx, principal, confirmationId)
        this.appendAudit(tx, principal, 'confirmation.approve', true, null, 'confirmation-approved')
        return confirmation
      })
    })
  }

  revokeConfirmation(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    confirmationId: string,
  ): OwnerConfirmation {
    return this.guarded(principal, 'confirmation.revoke', () => {
      this.assertHumanActor(actor)
      return this.storage.transaction((tx) => {
        this.assertAdmin(principal, tx)
        const row = this.requireConfirmationRow(tx, principal, confirmationId)
        if (row.actor_session_id !== actor.sessionId) throw new Error('confirmation-actor-mismatch')
        if (row.status !== 'pending' && row.status !== 'approved') {
          throw new Error('confirmation-not-revocable')
        }
        tx.prepare(
          `UPDATE boss_agent_owner_confirmations SET status='revoked'
           WHERE confirmation_id=? AND status IN ('pending','approved')`,
        ).run(confirmationId)
        const confirmation = this.requireConfirmation(tx, principal, confirmationId)
        this.appendAudit(tx, principal, 'confirmation.revoke', true, null, 'confirmation-revoked')
        return confirmation
      })
    })
  }

  getConfirmation(principal: OwnerPrincipal, confirmationId: string): OwnerConfirmation | null {
    this.assertAdmin(principal)
    const row = this.storage.prepare<ConfirmationRow>(
      'SELECT * FROM boss_agent_owner_confirmations WHERE confirmation_id=? AND tenant_id=? AND user_id=?',
    ).get(confirmationId, principal.tenantId, principal.userId)
    return row ? mapConfirmation(row) : null
  }

  /** 当前 Owner 取一次性确认凭据；只取 pending 卡，凭据不落日志或展示投影。 */
  confirmationNonce(principal: OwnerPrincipal, actor: HumanOwnerActor, confirmationId: string): string {
    return this.guarded(principal, 'confirmation.nonce', () => {
      this.assertHumanActor(actor)
      return this.storage.transaction(tx => {
        this.assertAdmin(principal, tx)
        const row = this.requireConfirmationRow(tx, principal, confirmationId)
        if (row.action !== OWNER_CONFIRMATION_ACTION.dataScopePublish
          && row.action !== OWNER_CONFIRMATION_ACTION.dataScopeRevoke
          && row.action !== OWNER_CONFIRMATION_ACTION.pluginInstall
          && row.action !== OWNER_CONFIRMATION_ACTION.pluginEnable
          && row.action !== OWNER_CONFIRMATION_ACTION.pluginDisable
          && row.action !== OWNER_CONFIRMATION_ACTION.pluginRemove) throw new Error('confirmation-action-denied')
        if (row.actor_session_id !== actor.sessionId) throw new Error('confirmation-actor-mismatch')
        if (row.status !== 'pending') throw new Error('confirmation-not-pending')
        this.assertConfirmationNotExpired(row)
        return row.confirmation_nonce
      })
    })
  }

  /** 待办确认卡只读投影：只给当前 Owner，不返回 nonce、会话或原始参数。 */
  listPendingConfirmationCards(principal: OwnerPrincipal): readonly OwnerConfirmationCard[] {
    // 成员可读自己的确认卡（SQL 已按 tenant+user 谓词）；confirmation/nonce 消费仍 admin-only。
    this.assertActive(principal)
    return this.storage.prepare<ConfirmationRow>(
      `SELECT * FROM boss_agent_owner_confirmations
       WHERE tenant_id=? AND user_id=? AND status IN ('pending','approved')
         AND action IN ('data.scope.publish','data.scope.revoke','plugin.install','plugin.enable','plugin.disable','plugin.remove')
       ORDER BY created_at DESC LIMIT 20`,
    ).all(principal.tenantId, principal.userId)
      .filter(row => Date.parse(row.expires_at) > this.now().getTime() && row.display_json !== null)
      .map(row => ({
        confirmationId: row.confirmation_id,
        action: row.action,
        resourceId: row.resource_id,
        resourceVersion: row.resource_version,
        status: row.status,
        expiresAt: row.expires_at,
        display: this.readConfirmationDisplay(row.display_json),
      }))
  }

  saveMessage(principal: OwnerPrincipal, text: string): {
    messageId: string
    text: string
    warnings: number
  } {
    this.assertAdmin(principal)
    const sanitized = sanitizeOwnerText(text)
    const messageId = newId()
    this.storage.transaction((tx) => {
      // ISSUE-OMU-021：禁用可能发生在入口校验与写事务之间，必须在同一写事务内复核。
      this.assertAdmin(principal, tx)
      tx.prepare(
        `INSERT INTO boss_agent_owner_messages
          (message_id,tenant_id,user_id,sanitized_text,warnings,created_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(
        messageId,
        principal.tenantId,
        principal.userId,
        sanitized.text,
        sanitized.warnings,
        this.now().toISOString(),
      )
      this.appendAudit(tx, principal, 'owner.message.save', true, null, 'owner-message-saved')
    })
    return { messageId, ...sanitized }
  }

  private guarded<T>(principal: OwnerPrincipal, action: string, operation: () => T): T {
    try {
      return operation()
    } catch (error) {
      const code = error instanceof Error ? error.message : 'owner-operation-denied'
      this.storage.transaction((tx) => {
        this.appendAudit(tx, principal, action, false, code, code)
      })
      throw error
    }
  }

  private runIdempotent<T extends Exclude<unknown, PromiseLike<unknown>>>(
    principal: OwnerPrincipal,
    action: string,
    keyInput: string,
    params: unknown,
    operation: (tx: Pick<BossAgentStorage, 'prepare'>) => T,
  ): T {
    const key = requiredKey(keyInput)
    const parameterHash = canonicalHash(params ?? null)
    // 泛型 T 未实例化时 TS 对含 T 的回调 F 无法解析 RejectAsyncReturn（条件
    // 类型因 union 延迟），以 NoThen→SyncCb 双重 as 具体化（编译期类型测试
    // generic 同款机制）——operation 的 T 约束已排除 PromiseLike（async 返回
    // 不满足 T 的约束，调用处即被拒），断言安全。
    return this.storage.transaction(((tx) => {
      this.assertAdmin(principal, tx)
      const existing = tx.prepare<OperationRow>(
        `SELECT parameter_hash,status,response_json FROM boss_agent_owner_operations
         WHERE tenant_id=? AND user_id=? AND action=? AND key=?`,
      ).get(principal.tenantId, principal.userId, action, key)
      if (existing) {
        if (existing.parameter_hash !== parameterHash) throw new Error('idempotency-parameter-conflict')
        if (existing.status !== 'succeeded' || existing.response_json === null) {
          throw new Error('operation-result-unknown')
        }
        this.appendAudit(tx, principal, action, true, null, 'operation-replayed')
        return parseJson<T>(existing.response_json) as T & { then?: never }
      }
      const response = operation(tx)
      const timestamp = this.now().toISOString()
      tx.prepare(
        `INSERT INTO boss_agent_owner_operations
          (tenant_id,user_id,action,key,parameter_hash,status,response_json,reason,created_at,updated_at)
         VALUES (?,?,?,?,?,'succeeded',?,NULL,?,?)`,
      ).run(
        principal.tenantId,
        principal.userId,
        action,
        key,
        parameterHash,
        JSON.stringify(response),
        timestamp,
        timestamp,
      )
      this.appendAudit(tx, principal, action, true, null, 'operation-succeeded')
      return response as T & { then?: never }
    }) as (tx: TransactionScope) => T & { then?: never } as never)
  }

  private consumeConfirmation(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    input: ConfirmationExecutionInput,
    expected: {
      action: OwnerConfirmationAction
      resourceId: string
      resourceVersion: number
      params: unknown
    },
  ): void {
    this.assertConsumableConfirmation(tx, principal, input, expected)
    const changed = tx.prepare(
      `UPDATE boss_agent_owner_confirmations SET status='used', used_at=?
       WHERE confirmation_id=? AND status='approved'`,
    ).run(this.now().toISOString(), input.confirmationId)
    if (changed.changes !== 1) throw new Error('confirmation-replay-denied')
  }

  /** 消费前的全部校验（不改状态）：供 consume 与只读预检共用。 */
  private assertConsumableConfirmation(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    input: ConfirmationExecutionInput,
    expected: {
      action: OwnerConfirmationAction
      resourceId: string
      resourceVersion: number
      params: unknown
    },
  ): void {
    this.assertHumanActor(input.actor)
    const row = this.requireConfirmationRow(tx, principal, input.confirmationId)
    if (row.status !== 'approved') throw new Error('confirmation-not-approved')
    this.assertConfirmationActor(row, input.actor, input.nonce)
    this.assertConfirmationNotExpired(row)
    if (
      row.action !== expected.action
      || row.resource_id !== expected.resourceId
      || row.resource_version !== expected.resourceVersion
      || row.parameter_hash !== canonicalHash(expected.params)
    ) {
      throw new Error('confirmation-snapshot-mismatch')
    }
  }

  private assertConfirmationResource(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    action: OwnerConfirmationAction,
    resourceId: string,
    resourceVersion: number,
    params: unknown,
  ): void {
    if (action === OWNER_CONFIRMATION_ACTION.enableConnection) {
      const connection = this.requireConnection(tx, principal.tenantId, resourceId)
      if (connection.version !== resourceVersion) throw new Error('connection-version-conflict')
      if (connection.status === 'enabled') throw new Error('connection-already-enabled')
      return
    }
    if (action === OWNER_CONFIRMATION_ACTION.publishEmployee) {
      const employee = this.requireEmployee(tx, principal.tenantId, resourceId, resourceVersion)
      if (employee.status !== 'draft') throw new Error('employee-draft-not-found')
      return
    }
    if (action === OWNER_CONFIRMATION_ACTION.bindEmployeeConnection) {
      const employee = this.requireEmployee(tx, principal.tenantId, resourceId, resourceVersion)
      if (employee.status !== 'published') throw new Error('employee-published-version-required')
      const input = params as { connectionId?: unknown; connectionVersion?: unknown }
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      const connectionVersion = requiredVersion(input.connectionVersion)
      const connection = this.requireConnection(tx, principal.tenantId, connectionId)
      if (connection.status !== 'enabled') throw new Error('enabled-connection-required')
      if (connection.version !== connectionVersion) throw new Error('connection-version-conflict')
      return
    }
    if (action === OWNER_CONFIRMATION_ACTION.dataScopePublish || action === OWNER_CONFIRMATION_ACTION.dataScopeRevoke) {
      const input = params as Record<string, unknown>
      const scope = this.requireDataScope(tx, principal, {
        employeeId: resourceId,
        connectionId: requiredIdentifier(input.connectionId, 'connection-id-invalid'),
        capabilityScope: requiredText(input.capabilityScope, 'capability-scope-invalid'),
        entityName: requiredIdentifier(input.entityName, 'entity-name-invalid'),
      })
      if (scope.source_ontology_version !== resourceVersion) throw new Error('ontology-version-stale')
      if (action === OWNER_CONFIRMATION_ACTION.dataScopePublish && scope.status !== 'draft') {
        throw new Error('data-scope-not-draft')
      }
      if (action === OWNER_CONFIRMATION_ACTION.dataScopeRevoke && scope.status !== 'active') {
        throw new Error('data-scope-not-active')
      }
      return
    }
    if (action === OWNER_CONFIRMATION_ACTION.rateThresholds) {
      // 只对已启用连接调门槛：判定阈值影响本体发布的严格程度，必须先有连接在用。
      const connection = this.requireConnection(tx, principal.tenantId, resourceId)
      if (connection.version !== resourceVersion) throw new Error('connection-version-conflict')
      if (connection.status !== 'enabled') throw new Error('enabled-connection-required')
      if (connection.type !== 'mysql' && connection.type !== 'postgres') throw new Error('rate-threshold-sql-only')
      const input = params as { minSampleRows?: unknown }
      const value = input.minSampleRows
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 20) {
        throw new Error('rate-threshold-invalid')
      }
    }
    if (action === OWNER_CONFIRMATION_ACTION.publishOntology) {
      // EIP P5：本体发布确认卡锚定接入流程（resourceId=connectionId）。
      // 发布载荷由 integration-flow-service 从流程草案 JSON 物化，确认卡参数
      // 携带连接锚点即可；流程未到 mapping-proposed 时拒绝出卡。
      const flow = tx.prepare<Record<string, unknown>>(
        "SELECT step, status FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed') ORDER BY updated_at DESC LIMIT 1",
      ).get(principal.tenantId, resourceId)
      if (!flow) throw new Error('integration-flow-not-found')
      if (flow['step'] !== 'mapping-proposed') throw new Error('integration-flow-step-required:mapping-proposed')
    }
  }

  /**
   * R14：本体发布确认卡的覆盖披露。
   *
   * 发布的语义层只能覆盖「结构发现看得见的表」；权限不足时 information_schema
   * 返回的是一份**不完整**清单。这里把两类不完整摆到出卡人面前：
   * - 结构快照的 coverage（缺表 / 无法判定 / 旧快照没有这项判定）；
   * - 草案 provenance 的探针预算账本（预算耗尽 → 关系结论不完整）。
   * 读不到证据也如实说「无法确认」，绝不默认完整；披露只提示，不阻断发布。
   */
  private publishDisclosures(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    connectionId: string,
  ): string[] {
    const disclosures: string[] = []
    const snapshot = tx
      .prepare<Record<string, unknown>>(
        `SELECT snapshot_json, captured_at FROM boss_agent_ontology_schema_snapshots
         WHERE tenant=? AND connection_id=? ORDER BY captured_at DESC LIMIT 1`,
      )
      .get(principal.tenantId, connectionId)
    if (!snapshot) {
      disclosures.push('该连接尚无结构发现快照：本次发布不基于任何数据面结构证据')
    } else {
      const coverage = readSnapshotCoverage(snapshot['snapshot_json'])
      if (!coverage) {
        disclosures.push('结构快照未携带覆盖度判定（旧快照或来源不支持）：无法确认该库是否还有本账号看不见的表')
      } else if (!coverage.complete) {
        disclosures.push(`数据覆盖不完整：${coverage.detail}`)
      }
    }
    const flow = tx
      .prepare<Record<string, unknown>>(
        `SELECT ontology_draft_json FROM boss_agent_integration_flows
         WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(principal.tenantId, connectionId)
    const budget = readProbeBudget(flow?.['ontology_draft_json'])
    if (budget?.exhausted) {
      disclosures.push(
        `关系发现探针预算耗尽（上限 ${budget.limit} 条唯一语句，未执行 ${budget.overBudget} 条）：本次本体关系结论不完整`,
      )
    }
    if (budget?.valueDomainIncomplete) {
      disclosures.push('值域兜底阶段因预算耗尽提前收尾：相关关系可能缺失')
    }
    // 批次 2（G3）：发布前四层完整性核对（实体/关系/字段/scope），只读披露、不阻断。
    // 与发布物化同一判定（ontology-integrity），快照缺表按缺项处理——「读不到证据
    // 不默认完整」与上方 R14 覆盖披露同一口径。
    if (flow?.['ontology_draft_json']) {
      const tables = readSnapshotTableFacts(snapshot?.['snapshot_json'])
      const draft = parseJsonSafe(flow['ontology_draft_json'] as string)
      if (draft !== null) {
        disclosures.push(...assessOntologyIntegrity(draft, tables).disclosures)
      }
    }
    return disclosures
  }

  private assertHumanActor(actor: HumanOwnerActor): void {
    if (actor?.kind !== 'human-owner' || actor.channel !== 'owner-ui') {
      throw new Error('human-owner-confirmation-required')
    }
    requiredIdentifier(actor.sessionId, 'owner-session-invalid')
  }

  private assertConfirmationActor(row: ConfirmationRow, actor: HumanOwnerActor, nonce: string): void {
    if (row.actor_session_id !== actor.sessionId || row.nonce_hash !== canonicalHash(nonce)) {
      throw new Error('confirmation-actor-mismatch')
    }
  }

  private assertConfirmationNotExpired(row: ConfirmationRow): void {
    if (new Date(row.expires_at) <= this.now()) throw new Error('confirmation-expired')
  }

  private assertButlerDraftResource(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    kind: ButlerDraft['kind'],
    resourceId: string,
    resourceVersion: number,
    payload: Readonly<Record<string, unknown>>,
  ): void {
    if (
      kind !== OWNER_CONFIRMATION_ACTION.enableConnection
      && kind !== OWNER_CONFIRMATION_ACTION.publishEmployee
      && kind !== OWNER_CONFIRMATION_ACTION.bindEmployeeConnection
    ) {
      throw new Error('butler-draft-kind-denied')
    }
    if (kind === OWNER_CONFIRMATION_ACTION.enableConnection) {
      const connection = this.requireConnection(tx, principal.tenantId, resourceId)
      if (connection.version !== resourceVersion) throw new Error('connection-version-conflict')
      if (connection.status !== 'draft') throw new Error('draft-connection-required')
      return
    }
    if (kind === OWNER_CONFIRMATION_ACTION.publishEmployee) {
      const employee = this.requireEmployee(tx, principal.tenantId, resourceId, resourceVersion)
      if (employee.status !== 'draft') throw new Error('employee-draft-not-found')
      return
    }
    const employee = this.requireEmployee(tx, principal.tenantId, resourceId, resourceVersion)
    if (employee.status !== 'published') throw new Error('employee-published-version-required')
    const connectionId = requiredIdentifier(payload.connectionId, 'connection-id-invalid')
    const connectionVersion = requiredVersion(payload.connectionVersion)
    const connection = this.requireConnection(tx, principal.tenantId, connectionId)
    if (connection.status !== 'enabled') throw new Error('enabled-connection-required')
    if (connection.version !== connectionVersion) throw new Error('connection-version-conflict')
  }

  private requireConnection(
    storage: Pick<BossAgentStorage, 'prepare'>,
    tenantId: string,
    connectionId: string,
  ): OwnerConnection {
    const row = this.connectionRow(storage, tenantId, connectionId)
    if (!row) throw new Error('connection-not-found')
    return mapConnection(row)
  }

  private connectionRow(
    storage: Pick<BossAgentStorage, 'prepare'>,
    tenantId: string,
    connectionId: string,
  ): ConnectionRow | undefined {
    return storage.prepare<ConnectionRow>(
      'SELECT * FROM boss_agent_owner_connections WHERE tenant_id=? AND connection_id=?',
    ).get(tenantId, connectionId)
  }

  private requireEmployee(
    storage: Pick<BossAgentStorage, 'prepare'>,
    tenantId: string,
    employeeId: string,
    version?: number,
  ): EmployeeDefinition {
    const row = this.employeeRow(storage, tenantId, employeeId, version)
    if (!row) throw new Error('employee-version-not-found')
    return mapEmployee(row)
  }

  private employeeRow(
    storage: Pick<BossAgentStorage, 'prepare'>,
    tenantId: string,
    employeeId: string,
    version?: number,
  ): EmployeeRow | undefined {
    return version === undefined
      ? storage.prepare<EmployeeRow>(
          `SELECT * FROM boss_agent_owner_employee_definitions
           WHERE tenant_id=? AND employee_id=? ORDER BY version DESC LIMIT 1`,
        ).get(tenantId, employeeId)
      : storage.prepare<EmployeeRow>(
          `SELECT * FROM boss_agent_owner_employee_definitions
           WHERE tenant_id=? AND employee_id=? AND version=?`,
        ).get(tenantId, employeeId, version)
  }

  private requireConfirmation(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    confirmationId: string,
  ): OwnerConfirmation {
    return mapConfirmation(this.requireConfirmationRow(storage, principal, confirmationId))
  }

  // ---------------------------------------------------------------------------
  // 行级数据范围：草案 → Owner 确认 → 生效/撤销。模型只能选对象，不能传范围值。
  // ---------------------------------------------------------------------------

  draftDataScope(principal: OwnerPrincipal, input: DataScopeDraftInput): DataScopeConfig {
    return this.guarded(principal, 'data.scope.draft', () => {
      const employeeId = requiredIdentifier(input.employeeId, 'employee-id-invalid')
      const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
      const capabilityScope = requiredText(input.capabilityScope, 'capability-scope-invalid')
      const entityName = requiredIdentifier(input.entityName, 'entity-name-invalid')
      const scopeProperty = requiredIdentifier(input.scopeProperty, 'scope-property-invalid')
      const mode = input.mode
      if (mode !== 'explicit-values' && mode !== 'all') throw new Error('scope-mode-invalid')
      const allowedValues = this.validateScopeValues(input.allowedValues, mode)
      return this.runIdempotent(principal, 'data.scope.draft', input.idempotencyKey, input, (tx) => {
        const employee = this.requireEmployee(tx, principal.tenantId, employeeId)
        if (employee.status !== 'published') throw new Error('employee-published-version-required')
        const connection = this.requireConnection(tx, principal.tenantId, connectionId)
        if (connection.status !== 'enabled') throw new Error('enabled-connection-required')
        if (!employee.connectionIds.includes(connectionId)) throw new Error('employee-connection-not-bound')
        if (!employee.scopes.includes(capabilityScope)) throw new Error('capability-scope-denied')
        const overview = this.listPublishedOntologyOverview(tx, principal, connectionId)
        if (overview === null) throw new Error('ontology-not-published')
        const entity = overview.entities.find((candidate) => candidate.entity === entityName)
        if (!entity) throw new Error('ontology-entity-not-published')
        const property = entity.properties.find((candidate) => candidate.field === scopeProperty)
        if (!property) throw new Error('scope-property-not-published')
        const physical = tx.prepare<{ column_name: string; table_name: string }>(
          `SELECT pm.column_name, em.table_name
             FROM boss_agent_ontology_entity_types et
             JOIN boss_agent_ontology_properties p ON p.entity_type_id=et.entity_type_id AND p.tenant=et.tenant
             JOIN boss_agent_ontology_entity_mappings em
               ON em.entity_type_id=et.entity_type_id AND em.tenant=et.tenant AND em.connection_id=?
             JOIN boss_agent_ontology_property_mappings pm
               ON pm.entity_mapping_id=em.mapping_id AND pm.tenant=et.tenant AND pm.property_id=p.property_id
            WHERE et.tenant=? AND et.name=? AND p.name=?
              AND et.review_status='published' AND p.review_status='published'
              AND em.review_status='published' AND pm.review_status='published'
            LIMIT 1`,
        ).get(connectionId, principal.tenantId, entityName, scopeProperty)
        if (!physical) throw new Error('scope-property-not-published')
        const physicalTypes = this.publishedPhysicalTypes(tx, principal.tenantId, connectionId)
        if (!physicalTypes.has(`${physical.table_name}.${physical.column_name}`)) {
          throw new Error('scope-property-not-published')
        }
        const timestamp = this.now().toISOString()
        tx.prepare(
          `INSERT INTO boss_agent_owner_entity_data_scope
            (tenant_id,user_id,employee_id,connection_id,capability_scope,entity_name,
             scope_property,scope_values_json,mode,status,source_ontology_version,published_by,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,'draft',?,NULL,?)
           ON CONFLICT(tenant_id,user_id,employee_id,connection_id,capability_scope,entity_name)
           DO UPDATE SET scope_property=excluded.scope_property,
             scope_values_json=excluded.scope_values_json, mode=excluded.mode,
             status='draft', source_ontology_version=excluded.source_ontology_version,
             published_by=NULL, updated_at=excluded.updated_at`,
        ).run(
          principal.tenantId, principal.userId, employeeId, connectionId, capabilityScope, entityName,
          scopeProperty, JSON.stringify(allowedValues), mode, overview.ontologyVersion, timestamp,
        )
        this.appendAudit(tx, principal, 'data.scope.draft', true, null, `data-scope-draft:${entityName}`)
        return this.mapDataScope(this.requireDataScope(tx, principal, {
          employeeId, connectionId, capabilityScope, entityName,
        }))
      })
    })
  }

  /**
   * native 工具传 harness 会话，确认卡 actor 用同一登录用户的有效登录会话。
   * 映射只从服务端 handoff 表读取，且登录会话未过期、角色仍为 owner。
   */
  resolveConfirmationActorSession(
    principal: OwnerPrincipal,
    confirmationId: string,
    harnessSessionId: string,
  ): string {
    this.assertAdmin(principal)
    const confirmation = this.requireConfirmationRow(this.storage, principal, confirmationId)
    const row = this.storage.prepare<{
      login_session_id: string
      harness_session_id: string
    }>(
      `SELECT h.login_session_id, h.harness_session_id
         FROM boss_agent_owner_client_handoffs h
         JOIN boss_agent_owner_login_sessions l
           ON l.session_id=h.login_session_id
        WHERE h.tenant_id=? AND h.user_id=? AND h.harness_session_id=?
          AND l.tenant_id=? AND l.user_id=? AND l.role='admin'
          AND l.expires_at>?
        ORDER BY h.created_at DESC LIMIT 1`,
    ).get(
      principal.tenantId, principal.userId, harnessSessionId,
      principal.tenantId, principal.userId, this.now().toISOString(),
    )
    if (!row || row.harness_session_id !== harnessSessionId) throw new Error('confirmation-login-required')
    if (row.login_session_id !== confirmation.actor_session_id) throw new Error('confirmation-actor-mismatch')
    return row.login_session_id
  }

  /** 把 Owner 会话身份绑定成审批卡 actor；服务端不会从工具参数读身份。 */
  confirmationActor(
    principal: OwnerPrincipal,
    confirmationId: string,
    nonce: string,
    sessionId: string,
  ): HumanOwnerActor {
    this.assertAdmin(principal)
    const row = this.requireConfirmationRow(this.storage, principal, confirmationId)
    if (row.actor_session_id !== sessionId) throw new Error('confirmation-actor-mismatch')
    return { kind: 'human-owner', channel: 'owner-ui', sessionId }
  }

  getDataScope(
    principal: OwnerPrincipal,
    target: { employeeId: string; connectionId: string; capabilityScope: string; entityName: string },
  ): DataScopeConfig | null {
    this.assertAdmin(principal)
    const row = this.findDataScope(this.storage, principal, target)
    return row ? this.mapDataScope(row) : null
  }

  publishDataScope(principal: OwnerPrincipal, actor: HumanOwnerActor, input: DataScopeExecutionInput): DataScopeConfig {
    return this.executeDataScope(principal, actor, OWNER_CONFIRMATION_ACTION.dataScopePublish, input, 'active', actor.sessionId)
  }

  revokeDataScope(principal: OwnerPrincipal, actor: HumanOwnerActor, input: DataScopeExecutionInput): DataScopeConfig {
    return this.executeDataScope(principal, actor, OWNER_CONFIRMATION_ACTION.dataScopeRevoke, input, 'draft', null)
  }

  private executeDataScope(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    action: OwnerConfirmationAction,
    input: DataScopeExecutionInput,
    status: 'active' | 'draft',
    publishedBy: string | null,
  ): DataScopeConfig {
    return this.guarded(principal, action === OWNER_CONFIRMATION_ACTION.dataScopePublish ? 'data.scope.publish' : 'data.scope.revoke', () => {
      this.assertHumanActor(actor)
      const target = {
        employeeId: requiredIdentifier(input.employeeId, 'employee-id-invalid'),
        connectionId: requiredIdentifier(input.connectionId, 'connection-id-invalid'),
        capabilityScope: requiredText(input.capabilityScope, 'capability-scope-invalid'),
        entityName: requiredIdentifier(input.entityName, 'entity-name-invalid'),
      }
      return this.runIdempotent(principal, action, input.idempotencyKey, input, (tx) => {
        const row = this.requireDataScope(tx, principal, target)
        this.consumeConfirmation(tx, principal, {
          confirmationId: input.confirmationId,
          nonce: input.nonce,
          actor,
          idempotencyKey: input.idempotencyKey,
        }, {
          action,
          resourceId: target.employeeId,
          resourceVersion: Number(row['source_ontology_version']),
          params: {
            connectionId: target.connectionId,
            capabilityScope: target.capabilityScope,
            entityName: target.entityName,
          },
        })
        const timestamp = this.now().toISOString()
        tx.prepare(
          `UPDATE boss_agent_owner_entity_data_scope
             SET status=?, published_by=?, updated_at=?
           WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=?
             AND capability_scope=? AND entity_name=?`,
        ).run(
          status, publishedBy, timestamp,
          principal.tenantId, principal.userId, target.employeeId, target.connectionId,
          target.capabilityScope, target.entityName,
        )
        this.appendAudit(tx, principal, action === OWNER_CONFIRMATION_ACTION.dataScopePublish ? 'data.scope.publish' : 'data.scope.revoke', true, null, `data-scope:${target.entityName}`)
        return this.mapDataScope(this.requireDataScope(tx, principal, target))
      })
    })
  }

  private validateScopeValues(values: readonly string[], mode: 'explicit-values' | 'all'): readonly string[] {
    if (!Array.isArray(values)) throw new Error('scope-values-invalid')
    if (mode === 'all') {
      if (values.length > 0) throw new Error('scope-values-invalid')
      return Object.freeze([])
    }
    if (values.length === 0 || values.length > 64) throw new Error('scope-values-invalid')
    for (const value of values) {
      if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(value)) throw new Error('scope-values-invalid')
    }
    return Object.freeze([...new Set(values)])
  }

  private findDataScope(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    target: { employeeId: string; connectionId: string; capabilityScope: string; entityName: string },
  ): Record<string, unknown> | null {
    const row = storage.prepare<Record<string, unknown>>(
      `SELECT * FROM boss_agent_owner_entity_data_scope
       WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=?
         AND capability_scope=? AND entity_name=?`,
    ).get(
      principal.tenantId, principal.userId, target.employeeId, target.connectionId,
      target.capabilityScope, target.entityName,
    )
    return row ?? null
  }

  private requireDataScope(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    target: { employeeId: string; connectionId: string; capabilityScope: string; entityName: string },
  ): Record<string, unknown> {
    const row = this.findDataScope(storage, principal, target)
    if (!row) throw new Error('data-scope-not-configured')
    return row
  }

  private mapDataScope(row: Record<string, unknown>): DataScopeConfig {
    let allowedValues: unknown
    try {
      allowedValues = JSON.parse(String(row['scope_values_json']))
    } catch {
      throw new Error('scope-values-invalid')
    }
    if (!Array.isArray(allowedValues)) throw new Error('scope-values-invalid')
    return {
      employeeId: String(row['employee_id']),
      connectionId: String(row['connection_id']),
      capabilityScope: String(row['capability_scope']),
      entityName: String(row['entity_name']),
      scopeProperty: String(row['scope_property']),
      allowedValues: Object.freeze(allowedValues),
      mode: row['mode'] as 'explicit-values' | 'all',
      status: row['status'] as 'draft' | 'active',
      ontologyVersion: Number(row['source_ontology_version']),
      publishedBy: row['published_by'] === null ? null : String(row['published_by'] ?? ''),
      updatedAt: String(row['updated_at']),
    }
  }

  consumeConfirmationForPlugin(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    input: ConfirmationExecutionInput & {
      readonly action: OwnerConfirmationAction
      readonly resourceId: string
      readonly resourceVersion: number
      readonly params: unknown
    },
  ): void {
    this.guarded(principal, 'confirmation.consume.plugin', () => {
      this.assertHumanActor(actor)
      this.storage.transaction((tx) => {
        const row = this.requireConfirmationRow(tx, principal, input.confirmationId)
        this.consumeConfirmation(tx, principal, {
          confirmationId: row.confirmation_id,
          nonce: input.nonce,
          actor,
          idempotencyKey: input.idempotencyKey,
        }, {
          action: input.action,
          resourceId: input.resourceId,
          resourceVersion: input.resourceVersion,
          params: input.params,
        })
      })
    })
  }

  consumeConfirmationForSkillImport(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    input: ConfirmationExecutionInput & { readonly params: unknown },
  ): void {
    this.guarded(principal, 'confirmation.consume.skill.import', () => {
      this.assertHumanActor(actor)
      this.storage.transaction((tx) => {
        const row = this.requireConfirmationRow(tx, principal, input.confirmationId)
        this.consumeConfirmation(tx, principal, {
          confirmationId: row.confirmation_id,
          nonce: input.nonce,
          actor,
          idempotencyKey: input.idempotencyKey,
        }, {
          action: OWNER_CONFIRMATION_ACTION.importSkill,
          resourceId: row.resource_id,
          resourceVersion: row.resource_version,
          params: input.params,
        })
      })
    })
  }

  private requireConfirmationRow(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    confirmationId: string,
  ): ConfirmationRow {
    const row = storage.prepare<ConfirmationRow>(
      `SELECT * FROM boss_agent_owner_confirmations
       WHERE confirmation_id=? AND tenant_id=? AND user_id=?`,
    ).get(confirmationId, principal.tenantId, principal.userId)
    if (!row) throw new Error('confirmation-not-found')
    return row
  }

  private requireButlerDraft(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    draftId: string,
  ): ButlerDraft {
    const row = storage.prepare<ButlerDraftRow>(
      'SELECT * FROM boss_agent_owner_butler_drafts WHERE draft_id=? AND tenant_id=? AND user_id=?',
    ).get(draftId, principal.tenantId, principal.userId)
    if (!row) throw new Error('butler-draft-not-found')
    return mapButlerDraft(row)
  }

  private requireButlerTask(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    taskId: string,
  ): ButlerTask {
    const row = storage.prepare<ButlerTaskRow>(
      'SELECT * FROM boss_agent_owner_butler_tasks WHERE task_id=? AND tenant_id=? AND user_id=?',
    ).get(taskId, principal.tenantId, principal.userId)
    if (!row) throw new Error('butler-task-not-found')
    return mapButlerTask(row)
  }

  private appendTaskEvent(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    taskId: string,
    transition: ButlerTaskEvent['transition'],
    actor: string,
    reason: string | null,
    payload: Readonly<Record<string, unknown>> | null,
  ): void {
    tx.prepare(
      `INSERT INTO boss_agent_owner_butler_task_events
        (event_id,task_id,tenant_id,transition,actor,reason,payload_json,created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(
      newId(), taskId, principal.tenantId, transition, actor, reason,
      payload === null ? null : JSON.stringify(payload), this.now().toISOString(),
    )
  }

  private butlerState(principal: OwnerPrincipal): ButlerState {
    const drafts = this.storage.prepare<ButlerDraftRow>(
      `SELECT * FROM boss_agent_owner_butler_drafts
       WHERE tenant_id=? AND user_id=? ORDER BY updated_at DESC,draft_id`,
    ).all(principal.tenantId, principal.userId).map(mapButlerDraft)
    const delegations = this.storage.prepare<ButlerDelegationRow>(
      `SELECT * FROM boss_agent_owner_butler_delegations
       WHERE tenant_id=? AND user_id=? AND status='active'
       ORDER BY delegated_at DESC,delegation_id`,
    ).all(principal.tenantId, principal.userId).map((row) => ({
      delegationId: row.delegation_id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      employeeId: row.employee_id,
      employeeDefinitionVersion: row.employee_definition_version,
      status: 'active' as const,
      delegatedByButler: true as const,
      delegatedAt: row.delegated_at,
    }))
    const tasks = this.storage.prepare<ButlerTaskRow>(
      `SELECT * FROM boss_agent_owner_butler_tasks
       WHERE tenant_id=? AND user_id=? ORDER BY priority DESC,updated_at DESC,task_id`,
    ).all(principal.tenantId, principal.userId).map(mapButlerTask)
    return {
      employeeId: 'ai-butler',
      employeeDefinitionVersion: this.employeeRow(this.storage, principal.tenantId, 'ai-butler')?.version ?? 1,
      surface: 'ai-butler',
      mode: 'draft-only',
      drafts,
      delegations,
      tasks,
    }
  }

  private principalRow(
    storage: Pick<BossAgentStorage, 'prepare'>,
    tenantId: string,
    userId: string,
  ): PrincipalRow | undefined {
    return storage.prepare<PrincipalRow>(
      'SELECT * FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, userId)
  }

  private appendAudit(
    tx: Pick<BossAgentStorage, 'prepare'>,
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    message: string,
  ): void {
    const callId = newId()
    this.audit.append(tx, {
      kind: allowed ? 'AUTHORIZED' : 'AUTH_DENIED',
      subject: principal?.userId ?? 'unknown',
      tenant: principal?.tenantId ?? 'unknown',
      toolName: `boss_agent_owner_${action}`,
      callId,
      rootCallId: callId,
      denyCode,
      message,
      arguments: {},
    }, this.now())
  }
}

function passwordHash(password: string, salt: Uint8Array): Uint8Array {
  if (typeof password !== 'string' || password.length > 1024) throw new Error('password-invalid')
  return scryptSync(password, salt, 64)
}

/** 创建 Principal 时的可选显示名：null/undefined → NULL；字符串 trim 后 1..64，否则 display-name-invalid。 */
function optionalDisplayName(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error('display-name-invalid')
  const name = value.trim()
  if (name.length === 0 || name.length > 64) throw new Error('display-name-invalid')
  return name
}

function mapConnectionSummary(row: ConnectionSummaryRow | undefined): OwnerConnectionSummary {
  if (!row) {
    return { status: 'missing', text: '', generatedAt: null, tableCount: null, errorCode: null }
  }
  return {
    status: row.status,
    text: row.summary_text ?? '',
    generatedAt: row.generated_at,
    tableCount: row.table_count,
    errorCode: row.error_code,
  }
}

function mapConnection(row: ConnectionRow): OwnerConnection {
  return {
    tenantId: row.tenant_id,
    connectionId: row.connection_id,
    type: row.type,
    config: parseJson<Record<string, unknown>>(row.config_json),
    credentialRef: row.credential_ref,
    status: row.status,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapEmployee(row: EmployeeRow): EmployeeDefinition {
  return {
    tenantId: row.tenant_id,
    employeeId: row.employee_id,
    version: row.version,
    name: row.name,
    description: row.description ?? '',
    persona: row.persona,
    avatar: row.avatar ?? '',
    skills: parseJson<readonly string[]>(row.skills_json),
    connectionIds: parseJson<readonly string[]>(row.connection_ids_json),
    tools: parseJson<readonly string[]>(row.tools_json),
    scopes: parseJson<readonly string[]>(row.scopes_json),
    status: row.status,
    createdAt: row.created_at,
  }
}

function mergeUnique(current: readonly string[], additions: readonly string[]): string[] {
  return [...new Set([...current, ...additions])]
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function mapConfirmation(row: ConfirmationRow): OwnerConfirmation {
  return {
    confirmationId: row.confirmation_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    action: row.action,
    resourceId: row.resource_id,
    resourceVersion: row.resource_version,
    parameterHash: row.parameter_hash,
    actorSessionId: row.actor_session_id,
    expiresAt: row.expires_at,
    status: row.status,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
    usedAt: row.used_at,
  }
}

function mapButlerDraft(row: ButlerDraftRow): ButlerDraft {
  return {
    draftId: row.draft_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    kind: row.kind,
    resourceId: row.resource_id,
    resourceVersion: row.resource_version,
    payload: parseJson<Record<string, unknown>>(row.payload_json),
    status: row.status,
    approvalId: row.approval_id,
    createdByButler: true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapButlerTask(row: ButlerTaskRow): ButlerTask {
  return {
    taskId: row.task_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    title: row.title,
    brief: row.brief,
    deliverable: row.deliverable,
    acceptanceCriteria: parseJson<readonly string[]>(row.acceptance_criteria_json),
    priority: row.priority,
    status: row.status,
    assignedEmployeeId: row.assigned_employee_id,
    assignedEmployeeSessionId: row.assigned_employee_session_id,
    createdByButler: true,
    result: row.result_json === null ? null : parseJson<Record<string, unknown>>(row.result_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}
