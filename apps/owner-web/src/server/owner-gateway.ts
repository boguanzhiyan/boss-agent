import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolve as resolvePath } from 'node:path'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { BOSS_AGENT_TOOL, type HumanOwnerActor, type OwnerPrincipal, type OwnerRole } from '@boss-agent/contracts'
import type {
  NativeMessageAuthorizationInput,
  OwnerAnalysisExecutor,
  OwnerCapabilityAdmin,
} from '../analysis/ports.js'
import { AuditService } from '@boss-agent/audit'
import type { BossAgentStorage } from '@boss-agent/storage'
import type { InstalledSkill, SkillService } from '@boss-agent/skills'
import {
  SkillSourceImporter,
  canonicalImportRequest,
  type SkillImportRequest,
} from './skill-import.js'
import { OwnerConnectionService } from '../connections/connection-service.js'
import { OwnerService } from '../domain/owner-service.js'
import type { HarnessRuntime } from '../runtime/harness-runtime.js'
import type { HarnessEventStream } from '../runtime/harness-runtime.js'
import type { PluginDataGateway, PluginManagementService } from './plugin-management-service.js'

/** 会话归属未知时允许触发"收养"的 native 方法：harness 客户端自建空白会话的
 * 首条消息走这里（prompt/control/follow），其余方法仍按旧口径拒绝。 */
const ADOPTABLE_METHODS = new Set([
  'session/prompt',
  'session/control',
  'session/follow',
  'session/cancel',
  'session/stop',
  'session/page',
  'session/projections',
  'session/delete',
  'session/rename',
  'skills/list',
])

/**
 * SEC-OMU-001 网关集中式能力矩阵（单一事实源，docs/specs/owner-multi-user/03-design.md §4）。
 *
 * 两张登记表按方法名显式分级，dispatchOwner 分发前先查表：
 * - 落在 {@link MEMBER_RPC_ALLOWED}：admin/member 均可，过 assertActive（实时读库，
 *   不限平台角色，禁用/强制改密/快照不一致一律 fail-closed）；
 * - 落在 {@link ADMIN_ONLY_RPC}：仅 admin，过 assertAdmin；
 * - 两集合都不含（未登记）：直接抛 owner-rpc-not-allowed，即便 switch 误加 case
 *   也在矩阵这层被拒，外层 ownerRpc 统一写 AUTH_DENIED 审计——默认拒绝 fail-closed。
 *
 * 分级口径（02-requirements：member 可登录对话、用已发布员工只读查询、管理个人数据，
 * 无任何租户配置管理权）：
 * - member 面=个人/会话/默认员工/自有确认卡只读/知识检索/自有任务恢复/会话内能力票据；
 * - admin 面=principal 全生命周期、连接、员工写、butler 批准类、技能与插件治理、
 *   集成流程写、授权写、租户级复核统计。规格未点名的灰区（plugin/*、integration/flows、
 *   integration/preview-ontology、confirmation/nonce、answer-review/stats）一律 fail-closed
 *   归 admin，并在本注释留痕。
 *
 * password/change 是 must_change 挂起期唯一放行方法，在矩阵前特判，不入表。
 * 两集合必须不相交且并集与 switch case 精确一致；gateway-capability-matrix 测试
 * 以独立快照锁定 75 方法（T1 基线 69 + TASK-OMU-05 新增 6 个 principal/*），
 * 新增方法未登记即红。
 */
export const MEMBER_RPC_ALLOWED: ReadonlySet<string> = new Set([
  // 个人身份卡（profile/* 双方可用）
  'profile/me',
  'profile/rename',
  // 自有会话生命周期（全部按 tenant+user 归属过滤，member 只见自己的会话）
  'session/create',
  'session/list',
  'session/archived',
  'session/catalog',
  'session/resume',
  'session/reconcile',
  'session/upgrade',
  // 默认智能助手对所有认证用户可用（REQ-OMU-018）；butler/draft/* 批准类仍 admin-only
  'butler/session',
  'butler/enter',
  'butler/state',
  // 已发布员工目录（读）；员工 create/update/publish/bind/project 为 admin-only
  'employee/list',
  // 技能目录/详情只读；安装/导入/启停/撤销/回滚为 admin-only
  'skill/list',
  'skill/inspect',
  // 知识检索票据与自助加入（subject 全服务端派生，受空间成员谓词约束）
  'knowledge/ticket',
  'knowledge/self-join',
  // 自有任务恢复（ownedSession 归属校验）
  'business/recovery',
  // 会话内工具调用能力票据（assertCurrentSession 绑定，对话/只读查询基础设施）
  'capability/issue',
  'capability/authorize',
  // 自有会话的复核标记读（方法内先做 session-ownership 校验）
  'answer-review/status',
  // 自己的待办确认卡只读投影（batch 1 无 admin 工作流给 member 产卡，恒为空）
  'confirmation/pending',
])

export const ADMIN_ONLY_RPC: ReadonlySet<string> = new Set([
  // principal 生命周期（7 件，含既有 principal/list 与 TASK-OMU-05 新增 6 件）
  'principal/list',
  'principal/create',
  'principal/disable',
  'principal/enable',
  'principal/unlock',
  'principal/reset-password',
  'principal/change-role',
  // 连接全组（含 list/test/delete，§4 明列 connection/* admin-only）
  'connection/list',
  'connection/create',
  'connection/test',
  'connection/summary',
  'connection/rotate',
  'connection/revoke',
  'connection/enable',
  'connection/disable',
  'connection/rate-thresholds',
  'connection/delete',
  // 员工定义写（employee/list 已在 member 面）
  'employee/create',
  'employee/update',
  'employee/publish',
  'employee/bind',
  'employee/project',
  // butler 批准类（butler/session|enter|state 已在 member 面）
  'butler/draft/create',
  'butler/draft/decide',
  // 确认卡发起/批准/撤销与一次性凭据（nonce 仅服务 data.scope/plugin 等 admin 消费）
  'confirmation/request',
  'confirmation/approve',
  'confirmation/revoke',
  'confirmation/nonce',
  // 插件中心全组（规格未点名，租户共享配置，fail-closed 归 admin）
  'plugin/list',
  'plugin/inspect',
  'plugin/install',
  'plugin/install-status',
  'plugin/set-enabled',
  'plugin/remove',
  'plugin/grants',
  'plugin/data-access',
  // 集成/本体流程全组（含只读 flows/preview，member 无集成入口）
  'integration/flows',
  'integration/save-draft',
  'integration/reidentify',
  'integration/preview-ontology',
  'integration/checkup',
  'integration/publish-ontology',
  // 数据范围/技能授权写
  'authorization/grant',
  'authorization/revoke',
  'authorization/skill',
  // 技能治理写（list/inspect 已在 member 面）
  'skill/install',
  'skill/import-sources',
  'skill/import-preview',
  'skill/import',
  'skill/enable',
  'skill/disable',
  'skill/rollback',
  'skill/revoke',
  // owner 面分析执行：member 的数据查询路由走 native 内部桥而非此 RPC；批次 1 该桥在治理
  // 策略与连接执行器两层 fail-closed（ISSUE-OMU-014），端到端开通随批次 2 跨用户授权。
  'analysis/execute',
  // 租户级 30 天复核聚合统计（answer-review/status 自有会话读已在 member 面）
  'answer-review/stats',
])

/** 已登记方法全集：矩阵查表的命中域，之外一律 owner-rpc-not-allowed。 */
export const OWNER_RPC_REGISTRY: ReadonlySet<string> = new Set([
  ...MEMBER_RPC_ALLOWED,
  ...ADMIN_ONLY_RPC,
])

/** 需要在事务提交后撤目标用户 SSE/WS 并强制重登的 principal 写方法 → 原因码（§5.2/§7）。 */
const PRINCIPAL_REVOCATION: ReadonlyMap<string, string> = new Map([
  ['principal/disable', 'principal-disabled'],
  ['principal/reset-password', 'principal-password-reset'],
  ['principal/change-role', 'principal-role-changed'],
])

import {
  assertNativeMethodArgs,
  assertNativeMethodRole,
  NATIVE_EVENT_RESULT_METHOD,
  NATIVE_GLOBAL_METHODS,
  filterNativeValue,
  isPlainRecord,
  parseNativeRpcEnvelope,
  sessionTitleOf,
  sessionIdFromArgs,
  stripForgedIdentity,
} from '../runtime/native-rpc.js'
import type { OwnerSessionAdapter } from '../session/session-adapter.js'
import type { IntegrationFlowService } from '../integration/integration-flow-service.js'
import { ownerLoginPage } from './login-page.js'
import { NativeStreamGateway, type NativeStreamBinding } from './native-stream-gateway.js'
import { exactKeys, parseRemoteEventResult, parseSseEventChunk } from './native-stream-protocol.js'
import type { OwnerNativeToolService } from '../runtime/native-tool-service.js'
import {
  signKnowledgeBridgeToken,
  type KnowledgeBridgeConfig,
  type KnowledgeTicket,
} from './knowledge-session-bridge.js'

interface LoginSessionRow {
  token_hash: string
  session_id: string
  tenant_id: string
  user_id: string
  role: OwnerRole
  csrf_hash: string
  expires_at: string
}

interface HandoffRow {
  nonce_hash: string
  login_session_id: string
  tenant_id: string
  user_id: string
  employee_session_id: string
  harness_session_id: string
  runtime_generation: string
  target_panel: string
  expires_at: string
  used_at: string | null
}

interface GatewayServices {
  readonly owners: OwnerService
  readonly connections: OwnerConnectionService
  readonly sessions: OwnerSessionAdapter
  readonly runtime: HarnessRuntime
  readonly analysis?: OwnerAnalysisExecutor
  readonly capabilities?: OwnerCapabilityAdmin
  readonly nativeTools?: OwnerNativeToolService
  /** EIP P5：接入流程服务（integration/publish-ontology 面板链；未装配即拒绝）。 */
  readonly integrationFlow?: IntegrationFlowService
  /** Owner Web 企业知识视图 v2.1 提交 2：知识空间自助服务（self-join；未装配即拒绝）。 */
  readonly knowledgeSpaces?: KnowledgeSpaceSelfService
  /** W5.3 路线 A：知识四件工具的运行时适配器（未装配即拒绝，fail-closed）。 */
  readonly knowledgeRuntime?: KnowledgeRuntimeService
  /** ADR-0009：技能包安装/激活/撤销与正文解析（未装配即拒绝）。 */
  readonly skills?: SkillService
}

/**
 * W5.3 路线 A：Owner Gateway 调知识领域的最小结构接口（同 KnowledgeSpaceSelfService
 * 先例——Owner Web 不依赖 @boss-agent/knowledge 具体类，装配层在 capability-api 侧构造
 * 适配器传入）。subject/tenant 由 Gateway 从 harness 会话行服务端派生（与
 * self-join 同构：Agent 自带身份的输入面结构性不存在）；治理强制点（工具级
 * permission + 空间成员谓词）在适配器内走与 HTTP 路由同一 GovernanceService
 * 与同一 KnowledgeService 实例——Boss Agent 与 AI 员工/浏览器共用一条通道，
 * 不产生平行实现。
 */
/**
 * 登录用户侧的 W5.3 能力上限（服务端常量，非客户端输入）。Owner 登录会话
 * 当前固定持有知识读写能力；专家是否可使用仍受其显式 tools/scopes 与
 * GovernanceService 空间谓词约束。
 */
const W5_3_LOGIN_USER_KNOWLEDGE_PERMISSIONS: readonly string[] = Object.freeze([
  'knowledge:search',
  'knowledge:read',
  'knowledge:ingest',
])

export interface KnowledgeRuntimeService {
  search(input: KnowledgeRuntimeInput & {
    query: string
    limit?: number
    spaceId?: string
  }): Promise<unknown>
  getDocument(input: KnowledgeRuntimeInput & { documentId: string }): Promise<unknown>
  ingestDocument(input: KnowledgeRuntimeInput & {
    title: string
    text: string
    source?: string | null
    spaceId?: string | null
  }): Promise<unknown>
  retryJob(input: KnowledgeRuntimeInput & { documentId: string }): Promise<unknown>
}

interface KnowledgeRuntimeInput {
  tenant: string
  subject: string
  permissions: readonly string[]
  invokerSubject: string
  expertInstanceId: string
}

/**
 * v2.1 提交 2：Owner Gateway 调知识空间领域的最小接口（结构性——Owner Web 不依赖
 * @boss-agent/knowledge 具体类，装配层传 SpaceService 实例即可）。subject 由 Gateway
 * 从登录会话服务端派生（self-join 的安全边界：请求体 subject 输入面不存在）。
 */
export interface KnowledgeSpaceSelfService {
  setMemberAs(
    ctx: { tenant: string; subject: string; permissions: readonly string[] },
    spaceId: string,
    role: 'reader' | 'writer',
    transactionGuard?: () => void,
  ): Promise<{ spaceId: string; subject: string; role: 'reader' | 'writer' }>
}

interface SseBinding {
  readonly loginSessionId: string
  readonly loginTokenHash: string
  readonly principal: OwnerPrincipal
  readonly employeeSessionId: string
  readonly harnessSessionId: string
  readonly runtimeGeneration: string
  readonly targetPanel: string
  readonly response: ServerResponse
  readonly upstream: HarnessEventStream
  buffer: string
  closed: boolean
}

const HANDOFF_TTL_MS = 20_000
/**
 * TASK-OMU-12：HTTP 层关停宽限。流层（WS/SSE）回收完成后，server.close 只
 * 可能等待残余在途请求；宽限耗尽由 closeAllConnections 强制回收套接字，
 * 配合流层 terminate 兜底构成完整的有界关停。
 */
const SERVER_CLOSE_GRACE_MS = 5_000
const HANDOFF_HEADER = 'x-boss-agent-handoff'
const HANDOFF_QUERY = 'bossAgentHandoff'
const HANDOFF_PANEL = 'butler' as const
const AUDIT_CONTEXT_FIELDS = new Set([
  // answer_review_degraded 独立布尔（§6：连续 unavailable 达阈值升级条目，不靠 reason 文本）。
  'action', 'answerReviewDegraded', 'clientId', 'denyCode', 'dimensions', 'employeeSessionId', 'endpoint', 'event',
  'eventId', 'evidenceDigest', 'fallbackApplied', 'harnessSessionId', 'loginSessionId', 'method', 'reason',
  'runtimeGeneration', 'skillId', 'skillName', 'skillVersion', 'sourceKind', 'steerRounds', 'streamId', 'targetPanel',
  'instanceId', 'profileId', 'requestId', 'status',
])

export class OwnerGateway {
  private server?: Server
  private readonly streams: NativeStreamGateway
  private originValue?: string
  private readonly audit: AuditService
  private readonly now: () => Date
  private readonly host: string
  private readonly sessionTtlMs: number
  private readonly defaultTenantId: string
  private showInitialLogin: boolean
  private readonly secureCookie: boolean
  private readonly toolBridgeToken?: string
  /** v2.1 提交 1：会话桥配置（未配置 = knowledge/ticket 拒签，fail-closed）。 */
  private readonly knowledgeBridge?: KnowledgeBridgeConfig
  private readonly capabilityApiAuthority: { hostname: string; port: number }
  /** ADR-0009：`skill/install` 只接受此目录下的相对包路径；未配置即拒绝导入。 */
  private readonly skillImportRoot?: string
  /** ADR-0011：受控插件中心管理动作（写 native RPC 仍保持拒绝）。 */
  private readonly plugins?: PluginManagementService
  private readonly pluginGateway?: PluginDataGateway
  /** MULTI-SOURCE-PLAN：本地/GitHub/命令模板三类受控导入来源。 */
  private readonly skillImporter: SkillSourceImporter
  private readonly sseConnections = new Set<SseBinding>()
  /**
   * TASK-OMU-12：关停准入闸门。close 启动后拒绝一切新 HTTP 请求与 WS 升级，
   * 防止关停快照后新连接逃逸导致 close 无限等待；closePromise 保证关停幂等。
   */
  private closing = false
  private closePromise: Promise<void> | undefined

  constructor(
    private readonly storage: BossAgentStorage,
    private readonly services: GatewayServices,
    options: {
      host?: string
      now?: () => Date
      sessionTtlMs?: number
      defaultTenantId?: string
      showInitialLogin?: boolean
      secureCookie?: boolean
      toolBridgeToken?: string
      knowledgeBridge?: KnowledgeBridgeConfig
      capabilityApiAuthority?: { hostname: string; port: number }
      skillImportRoot?: string
      skillImporter?: SkillSourceImporter
      plugins?: PluginManagementService
      pluginGateway?: PluginDataGateway
    } = {},
  ) {
    this.host = options.host ?? '127.0.0.1'
    this.now = options.now ?? (() => new Date())
    this.sessionTtlMs = options.sessionTtlMs ?? 8 * 60 * 60_000
    this.defaultTenantId = options.defaultTenantId ?? 'tenant-local'
    this.showInitialLogin = this.defaultTenantId === 'tenant-local' && options.showInitialLogin === true
    this.secureCookie = options.secureCookie ?? false
    this.toolBridgeToken = options.toolBridgeToken
    this.knowledgeBridge = options.knowledgeBridge
    this.capabilityApiAuthority = options.capabilityApiAuthority ?? { hostname: '127.0.0.1', port: 8788 }
    this.skillImportRoot = options.skillImportRoot
    this.skillImporter = options.skillImporter ?? new SkillSourceImporter({
      ...(this.skillImportRoot ? { localRoot: this.skillImportRoot } : {}),
    })
    this.plugins = options.plugins
    this.pluginGateway = options.pluginGateway
    if (this.host !== '127.0.0.1' && this.host !== '::1') throw new Error('owner-gateway-loopback-required')
    if (!Number.isSafeInteger(this.sessionTtlMs) || this.sessionTtlMs < 60_000 || this.sessionTtlMs > 86_400_000) {
      throw new Error('owner-login-session-ttl-invalid')
    }
    this.audit = new AuditService(storage)
    this.streams = new NativeStreamGateway(services.runtime, services.sessions, {
      assertBinding: (binding, frame) => this.assertNativeBinding(binding, frame),
      audit: (principal, action, allowed, denyCode, context) =>
        this.appendAudit(principal, action, allowed, denyCode, context),
    })
  }

  get origin(): string {
    if (!this.originValue) throw new Error('owner-gateway-not-listening')
    return this.originValue
  }

  async listen(port = 0): Promise<string> {
    if (this.server) throw new Error('owner-gateway-already-listening')
    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error) => {
        this.sendError(response, error)
      })
    })
    server.on('upgrade', (request, socket, head) => {
      void this.handleUpgrade(request, socket, head)
    })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, this.host, resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('owner-gateway-address-invalid')
    const authority = this.host.includes(':') ? `[${this.host}]:${address.port}` : `${this.host}:${address.port}`
    this.originValue = `http://${authority}`
    return this.origin
  }

  /**
   * 有界关停（TASK-OMU-12 / TEST-OMU-087）。幂等：重复调用复用同一承诺。
   * 顺序：准入冻结 → SSE 全量撤销 → WS 有界回收（流层 terminate 兜底）→
   * HTTP server 有界关闭（closeAllConnections 兜底），每一步都有确定上界，
   * 不配合对端或半开连接无法把关停拖成无限等待。
   */
  close(): Promise<void> {
    this.closePromise ??= this.shutdown()
    return this.closePromise
  }

  private async shutdown(): Promise<void> {
    this.closing = true
    this.closeSseConnections({ all: true }, 'owner-gateway-closing')
    await this.streams.close()
    const server = this.server
    this.server = undefined
    this.originValue = undefined
    if (!server) return
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const forceTimer = setTimeout(() => {
        // 宽限耗尽仍有在途/升级套接字：强制回收全部残余连接，保证回调兑现。
        server.closeAllConnections()
      }, SERVER_CLOSE_GRACE_MS)
      forceTimer.unref?.()
      server.close((error) => {
        clearTimeout(forceTimer)
        if (settled) return
        settled = true
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // TASK-OMU-12：关停准入冻结。关停开始后新请求一律 503 + Connection: close，
    // 避免在途/重连请求进入处理管线后逃逸出关停快照，拖慢或挂起 server.close。
    if (this.closing) {
      this.sendJson(response, 503, { error: { code: 'owner-gateway-closing' } }, { connection: 'close' })
      return
    }
    if (response.writableEnded) return
    const url = new URL(request.url ?? '/', this.origin)
    this.assertAuthority(request)
    if (url.pathname.startsWith('/internal/boss-agent/runtime/') && request.method === 'POST') {
      await this.internalRuntimeRpc(request, response, url.pathname.slice('/internal/boss-agent/runtime/'.length))
      return
    }
    if (request.method === 'POST') this.assertBrowserMutation(request)
    if (url.pathname === '/login' && request.method === 'GET') {
      response.setHeader('x-frame-options', 'DENY')
      this.sendNative(response, 200, Buffer.from(ownerLoginPage(this.showInitialLogin)), 'text/html; charset=utf-8')
      return
    }
    if (url.pathname === '/login' && request.method === 'POST') {
      await this.login(request, response)
      return
    }
    this.reconcileRuntimeGeneration()
    const login = this.authenticate(request)
    if (!login) {
      if (request.method === 'GET' && !url.pathname.startsWith('/api/')
        && String(request.headers.accept ?? '').includes('text/html')) {
        response.writeHead(303, { location: '/login' })
        response.end()
        return
      }
      this.sendJson(response, 401, { error: { code: 'boss-agent-login-required' } })
      return
    }
    const principal = principalOf(login)
    if (url.pathname === '/logout' && request.method === 'POST') {
      this.logout(request, response, login)
      return
    }
    if (url.pathname.startsWith('/api/boss-agent/owner/') && request.method === 'POST') {
      await this.ownerRpc(request, response, login, decodeURIComponent(url.pathname.slice('/api/boss-agent/owner/'.length)))
      return
    }
    if (url.pathname.startsWith('/api/') && request.method === 'POST') {
      await this.nativeRpc(request, response, login, decodeURIComponent(url.pathname.slice('/api/'.length)))
      return
    }
    if (url.pathname.startsWith('/v1/knowledge/')) {
      await this.proxyKnowledgeDataFace(request, response, login, url)
      return
    }
    if (request.method === 'GET') {
      if (url.searchParams.has('token')) {
        this.sendJson(response, 403, { error: { code: 'harness-token-exchange-denied' } })
        return
      }
      // GET 面=/plugins/events SSE 与 runtime.native 只读透传，属成员对话基础设施，
      // assertActive 实时读库（禁用/改角色后会话行已删→401，快照不一致 fail-closed）。
      this.services.owners.assertActive(principal)
      const path = `${url.pathname}${url.search}`
      if (url.pathname === '/plugins/events') {
        await this.streamNativeEvents(response, path, login)
        return
      }
      const upstream = await this.services.runtime.native(path, () => {
        this.services.owners.assertActive(principal)
      })
      // 请求已发出无法撤回；禁用若发生在 upstream 响应期间，不得继续下发 body。
      this.services.owners.assertActive(principal)
      this.sendNative(response, upstream.status, upstream.body, upstream.contentType)
      return
    }
    this.sendJson(response, 404, { error: { code: 'not-found' } })
  }

  private async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // TASK-OMU-12：关停期拒绝新 WS 升级。语义与 ws 在 CLOSING 态自带的 503
    // （websocket-server handleUpgrade 状态闸）一致，客户端按既有重连路径处理。
    if (this.closing) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    try {
      this.reconcileRuntimeGeneration()
      this.assertAuthority(request)
      const url = new URL(request.url ?? '/', this.origin)
      if (url.pathname !== '/api/remote.mux') throw new Error('native-stream-path-denied')
      if (request.headers.origin !== this.origin || request.headers['sec-fetch-site'] === 'cross-site') {
        throw new Error('origin-denied')
      }
      const login = this.authenticate(request)
      if (!login) throw new Error('boss-agent-login-required')
      this.assertCsrf(request, login, true)
      const principal = principalOf(login)
      // WS 是成员对话通道，活跃账号即可；逐帧授权在 assertNativeBinding 下游兜底。
      this.services.owners.assertActive(principal)
      const nonce = String(request.headers[HANDOFF_HEADER] ?? url.searchParams.get(HANDOFF_QUERY) ?? '')
      const consumed = this.storage.transaction(tx => this.consumeHandoff(tx, login, nonce))
      const binding: NativeStreamBinding = {
        loginSessionId: login.session_id,
        loginTokenHash: login.token_hash,
        principal,
        employeeSessionId: consumed.employee_session_id,
        harnessSessionId: consumed.harness_session_id,
        runtimeGeneration: consumed.runtime_generation,
        targetPanel: consumed.target_panel,
      }
      this.assertNativeBinding(binding, { type: 'open' })
      const rotated = await this.issueHandoff(login)
      await this.streams.handleUpgrade(request, socket, head, binding, rotated)
    } catch (error) {
      const code = errorCode(error)
      // 认证前/认证失败兜底：身份尚未解析，空 tenant/user 仅作审计载体，不代表真实角色。
      this.appendAudit({ tenantId: '', userId: '', role: 'admin' }, 'native.stream.upgrade', false, code)
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
    }
  }

  private assertNativeBinding(binding: NativeStreamBinding, frame: unknown): void {
    // 平台角色 admin/member 均可建 native 绑定（矩阵 §4 对话面双方可用）；
    // 绑定结构、targetPanel 与凭据齐备性仍逐项校验，角色枚举外的值一律拒绝。
    if (!binding.loginSessionId || !binding.loginTokenHash
      || (binding.principal.role !== 'admin' && binding.principal.role !== 'member')
      || binding.targetPanel !== HANDOFF_PANEL) {
      throw new Error('native-stream-binding-denied')
    }
    const login = this.storage.prepare<LoginSessionRow>(
      `SELECT * FROM boss_agent_owner_login_sessions
       WHERE session_id=? AND token_hash=? AND tenant_id=? AND user_id=?`,
    ).get(
      binding.loginSessionId, binding.loginTokenHash,
      binding.principal.tenantId, binding.principal.userId,
    )
    if (!login
      || (login.role !== 'admin' && login.role !== 'member')
      || Date.parse(login.expires_at) <= this.now().getTime()) {
      throw new Error('boss-agent-login-required')
    }
    const principal = principalOf(login)
    // 实时读库：禁用/强制改密/角色快照不一致全部 fail-closed，不限平台角色。
    this.services.owners.assertActive(principal)
    if (binding.runtimeGeneration !== this.services.runtime.metadata().runtimeGeneration) {
      throw new Error('runtime-generation-fenced')
    }
    const current = this.services.sessions.assertCurrentSession(principal, binding.employeeSessionId)
    if (current.harness_session_id !== binding.harnessSessionId) {
      throw new Error('native-session-ownership-denied')
    }
    if (!this.services.capabilities?.assertNativeMessageAuthorization) {
      throw new Error('native-stream-authorization-unavailable')
    }
    const input: NativeMessageAuthorizationInput = {
      loginSessionId: binding.loginSessionId,
      loginTokenHash: binding.loginTokenHash,
      employeeSessionId: binding.employeeSessionId,
      harnessSessionId: binding.harnessSessionId,
      runtimeGeneration: binding.runtimeGeneration,
      frame,
    }
    this.services.capabilities.assertNativeMessageAuthorization(principal, input)
  }

  private consumeHandoff(tx: Pick<BossAgentStorage, 'prepare'>, login: LoginSessionRow, nonce: string): HandoffRow {
    if (!nonce) throw new Error('owner-client-handoff-required')
    const row = tx.prepare<HandoffRow>(
      'SELECT * FROM boss_agent_owner_client_handoffs WHERE nonce_hash=?',
    ).get(hash(nonce))
    if (!row || row.tenant_id !== login.tenant_id || row.user_id !== login.user_id
      || row.login_session_id !== login.session_id) {
      throw new Error('owner-client-handoff-binding-denied')
    }
    if (row.used_at) throw new Error('owner-client-handoff-replayed')
    if (Date.parse(row.expires_at) <= this.now().getTime()) throw new Error('owner-client-handoff-expired')
    const current = this.services.sessions.assertCurrentSession(principalOf(login), row.employee_session_id, tx)
    if (current.harness_session_id !== row.harness_session_id
      || row.runtime_generation !== this.services.runtime.metadata().runtimeGeneration) {
      throw new Error('runtime-generation-fenced')
    }
    const changed = tx.prepare(
      'UPDATE boss_agent_owner_client_handoffs SET used_at=? WHERE nonce_hash=? AND used_at IS NULL',
    ).run(this.now().toISOString(), row.nonce_hash)
    if (changed.changes !== 1) throw new Error('owner-client-handoff-replayed')
    return row
  }

  private async issueHandoff(login: LoginSessionRow): Promise<{ nonce: string; expiresAt: string }> {
    const principal = principalOf(login)
    // handoff 是双方共用的会话升级凭据；活跃账号实时校验，角色不限制。
    this.services.owners.assertActive(principal)
    const mapping = await this.services.sessions.currentButlerSession(principal)
    const nonce = randomBytes(32).toString('base64url')
    const createdAt = this.now().toISOString()
    const expiresAt = new Date(this.now().getTime() + HANDOFF_TTL_MS).toISOString()
    this.storage.transaction((tx) => {
      // currentButlerSession 含多个 await：INSERT 前必须与禁用事务串行复核，
      // 同时确认发起 handoff 的登录会话仍存在（禁用/撤权会删除它）。
      this.services.owners.assertActive(principal, tx)
      const loginRow = tx.prepare<LoginSessionRow>(
        `SELECT * FROM boss_agent_owner_login_sessions
         WHERE session_id=? AND token_hash=? AND tenant_id=? AND user_id=?`,
      ).get(login.session_id, login.token_hash, principal.tenantId, principal.userId)
      if (!loginRow || Date.parse(loginRow.expires_at) <= this.now().getTime()) {
        throw new Error('boss-agent-login-required')
      }
      tx.prepare(
        `INSERT INTO boss_agent_owner_client_handoffs
          (nonce_hash,login_session_id,tenant_id,user_id,employee_session_id,harness_session_id,
           runtime_generation,target_panel,expires_at,used_at,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,NULL,?)`,
      ).run(
        hash(nonce), login.session_id, principal.tenantId, principal.userId,
        mapping.employeeSessionId, mapping.sessionId, this.services.runtime.metadata().runtimeGeneration,
        HANDOFF_PANEL, expiresAt, createdAt,
      )
    })
    return { nonce, expiresAt }
  }

  private reconcileRuntimeGeneration(): void {
    const current = this.services.runtime.metadata().runtimeGeneration
    this.streams.revoke({ runtimeGenerationNot: current }, 'runtime-generation-changed')
    this.closeSseConnections({ runtimeGenerationNot: current }, 'runtime-generation-changed')
  }

  private closeSseConnections(
    selector: {
      all?: boolean
      binding?: SseBinding
      loginSessionId?: string
      loginTokenHash?: string
      employeeSessionId?: string
      runtimeGeneration?: string
      runtimeGenerationNot?: string
      tenantId?: string
      userId?: string
    },
    reason: string,
  ): void {
    for (const connection of [...this.sseConnections]) {
      if (!selector.all && !this.sseMatches(connection, selector)) continue
      if (connection.closed) continue
      connection.closed = true
      try {
        this.appendAudit(connection.principal, 'native.sse.revoke', false, reason, {
          loginSessionId: connection.loginSessionId,
          employeeSessionId: connection.employeeSessionId,
          harnessSessionId: connection.harnessSessionId,
          runtimeGeneration: connection.runtimeGeneration,
          endpoint: '/plugins/events',
        })
      } finally {
        connection.buffer = ''
        connection.upstream.destroy()
        if (connection.response.headersSent && !connection.response.writableEnded) connection.response.end()
        this.sseConnections.delete(connection)
      }
    }
  }

  /**
   * TASK-OMU-05 §5.2 第二步：服务层事务提交后（状态写入+删会话+审计已落盘），
   * 按目标 principal 撤 SSE/WS，原因码区分禁用/改角色/重置密码。撤流失败只审计
   * 不改变返回值——库内会话行已删，旧 cookie 下一请求 authenticate() 即 401，
   * 权限即时生效不依赖断流成功（裁决②：断流失败不影响数据库状态，后续 fail-closed）。
   */
  private commitPrincipalRevocation<T>(
    actor: OwnerPrincipal,
    method: string,
    targetUserId: string,
    committed: T,
  ): T {
    const reasonCode = PRINCIPAL_REVOCATION.get(method)
    if (!reasonCode) throw new Error('owner-rpc-not-allowed')
    const selector = { tenantId: actor.tenantId, userId: targetUserId }
    try {
      this.streams.revoke(selector, reasonCode)
      this.closeSseConnections(selector, reasonCode)
    } catch (error) {
      this.appendAudit(actor, 'owner.principal.stream-revoke', false, errorCode(error), {
        reasonCode,
        targetUserId,
      })
    }
    return committed
  }

  private sseMatches(
    connection: SseBinding,
    selector: {
      all?: boolean
      binding?: SseBinding
      loginSessionId?: string
      loginTokenHash?: string
      employeeSessionId?: string
      runtimeGeneration?: string
      runtimeGenerationNot?: string
      tenantId?: string
      userId?: string
    },
  ): boolean {
    if (selector.binding) return connection === selector.binding
    let predicate = false
    if (selector.loginSessionId !== undefined) {
      predicate = true
      if (connection.loginSessionId !== selector.loginSessionId) return false
    }
    if (selector.loginTokenHash !== undefined) {
      predicate = true
      if (connection.loginTokenHash !== selector.loginTokenHash) return false
    }
    if (selector.employeeSessionId !== undefined) {
      predicate = true
      if (connection.employeeSessionId !== selector.employeeSessionId) return false
    }
    if (selector.runtimeGeneration !== undefined) {
      predicate = true
      if (connection.runtimeGeneration !== selector.runtimeGeneration) return false
    }
    if (selector.runtimeGenerationNot !== undefined) {
      predicate = true
      if (connection.runtimeGeneration === selector.runtimeGenerationNot) return false
    }
    if (selector.tenantId !== undefined) {
      predicate = true
      if (connection.principal.tenantId !== selector.tenantId) return false
    }
    if (selector.userId !== undefined) {
      predicate = true
      if (connection.principal.userId !== selector.userId) return false
    }
    return predicate
  }

  private async login(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const input = await bodyJson(request)
    const tenantId = input.tenantId === undefined || input.tenantId === '' ? this.defaultTenantId : input.tenantId
    if (typeof tenantId !== 'string' || typeof input.userId !== 'string') throw new Error('login-input-invalid')
    if (typeof input.password !== 'string' || !input.password) throw new Error('login-input-invalid')
    const authenticated = this.services.owners.login(tenantId, input.userId, input.password)
    const token = randomBytes(32).toString('base64url')
    const csrf = randomBytes(32).toString('base64url')
    const sessionId = randomUUID()
    const createdAt = this.now().toISOString()
    const expiresAt = new Date(this.now().getTime() + this.sessionTtlMs).toISOString()
    const login: LoginSessionRow = {
      token_hash: hash(token), session_id: sessionId, tenant_id: authenticated.principal.tenantId,
      // SEC-OMU-002：会话角色快照取库行真实角色，不硬编码 admin。
      user_id: authenticated.principal.userId, role: authenticated.principal.role,
      csrf_hash: hash(csrf), expires_at: expiresAt,
    }
    this.storage.prepare(
      `INSERT INTO boss_agent_owner_login_sessions
        (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(
      login.token_hash, login.session_id, login.tenant_id, login.user_id, login.role,
      login.csrf_hash, createdAt, login.expires_at,
    )
    const secure = this.secureCookie ? '; Secure' : ''
    const maxAge = Math.floor(this.sessionTtlMs / 1000)
    let handoff: { nonce: string; expiresAt: string } | undefined
    if (!authenticated.passwordChangeRequired) {
      try {
        handoff = await this.issueHandoff(login)
      } catch (error) {
        this.appendAudit(authenticated.principal, 'owner.client.handoff', false, errorCode(error))
      }
    }
    this.sendJson(response, 200, {
      ...authenticated.principal,
      csrf,
      passwordChangeRequired: authenticated.passwordChangeRequired,
      sessionId,
      ...handoff ? { handoff } : {},
    }, {
      'set-cookie': [
        `boss-agent-session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`,
        `boss-agent-csrf=${csrf}; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`,
      ],
    })
  }

  private async internalRuntimeRpc(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
  ): Promise<void> {
    if (!this.toolBridgeToken || !this.services.nativeTools) throw new Error('native-tool-bridge-disabled')
    const expected = Buffer.from(`Bearer ${this.toolBridgeToken}`)
    const actual = Buffer.from(String(request.headers.authorization ?? ''))
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new Error('native-tool-bridge-denied')
    }
    const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.startsWith('application/json')) throw new Error('json-content-type-required')
    if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new Error('origin-denied')
    }
    const body = await bodyJson(request)
    if (method === 'projection') {
      this.sendJson(response, 200, {
        result: { ok: true, value: this.services.nativeTools.projection(requiredString(body.sessionId, 'native-session-id-invalid')) },
      })
      return
    }
    // ADR-0009：技能正文解析（DSH 提供方 get 的服务端授权点）。
    if (method === 'skill-content') {
      this.sendJson(response, 200, { result: { ok: true, value: this.skillContentForAgent(body) } })
      return
    }
    if (method === 'data-capabilities') {
      const connectionId = body.connectionId === undefined ? undefined : requiredString(body.connectionId, 'connection-id-invalid')
      const query = body.query === undefined ? undefined : requiredString(body.query, 'validation-failed')
      const detail = body.detail === undefined ? undefined : requiredString(body.detail, 'validation-failed')
      this.sendJson(response, 200, {
        result: {
          ok: true,
          value: this.services.nativeTools.dataCapabilities(requiredString(body.sessionId, 'native-session-id-invalid'), {
            ...connectionId === undefined ? {} : { connectionId },
            ...query === undefined ? {} : { query },
            ...detail === undefined ? {} : { detail },
          }),
        },
      })
      return
    }
    if (method === 'data-analyze' || method === 'data-query') {
      const sessionId = requiredString(body.sessionId, 'native-session-id-invalid')
      const context = this.services.sessions.nativeRuntimeContext(sessionId)
      if (!context) throw new Error('session-ownership-denied')
      // service 最后一次 active 检查之后，Promise 采纳和本路由 await 恢复仍有窗口。
      // 复用进入调用时的原始 Principal；此处到 sendJson 不得再插入 await。
      const value = method === 'data-analyze'
        ? await this.services.nativeTools.analyze(body)
        : await this.services.nativeTools.query(body)
      this.services.owners.assertActive(context.principal)
      this.sendJson(response, 200, { result: { ok: true, value } })
      return
    }
    if (method === 'butler-status') {
      this.sendJson(response, 200, {
        result: { ok: true, value: this.services.nativeTools.butlerState(requiredString(body.sessionId, 'native-session-id-invalid')) },
      })
      return
    }
    if (method === 'butler-connection-draft') {
      this.sendJson(response, 200, { result: { ok: true, value: await this.services.nativeTools.createButlerConnectionDraft(body) } })
      return
    }
    if (method === 'butler-employee-draft') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.createButlerEmployeeDraft(body) } })
      return
    }
    if (method === 'butler-binding-draft') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.createButlerBindingDraft(body) } })
      return
    }
    if (method === 'data-scope-draft') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.draftDataScope(body) } })
      return
    }
    if (method === 'data-scope-publish') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.publishDataScope(body) } })
      return
    }
    if (method === 'data-scope-revoke') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.revokeDataScope(body) } })
      return
    }
    if (method === 'butler-task-assign') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.assignButlerTask(body) } })
      return
    }
    if (method === 'task-report') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.reportTaskProgress(body) } })
      return
    }
    // EIP P5：接入引导六工具（integration-flow 未装配时 native-tool-service 抛
    // integration-flow-disabled，与既有错误面同形）
    if (method === 'integration-propose-connection') {
      this.sendJson(response, 200, { result: { ok: true, value: await this.services.nativeTools.integrationProposeConnection(body) } })
      return
    }
    if (method === 'integration-test-connection') {
      this.sendJson(response, 200, { result: { ok: true, value: await this.services.nativeTools.integrationTestConnection(body) } })
      return
    }
    if (method === 'integration-discover-schema') {
      this.sendJson(response, 200, { result: { ok: true, value: await this.services.nativeTools.integrationDiscoverSchema(body) } })
      return
    }
    if (method === 'integration-propose-mapping') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.integrationProposeMapping(body) } })
      return
    }
    if (method === 'integration-checkup') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.integrationCheckup(body) } })
      return
    }
    if (method === 'integration-publish-ontology') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.integrationPublishOntology(body) } })
      return
    }
    if (method === 'integration-publish-capabilities') {
      this.sendJson(response, 200, { result: { ok: true, value: this.services.nativeTools.integrationPublishCapabilities(body) } })
      return
    }
    // W5.3 路线 A：知识四件。身份与 13 件 native 工具同一可信 Turn 链——
    // sessionId 反查 harness 会话行派生 tenant/subject（六步谓词的
    // assertCurrentSession 已在 sessions.nativeRuntimeContext 内执行）；
    // permission 只服务端派生，请求体无身份输入面。适配器未装配即拒绝。
    if (method === 'knowledge-search') {
      this.sendJson(response, 200, {
        result: { ok: true, value: await this.knowledgeRuntime().search({
          ...this.knowledgeRuntimeIdentity(body),
          query: requiredString(body.query, 'kb-query-invalid'),
          ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
          ...(typeof body.spaceId === 'string' && body.spaceId.length > 0 ? { spaceId: body.spaceId } : {}),
        }) },
      })
      return
    }
    if (method === 'knowledge-get-document') {
      this.sendJson(response, 200, {
        result: { ok: true, value: await this.knowledgeRuntime().getDocument({
          ...this.knowledgeRuntimeIdentity(body),
          documentId: requiredString(body.documentId, 'kb-not-found'),
        }) },
      })
      return
    }
    if (method === 'knowledge-ingest-document') {
      this.sendJson(response, 200, {
        result: { ok: true, value: await this.knowledgeRuntime().ingestDocument({
          ...this.knowledgeRuntimeIdentity(body),
          title: requiredString(body.title, 'kb-title-invalid'),
          text: requiredString(body.text, 'kb-file-missing'),
          ...(typeof body.source === 'string' && body.source.length > 0 ? { source: body.source } : {}),
          ...(typeof body.spaceId === 'string' && body.spaceId.length > 0 ? { spaceId: body.spaceId } : {}),
        }) },
      })
      return
    }
    if (method === 'knowledge-retry-job') {
      this.sendJson(response, 200, {
        result: { ok: true, value: await this.knowledgeRuntime().retryJob({
          ...this.knowledgeRuntimeIdentity(body),
          documentId: requiredString(body.documentId, 'kb-not-found'),
        }) },
      })
      return
    }
    // K2-EVAL-02 任务 5 S3：Answer Review 治理审计（host-runtime turn-stopping
    // 复核留痕）。只落结构化摘要（outcome/dimensions/计数），入参白名单字段化
    // ——问题与 chunk 全文不进审计（§7 红线）。dimensions/evidenceDigest 以
    // 紧凑字符串落审计（S4 补齐 §7 字段），answer_review_degraded 为独立布尔
    // （§6 升级条目，不靠 reason 文本承载）。
    if (method === 'answer-review-audit') {
      // 身份服务端派生（sessionId 反查 harness 会话行，与知识四件同谓词）；
      // 派生失败即拒绝（fail-closed，审计行不带未验证身份）。
      const identity = this.knowledgeRuntimeIdentity(body)
      this.appendAudit({ tenantId: identity.tenant, userId: identity.subject, role: identity.role },
        'answer.review', true, null, {
          event: String(body.outcome ?? ''),
          reason: typeof body.reason === 'string' ? body.reason.slice(0, 128) : undefined,
          method: `turn:${String(body.turn ?? '')}`,
          harnessSessionId: String(body.sessionId ?? ''),
          steerRounds: typeof body.steerRounds === 'number' ? body.steerRounds : undefined,
          fallbackApplied: body.fallbackApplied === true ? true : undefined,
          answerReviewDegraded: body.degraded === true ? true : undefined,
          dimensions: typeof body.dimensions === 'string' ? body.dimensions.slice(0, 128) : undefined,
          evidenceDigest: typeof body.evidenceDigest === 'string' ? body.evidenceDigest.slice(0, 64) : undefined,
          fidelityViolation: typeof body.fidelityViolation === 'string' ? body.fidelityViolation.slice(0, 32) : undefined,
        })
      this.sendJson(response, 200, { result: { ok: true, value: { ok: true } } })
      return
    }
    throw new Error('native-tool-method-denied')
  }

  private knowledgeRuntime(): KnowledgeRuntimeService {
    if (!this.services.knowledgeRuntime) throw new Error('knowledge-runtime-not-configured')
    return this.services.knowledgeRuntime
  }

  private skillService(): SkillService {
    if (!this.services.skills) throw new Error('skills-not-configured')
    return this.services.skills
  }

  /**
   * `skill/install` 的目录边界（ADR-0009 §4 路径穿越拒绝）。
   * 只接受配置导入根下的相对路径：不接受绝对路径、`..` 段或越界结果，
   * 避免把「导入技能」变成任意目录读取原语。未配置导入根即拒绝。
   */
  private resolveSkillImportDir(directory: string): string {
    const root = this.skillImportRoot
    if (!root) throw new Error('skill-import-disabled')
    if (
      directory.length === 0 || directory.length > 256
      || directory.split('/').some((segment) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(segment))
    ) {
      throw new Error('skill-directory-invalid')
    }
    const base = resolvePath(root)
    const target = resolvePath(base, directory)
    if (target !== base && !target.startsWith(`${base}/`)) throw new Error('skill-directory-invalid')
    return target
  }

  /**
   * 三类来源共用同一安装校验与审计链。来源物化的临时目录在安装结束后清理；
   * 本地白名单目录返回空 cleanup，不会删除管理员提供的包。
   */
  private installSkillPackage(
    principal: OwnerPrincipal,
    request: SkillImportRequest,
    previewDigest: string | undefined,
    auditAction: string,
    activate: boolean,
  ): InstalledSkill & { sourceKind: SkillImportRequest['sourceKind']; idempotentReplay: boolean } {
    const materialized = previewDigest === undefined
      ? this.skillImporter.materializeForInstall(request)
      : this.skillImporter.installDirectory(request, previewDigest)
    try {
      const inventory = this.skillImporter.describeForInstall(materialized, request)
      const result = this.skillService().install({
        tenantId: principal.tenantId,
        sourceDir: materialized.directory,
        source: 'imported',
        installedBy: principal.userId,
        capabilities: OWNER_TENANT_CAPABILITIES,
        activate,
      })
      this.appendAudit(principal, auditAction, true, null, {
        ...skillAuditContext(result), sourceKind: request.sourceKind,
        ...inventory.securityScan ? {
          securityScanPolicy: inventory.securityScan.policy,
          securityScanMaxSeverity: inventory.securityScan.maxSeverity,
          securityScanFindingsCount: inventory.securityScan.findingsCount,
        } : {},
      })
      return { ...result, sourceKind: request.sourceKind, idempotentReplay: !result.installed }
    } finally {
      materialized.cleanup()
    }
  }

  /**
   * 提供方 get() 的服务端授权点（ADR-0009 §2.3 有效可见性）：
   * 员工定义声明该 name + 员工开关 active=1 + 租户激活且启用 + 包哈希校验通过。
   * 任一不满足返回 `{ available: false }`——模型看到「技能不可用」，
   * 不返回半份内容，也不把授权细节透成可枚举的差异。
   */
  private skillContentForAgent(
    body: Record<string, unknown>,
  ): { available: boolean; content?: string; skillId?: string; version?: string } {
    const skills = this.skillService()
    const sessionId = requiredString(body.sessionId, 'native-session-id-invalid')
    const name = requiredString(body.name, 'skill-name-invalid')
    const context = this.services.sessions.nativeRuntimeContext(sessionId)
    if (!context?.projection) return { available: false }
    const projection = context.projection
    const tenantId = context.principal.tenantId
    if (projection.tenantId !== tenantId) return { available: false }
    const row = this.storage.prepare<{ status: string; snapshot_json: string }>(
      `SELECT definition.status, projection.snapshot_json
       FROM boss_agent_owner_employee_projections projection
       JOIN boss_agent_owner_employee_definitions definition
         ON definition.tenant_id=projection.tenant_id
        AND definition.employee_id=projection.employee_definition_id
        AND definition.version=projection.employee_definition_version
       WHERE projection.tenant_id=? AND projection.employee_definition_id=?
         AND projection.employee_definition_version=?`,
    ).get(tenantId, projection.employeeDefinitionId, projection.employeeDefinitionVersion)
    if (!row || row.status !== 'published') return { available: false }
    let declared: unknown
    try {
      declared = (JSON.parse(row.snapshot_json) as { skills?: unknown }).skills
    } catch {
      return { available: false }
    }
    if (!Array.isArray(declared) || !declared.includes(name)) return { available: false }
    const toggle = this.storage.prepare<{ active: number }>(
      'SELECT active FROM boss_agent_owner_skill_switches WHERE tenant_id=? AND employee_id=? AND skill=?',
    ).get(tenantId, projection.employeeDefinitionId, name)
    if (toggle?.active !== 1) return { available: false }
    skills.seedBuiltin(tenantId)
    const resolved = skills.activeContent(tenantId, name)
    if (!resolved) return { available: false }
    return {
      available: true, content: resolved.body, skillId: resolved.skillId, version: resolved.version,
    }
  }

  /** W5.3 委托权限（每次调用服务端现算）：
   * `有效权限 = 专家已授予权限 ∩ 登录用户有效权限 ∩ 同租户`。
   * subject 恒为 harness 会话属主（Owner 登录用户），请求体无身份输入面；
   * 任一来源缺失/异常即 fail-closed（空权限 + 空交集）。 */
  private knowledgeRuntimeIdentity(body: Record<string, unknown>): {
    tenant: string
    subject: string
    role: OwnerRole
    permissions: readonly string[]
    invokerSubject: string
    expertInstanceId: string
  } {
    const context = this.services.sessions.nativeRuntimeContext(
      requiredString(body.sessionId, 'native-session-id-invalid'),
    )
    if (!context) throw new Error('session-ownership-denied')
    const empty = {
      tenant: context.principal.tenantId,
      subject: context.principal.userId,
      // 角色来自 nativeContext 实时库派生（requireActivePrincipal），审计不得硬编码。
      role: context.principal.role,
      permissions: Object.freeze([] as string[]),
      invokerSubject: context.principal.userId,
      expertInstanceId: context.employeeSessionId,
    }
    const scoped = context.projection
    if (!scoped || scoped.tenantId !== context.principal.tenantId
      || scoped.userId !== context.principal.userId) return empty
    // 权限取当前会话绑定的「已发布投影快照」，而不是按 ID 再读一次最新定义：
    // 撤权/换版对下一次调用即时生效，也避免会话仍跑旧版时权限被新草案抬升。
    const projectionRow = this.storage.prepare<{ status: string; snapshot_json: string }>(
      `SELECT definition.status, projection.snapshot_json
       FROM boss_agent_owner_employee_projections projection
       JOIN boss_agent_owner_employee_definitions definition
         ON definition.tenant_id=projection.tenant_id
        AND definition.employee_id=projection.employee_definition_id
        AND definition.version=projection.employee_definition_version
       WHERE projection.tenant_id=? AND projection.employee_definition_id=?
         AND projection.employee_definition_version=?`,
    ).get(
      scoped.tenantId, scoped.employeeDefinitionId, scoped.employeeDefinitionVersion,
    )
    if (!projectionRow || projectionRow.status !== 'published') return empty
    let snapshot: unknown
    try {
      snapshot = JSON.parse(projectionRow.snapshot_json)
    } catch {
      return empty
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return empty
    const record = snapshot as { tools?: unknown; scopes?: unknown }
    const tools = new Set(Array.isArray(record.tools) ? record.tools.filter((value): value is string => typeof value === 'string') : [])
    const scopes = new Set(Array.isArray(record.scopes) ? record.scopes.filter((value): value is string => typeof value === 'string') : [])
    // 员工定义里知识授权以 scopes 为权限面（host-runtime toolAllowed 同口径，
    // migration 0044 把 knowledge.search/read 同时写进 tools/scopes 两列）；
    // tools 列兼容历史 BOSS_AGENT_TOOL 名写法。只认显式授予，不因工具注册自动提权。
    const granted = new Set([...tools, ...scopes])
    const expert = new Set<string>()
    if (granted.has('knowledge.search') || granted.has(BOSS_AGENT_TOOL.searchKnowledge)) expert.add('knowledge:search')
    if (granted.has('knowledge.read') || granted.has(BOSS_AGENT_TOOL.getKnowledgeDocument)) expert.add('knowledge:read')
    if (granted.has('knowledge.ingest') || granted.has(BOSS_AGENT_TOOL.ingestKnowledgeDocument)) expert.add('knowledge:ingest')
    if (granted.has('knowledge.retry') || granted.has(BOSS_AGENT_TOOL.retryKnowledgeJob)) expert.add('knowledge:ingest')
    const user = new Set(W5_3_LOGIN_USER_KNOWLEDGE_PERMISSIONS)
    const permissions = Object.freeze([...expert].filter(permission => user.has(permission)))
    // 委托锚点审计：连接服务端派生身份与真实治理决策，失败即 fail-closed。
    // 紧凑字段只落 invoker/expert 锚点，不落 query/text/document 原文。
    this.appendDelegationAudit(scoped, empty, permissions, body)
    return { ...empty, permissions }
  }

  /** W5.3 委托锚点：与知识域审计同库同管线，独立于能力适配器的授权审计。 */
  private appendDelegationAudit(
    scoped: { tenantId: string; userId: string; employeeDefinitionId: string; employeeDefinitionVersion: number },
    identity: { tenant: string; subject: string; invokerSubject: string; expertInstanceId: string },
    permissions: readonly string[],
    body: Record<string, unknown>,
  ): void {
    const callId = `native-delegation-${randomUUID()}`
    this.audit.append(this.storage, {
      kind: 'AUTHORIZED',
      subject: identity.subject,
      tenant: identity.tenant,
      toolName: 'knowledge.delegation.decision',
      callId,
      rootCallId: callId,
      sessionId: null,
      denyCode: null,
      message: `expert:${scoped.employeeDefinitionId}@${scoped.employeeDefinitionVersion}`,
      arguments: {
        invokerSubject: identity.invokerSubject,
        expertInstanceId: identity.expertInstanceId,
        effectivePermissions: [...permissions].join(','),
        turn: typeof body.turn === 'number' ? body.turn : null,
        callId: typeof body.callId === 'string' ? body.callId.slice(0, 128) : null,
      },
      snapshotAllowlist: {
        'knowledge.delegation.decision': [
          'invokerSubject', 'expertInstanceId', 'effectivePermissions', 'turn', 'callId',
        ],
      },
    })
  }

  /**
   * v2.1 提交 1：会话桥签发（§0.3 签发边界）。
   * claims 全服务端派生（sub/tenant/lsid 来自登录会话行；permissions 固定常量
   * 表）；签发失败 fail-closed（bridge 未配置/任何异常 → 拒绝，绝不退化宽权限）。
   * 本方法在 dispatchOwner 的 knowledge/ticket case 内被既有 ownerRpc 链调用
   * （cookie 认证 + 矩阵闸 assertActive + CSRF 恒查已在上游完成）。
   */
  private issueKnowledgeTicket(login: LoginSessionRow): KnowledgeTicket {
    if (!this.knowledgeBridge) throw new Error('knowledge-session-bridge-not-configured')
    const principal = principalOf(login)
    // 知识检索双方可用（矩阵 §4）：活跃账号即可，subject 全服务端派生。
    this.services.owners.assertActive(principal)
    return signKnowledgeBridgeToken(this.knowledgeBridge, {
      subject: principal.userId,
      tenant: principal.tenantId,
      lsid: login.session_id,
      now: this.now(),
    })
  }

  private logout(request: IncomingMessage, response: ServerResponse, login: LoginSessionRow): void {
    this.storage.prepare('DELETE FROM boss_agent_owner_login_sessions WHERE token_hash=?').run(login.token_hash)
    this.streams.revoke({ loginSessionId: login.session_id, loginTokenHash: login.token_hash }, 'owner-logout')
    this.closeSseConnections({ loginSessionId: login.session_id }, 'owner-logout')
    this.appendAudit(principalOf(login), 'owner.logout', true, null)
    const secure = this.secureCookie ? '; Secure' : ''
    this.sendJson(response, 200, { loggedOut: true }, {
      'set-cookie': [
        `boss-agent-session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
        `boss-agent-csrf=; SameSite=Strict; Path=/; Max-Age=0${secure}`,
      ],
    })
    void request
  }

  private async ownerRpc(
    request: IncomingMessage,
    response: ServerResponse,
    login: LoginSessionRow,
    method: string,
  ): Promise<void> {
    const principal = principalOf(login)
    let handoff: { nonce: string; expiresAt: string } | undefined
    try {
      this.assertCsrf(request, login)
      const body = await bodyJson(request)
      const args = argsOf(body)
      const value = await this.dispatchOwner(login, method, args)
      if (method === 'password/change' || method === 'butler/session' || method === 'butler/enter') {
        handoff = await this.issueHandoff(login)
      }
      this.assertRpcAuthorized(principal, method)
      this.appendAudit(principal, `owner.rpc.${method}`, true, null)
      this.sendJson(response, 200, {
        result: { ok: true, value },
        ...handoff ? { handoff } : {},
      })
    } catch (error) {
      const code = errorCode(error)
      // 兜底码 owner-request-failed 会把真实原因（中文校验话术）挡在 code 之外；
      // 客户端能看到 message，但服务端审计此前只剩一个笼统码——排查发布失败时
      // 无据可查。这里把原文前 120 字落进审计 reason（不改对外 code 口径）。
      const detail = error instanceof Error && error.message !== code ? error.message.slice(0, 120) : undefined
      this.appendAudit(principal, `owner.rpc.${method}`, false, code, detail === undefined ? {} : { reason: detail })
      throw error
    }
  }

  private assertRpcAuthorized(principal: OwnerPrincipal, method: string): void {
    if (method === 'password/change') {
      this.services.owners.assertActive(principal)
    } else if (MEMBER_RPC_ALLOWED.has(method)) {
      this.services.owners.assertActive(principal)
    } else if (ADMIN_ONLY_RPC.has(method)) {
      this.services.owners.assertAdmin(principal)
    } else {
      throw new Error('owner-rpc-not-allowed')
    }
  }

  private async dispatchOwner(
    login: LoginSessionRow,
    method: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const principal = principalOf(login)
    if (method === 'password/change') {
      const result = this.services.owners.changePassword(
        principal.tenantId, principal.userId,
        requiredString(args.currentPassword, 'password-invalid'),
        requiredString(args.nextPassword, 'password-invalid'),
      )
      if (principal.tenantId === 'tenant-local' && principal.userId === 'owner') this.showInitialLogin = false
      this.storage.prepare(
        'DELETE FROM boss_agent_owner_login_sessions WHERE tenant_id=? AND user_id=? AND token_hash<>?',
      ).run(principal.tenantId, principal.userId, login.token_hash)
      this.streams.revoke({ tenantId: principal.tenantId, userId: principal.userId }, 'owner-password-changed')
      this.closeSseConnections({ tenantId: principal.tenantId, userId: principal.userId }, 'owner-password-changed')
      try {
        await this.services.sessions.ensureButlerSession(principal)
      } catch {
        this.appendAudit(principal, 'owner.butler.session.auto', false, 'harness-runtime-unavailable')
      }
      return result
    }
    // SEC-OMU-001 矩阵闸（单一事实源见文件顶部 MEMBER_RPC_ALLOWED/ADMIN_ONLY_RPC）：
    // member 方法过 assertActive，admin 方法过 assertAdmin，未登记默认拒绝。
    // 两断言都实时读库（SEC-OMU-002），禁用/强制改密/快照不一致统一 fail-closed。
    this.assertRpcAuthorized(principal, method)
    const actor = actorOf(login)
    switch (method) {
      case 'connection/list': return this.services.owners.listConnections(principal)
      case 'connection/create': return this.services.connections.createConnection(principal, args as never)
      case 'connection/test': return this.services.connections.testConnection(principal, args as never)
      case 'connection/summary': return this.services.connections.generateConnectionSummary(principal, {
        connectionId: requiredString(args.connectionId, 'connection-id-invalid'),
        force: args.force === true,
      })
      case 'connection/rotate': return this.services.connections.rotateCredential(principal, args as never)
      case 'connection/revoke': return this.services.connections.revokeCredential(
        principal, requiredString(args.connectionId, 'connection-id-invalid'),
      )
      case 'connection/enable': return this.services.owners.enableConnection(principal, { ...args, actor } as never)
      case 'connection/disable': return this.services.owners.disableConnection(principal, requiredString(args.connectionId, 'connection-id-invalid'))
      /** 连接级本体判定门槛（minSampleRows 1..20）：调低让演示/小数据量库
       *  的关系不再全部停在「样本不足」。治理推进 → 确认卡消费后更新配置。 */
      case 'connection/rate-thresholds': return this.services.owners.setConnectionRateThresholds(principal, {
        connectionId: requiredString(args.connectionId, 'connection-id-invalid'),
        minSampleRows: Number(args.minSampleRows),
        confirmationId: requiredString(args.confirmationId, 'confirmation-id-invalid'),
        nonce: requiredString(args.nonce, 'confirmation-nonce-invalid'),
        actor,
        idempotencyKey: requiredString(args.idempotencyKey, 'idempotency-key-invalid'),
      })
      // 删除连接（重置测试现场）：本体被其它连接引用时拒绝；仍绑定已发布专家时
      // 由前端确认级联（cascade）后自动解绑，见 OwnerService.deleteConnection。
      case 'connection/delete': return this.services.connections.deleteConnection(
        principal, requiredString(args.connectionId, 'connection-id-invalid'),
        { cascade: args.cascade === true },
      )
      case 'employee/list': return this.services.owners.listEmployees(principal)
      case 'principal/list': return this.services.owners.listPrincipals(principal)
      // TASK-OMU-05：principal 生命周期 6 件（设计 §3/§5）。入参在网关先做白名单
      // 收敛（伪造身份剥离：只取 userId/displayName/role，其余字段根本不进服务层）；
      // 服务层同事务完成状态写入+删会话+审计，网关在提交后撤 SSE/WS（§5.2 三原因码）。
      case 'principal/create': {
        const role = args.role === 'admin' || args.role === 'member' ? args.role : null
        if (role === null) throw new Error('role-invalid')
        const displayName = args.displayName === undefined || args.displayName === null
          ? undefined
          : requiredString(args.displayName, 'display-name-invalid')
        return this.services.owners.createPrincipal(principal, {
          userId: requiredString(args.userId, 'user-invalid'),
          displayName,
          role,
        })
      }
      case 'principal/disable': {
        const targetUserId = requiredString(args.userId, 'user-invalid')
        return this.commitPrincipalRevocation(
          principal, 'principal/disable', targetUserId,
          this.services.owners.disablePrincipal(principal, targetUserId),
        )
      }
      case 'principal/enable':
        return this.services.owners.enablePrincipal(
          principal, requiredString(args.userId, 'user-invalid'),
        )
      case 'principal/unlock':
        return this.services.owners.unlockPrincipal(
          principal, requiredString(args.userId, 'user-invalid'),
        )
      case 'principal/reset-password': {
        const targetUserId = requiredString(args.userId, 'user-invalid')
        return this.commitPrincipalRevocation(
          principal, 'principal/reset-password', targetUserId,
          this.services.owners.resetPrincipalPassword(principal, targetUserId),
        )
      }
      case 'principal/change-role': {
        const role = args.role === 'admin' || args.role === 'member' ? args.role : null
        if (role === null) throw new Error('role-invalid')
        const targetUserId = requiredString(args.userId, 'user-invalid')
        return this.commitPrincipalRevocation(
          principal, 'principal/change-role', targetUserId,
          this.services.owners.changePrincipalRole(principal, targetUserId, role),
        )
      }
      case 'employee/create': return this.services.owners.createEmployee(principal, args as never)
      case 'employee/update': return this.services.owners.updateEmployee(principal, args as never)
      case 'employee/publish': return this.services.owners.publishEmployee(principal, { ...args, actor } as never)
      case 'employee/bind': return this.services.owners.bindEmployeeConnection(principal, { ...args, actor } as never)
      case 'employee/project': return this.services.sessions.projectEmployee(principal, args as never)
      case 'butler/enter': return this.services.owners.enterButler(principal)
      case 'butler/session': return this.services.sessions.currentButlerSession(principal)
      case 'butler/state': return this.services.owners.getButlerState(principal)
      case 'butler/draft/create': return this.services.owners.createButlerDraft(principal, args as never)
      case 'butler/draft/decide': return this.services.owners.decideButlerDraft(
        principal, actor,
        {
          draftId: requiredString(args.draftId, 'butler-draft-id-invalid'),
          approved: args.approved === true,
        },
      )
      case 'session/create': {
        // R3 R-1 收口：owner 平面与 native 平面（本文件 session/create 专项分支）
        // 同口径做入参形状白名单，只透传四个已知键。嵌套 request.workspaceId
        // 走私、tenant/user/principal 等伪造身份键与任何未知键在此被丢弃，
        // 结构性关闭 argsOf 原样透传面（复审 R-4）。workspaceId 归属谓词在
        // 适配器 createSession 入口单一卡口执行，两平面同判据。
        const sessionInput: {
          employeeDefinitionId?: string
          employeeDefinitionVersion?: number
          workspaceId?: string
          sessionId?: string
          reuseBlank?: boolean
        } = {}
        if (typeof args.employeeDefinitionId === 'string') {
          sessionInput.employeeDefinitionId = args.employeeDefinitionId
        }
        if (Number.isSafeInteger(args.employeeDefinitionVersion)) {
          sessionInput.employeeDefinitionVersion = args.employeeDefinitionVersion as number
        }
        if (typeof args.workspaceId === 'string') sessionInput.workspaceId = args.workspaceId
        if (typeof args.sessionId === 'string') sessionInput.sessionId = args.sessionId
        if (args.reuseBlank === true) sessionInput.reuseBlank = true
        return this.services.sessions.createSession(principal, sessionInput)
      }
      case 'session/list': return this.services.sessions.listSessions(principal)
      /** 已归档会话清单（恢复入口）：本地归档标记 + 原生目录补标题。 */
      case 'session/archived': {
        const rows = this.services.sessions.listArchivedSessions(principal)
        const upstream = await this.services.runtime.rawRpc('/api/session/list', {
          type: 'client-request',
          rpcId: `owner-session-archived-${Math.random().toString(36).slice(2, 10)}`,
          method: 'session/list',
          payload: { args: { _request: {} } },
        }, () => this.services.owners.assertActive(principal))
        // rawRpc 响应 await 恢复后，禁用可能已经提交；解析标题和返回归档元数据前再验。
        this.services.owners.assertActive(principal)
        const titles = new Map<string, { title?: string | null; updatedAt?: number }>()
        if (upstream.status === 200) {
          try {
            const parsed = JSON.parse(upstream.body.toString('utf8')) as {
              result?: { ok?: boolean; value?: { items?: readonly { sessionId?: string; title?: unknown; updatedAt?: unknown }[] } }
            }
            if (parsed.result?.ok === true && parsed.result.value) {
              for (const item of parsed.result.value.items ?? []) {
                if (typeof item.sessionId === 'string') {
                  titles.set(item.sessionId, {
                    title: sessionTitleOf(item),
                    ...(typeof item.updatedAt === 'number' ? { updatedAt: item.updatedAt } : {}),
                  })
                }
              }
            }
          } catch { /* 标题补齐失败不阻塞清单：恢复仍可用 */ }
        }
        return rows.map((row) => ({
          ...row,
          ...(titles.get(row.sessionId) ?? { title: null }),
        }))
      }
      /** Owner 总览「接入中系统」指标：本租户未完结的接入流程（每连接一条）。 */
      case 'integration/flows': {
        if (!this.services.integrationFlow) return []
        return this.services.integrationFlow.activeFlows(principal)
      }
      /** 设置页身份卡 + 修改用户名（0033 display_name；user_id 不可变）。 */
      case 'profile/me': return this.services.owners.profile(principal)
      case 'profile/rename': return this.services.owners.renameDisplay(
        principal,
        requiredString(args.displayName, 'display-name-invalid'),
      )
      /** Titles for the Owner sidebar (mockup: 会话标题来自首次讨论主题). The
       * native catalog passes through the same ownership filter as
       * session/list (see the nativeRpc path); no extra fields are exposed. */
      case 'session/catalog': {
        const upstream = await this.services.runtime.rawRpc('/api/session/list', {
          type: 'client-request',
          rpcId: `owner-session-catalog-${Math.random().toString(36).slice(2, 10)}`,
          method: 'session/list',
          payload: { args: { _request: {} } },
        }, () => this.services.owners.assertActive(principal))
        if (upstream.status !== 200) throw new Error('harness-rpc-denied')
        const parsed = JSON.parse(upstream.body.toString('utf8')) as {
          result?: { ok?: boolean; value?: unknown }
        }
        if (parsed.result?.ok !== true) throw new Error('harness-rpc-response-invalid')
        const owned = new Set(this.services.sessions.ownedHarnessSessionIds(principal))
        const value = filterNativeValue('session/list', parsed.result.value, owned)
        const items = (value as { items?: readonly unknown[] }).items ?? []
        return {
          items: items.map((item) => {
            const row = item as { sessionId?: string; updatedAt?: unknown }
            return {
              sessionId: row.sessionId,
              title: sessionTitleOf(item),
              ...(typeof row.updatedAt === 'number' ? { updatedAt: row.updatedAt } : {}),
            }
          }),
        }
      }
      case 'session/resume': return this.services.sessions.resumeSession(principal, sessionIdOf(args))
      case 'session/reconcile': return this.services.sessions.reconcileSession(
        principal, requiredString(args.employeeSessionId ?? args.sessionId, 'employee-session-id-invalid'),
      )
      case 'session/upgrade': return this.services.sessions.upgradeSession(
        principal, requiredString(args.employeeSessionId ?? args.sessionId, 'employee-session-id-invalid'),
      )
      case 'confirmation/request': {
        // 生成发布确认卡前自动补正识别格式：Owner 不用知道“映射草案”这层概念。
        const input = args as { action?: unknown; resourceId?: unknown }
        if (input.action === 'ontology.publish' && typeof input.resourceId === 'string') {
          this.services.integrationFlow?.reintegrateDraft(principal, input.resourceId)
          this.services.integrationFlow?.assertOntologyPublishReady(principal, input.resourceId)
        }
        return this.services.owners.requestConfirmation(principal, actor, args as never)
      }
      case 'confirmation/approve': return this.services.owners.approveConfirmation(
        principal, actor,
        requiredString(args.confirmationId, 'confirmation-id-invalid'),
        requiredString(args.nonce, 'confirmation-nonce-invalid'),
      )
      case 'confirmation/revoke': return this.services.owners.revokeConfirmation(
        principal, actor, requiredString(args.confirmationId, 'confirmation-id-invalid'),
      )
      case 'confirmation/pending': return this.services.owners.listPendingConfirmationCards(principal)
      case 'confirmation/nonce': return this.services.owners.confirmationNonce(
        principal, actor, requiredString(args.confirmationId, 'confirmation-id-invalid'),
      )
      case 'plugin/list': return this.pluginService().list(principal, args)
      case 'plugin/inspect': return this.pluginService().inspect(principal, args)
      case 'plugin/install': return this.pluginService().install(principal, actor, args)
      case 'plugin/install-status': return this.pluginService().installStatus(principal, args)
      case 'plugin/set-enabled': return this.pluginService().setEnabled(
        principal, actor, args.enabled === true, args,
      )
      case 'plugin/remove': return this.pluginService().remove(principal, actor, args)
      case 'plugin/grants': return this.pluginDataGateway().grants(principal, args)
      case 'plugin/data-access': return await this.pluginDataGateway().dataAccess(principal, actor, args)
      /** 草案审阅面板：Owner 改过草案（排除实体/改业务名/换关系目标）后回写。
       *  只覆盖草案 JSON、不推进流程——发布仍走同一张确认卡，编辑不新增状态。 */
      case 'integration/save-draft': {
        if (!this.services.integrationFlow) throw new Error('integration-flow-disabled')
        const draft = args.draft
        if (typeof draft !== 'object' || draft === null || Array.isArray(draft)) {
          throw new Error('mapping-draft-required')
        }
        const result = this.services.integrationFlow.saveDraftFromPanel(principal, {
          connectionId: requiredString(args.connectionId, 'connection-id-invalid'),
          draft: draft as Record<string, unknown>,
        })
        this.appendAudit(principal, 'integration.save-draft', true, null, {})
        return result
      }
      /** Owner 面板的「重新识别表和字段」：从当前草案与结构快照重建识别结果，
       *  不推进流程、不发布；只改草案 JSON。 */
      case 'integration/reidentify': {
        if (!this.services.integrationFlow) throw new Error('integration-flow-disabled')
        return this.services.integrationFlow.reintegrateDraft(
          principal, requiredString(args.connectionId, 'connection-id-invalid'),
        )
      }
      /** 发布预演（只读）：同一套探针与判定，逐条返回「可发布/待确认/被拒/未验证」。
       *  不消费确认卡、不写任何对象——Owner 据此决定先改什么再发布。 */
      case 'integration/preview-ontology': {
        if (!this.services.integrationFlow) throw new Error('integration-flow-disabled')
        return this.services.integrationFlow.previewOntologyFromDraft(principal, {
          connectionId: requiredString(args.connectionId, 'connection-id-invalid'),
        })
      }
      /** 接入体检（批次 3b）：聚合只读诊断——连接/流程/结构/映射四层，
       *  全部读既有事实，不外呼数据面。Boss Agent 接入卡住时引用。 */
      case 'integration/checkup': {
        if (!this.services.integrationFlow) throw new Error('integration-flow-disabled')
        return this.services.integrationFlow.checkup(principal, requiredString(args.connectionId, 'connection-id-invalid'))
      }
      /** EIP P5 面板链：Owner 消费 ontology.publish 确认卡并发布候选本体。 */
      case 'integration/publish-ontology': {
        if (!this.services.integrationFlow) throw new Error('integration-flow-disabled')
        return this.services.integrationFlow.publishOntologyFromDraft(principal, {
          connectionId: requiredString(args.connectionId, 'connection-id-invalid'),
          actor,
          confirmationId: requiredString(args.confirmationId, 'confirmation-id-invalid'),
          nonce: requiredString(args.nonce, 'confirmation-nonce-invalid'),
          confirmedBy: requiredString(args.confirmedBy, 'confirmation-actor-required'),
        })
      }
      case 'capability/issue': return this.services.sessions.issueCapabilityTicket(principal, args as never)
      case 'capability/authorize': return this.services.sessions.authorizeCapabilityTicket(principal, args as never)
      case 'business/recovery': return this.services.sessions.recoverBusinessTasks(
        principal, requiredString(args.employeeSessionId, 'employee-session-id-invalid'),
      )
      case 'analysis/execute': {
        if (!this.services.analysis) throw new Error('owner-analysis-not-configured')
        return this.services.analysis.execute(principal, args as never)
      }
      case 'authorization/grant': {
        if (!this.services.capabilities) throw new Error('owner-capabilities-not-configured')
        return this.services.capabilities.grant(principal, args as never)
      }
      case 'authorization/revoke': {
        if (!this.services.capabilities) throw new Error('owner-capabilities-not-configured')
        const result = this.services.capabilities.revoke(principal, args as never)
        this.streams.revoke({ tenantId: principal.tenantId, userId: principal.userId }, 'authorization-revoked')
        this.closeSseConnections({ tenantId: principal.tenantId, userId: principal.userId }, 'authorization-revoked')
        return result
      }
      case 'authorization/skill': {
        if (!this.services.capabilities) throw new Error('owner-capabilities-not-configured')
        const result = this.services.capabilities.setSkill(principal, args as never)
        this.streams.revoke({ tenantId: principal.tenantId, userId: principal.userId }, 'authorization-skill-changed')
        this.closeSseConnections({ tenantId: principal.tenantId, userId: principal.userId }, 'authorization-skill-changed')
        return result
      }
      // ADR-0009 §2.5：技能包治理端点。安装默认激活租户级版本，但员工能否
      // 使用仍由投影 skills + boss_agent_owner_skill_switches 决定（三条独立职责）。
      case 'skill/list': {
        const skills = this.skillService()
        skills.seedBuiltin(principal.tenantId)
        return skills.list(principal.tenantId)
      }
      case 'skill/inspect': {
        const skills = this.skillService()
        skills.seedBuiltin(principal.tenantId)
        return skills.inspect(
          principal.tenantId,
          requiredString(args.name, 'skill-name-invalid'),
          args.version === undefined ? undefined : requiredString(args.version, 'skill-version-invalid'),
        )
      }
      case 'skill/install': {
        const directory = requiredString(args.directory, 'skill-directory-invalid')
        const result = this.installSkillPackage(principal, {
          sourceKind: 'local',
          directory,
        }, undefined, 'skill.install', args.activate !== false)
        return result
      }
      case 'skill/import-sources': {
        return this.skillImporter.sources()
      }
      case 'skill/import-preview': {
        return this.skillImporter.preview(parseSkillImportRequest(args))
      }
      case 'skill/import': {
        const request = parseSkillImportRequest(args)
        const previewDigest = requiredString(args.previewDigest, 'skill-preview-digest-invalid')
        const requestFingerprint = requiredString(args.requestFingerprint, 'skill-source-fingerprint-invalid')
        const confirmationId = requiredString(args.confirmationId, 'confirmation-id-invalid')
        const nonce = requiredString(args.nonce, 'confirmation-nonce-invalid')
        const confirmation = this.services.owners.getConfirmation(principal, confirmationId)
        if (!confirmation || confirmation.status !== 'approved' || confirmation.action !== 'skill.import') {
          throw new Error('confirmation-required')
        }
        const expectedFingerprint = createHash('sha256').update(canonicalImportRequest(request)).digest('hex')
        if (confirmation.resourceId !== expectedFingerprint
          || requestFingerprint !== expectedFingerprint) throw new Error('confirmation-snapshot-mismatch')
        this.services.owners.consumeConfirmationForSkillImport(principal, actor, {
          confirmationId, nonce, actor,
          idempotencyKey: `skill-import:${confirmationId}`,
          params: { previewDigest, requestFingerprint },
        })
        return this.installSkillPackage(principal, request, previewDigest, 'skill.import', args.activate !== false)
      }
      case 'skill/enable':
      case 'skill/disable': {
        const skills = this.skillService()
        const name = requiredString(args.name, 'skill-name-invalid')
        const result = method === 'skill/enable'
          ? skills.enable(principal.tenantId, name, principal.userId)
          : skills.disable(principal.tenantId, name, principal.userId)
        this.appendAudit(principal, method === 'skill/enable' ? 'skill.enable' : 'skill.disable', true, null, {
          skillName: name, skillId: result.skillId, skillVersion: result.version,
        })
        return result
      }
      case 'skill/rollback': {
        const result = this.skillService().rollback(
          principal.tenantId,
          requiredString(args.name, 'skill-name-invalid'),
          requiredString(args.version, 'skill-version-invalid'),
          principal.userId,
        )
        this.appendAudit(principal, 'skill.rollback', true, null, {
          skillName: result.name, skillId: result.skillId, skillVersion: result.version,
        })
        return result
      }
      case 'skill/revoke': {
        const skillId = requiredString(args.skillId, 'skill-id-invalid')
        const result = this.skillService().revoke(principal.tenantId, skillId, principal.userId)
        this.appendAudit(principal, 'skill.revoke', true, null, {
          skillId, skillVersion: result.revokedVersions.join(','),
        })
        return result
      }
      /** v2.1 提交 1：会话桥取票（签发边界见 knowledge-session-bridge.ts）。 */
      case 'knowledge/ticket': {
        const ticket = this.issueKnowledgeTicket(login)
        // 审计纪律：只记 subject/tenant/lsid/exp 元数据，绝不记 token 本体
        //（ownerRpc 外层 appendAudit 的 context 白名单不含 token 字段，token 只进响应体）。
        return ticket
      }
      /**
       * v2.1 提交 2：知识空间自助加入——服务端自助边界（批复确认 2）。
       * subject 服务端派生自登录会话（结构性等价 subject===JWT.sub）：
       * 请求体的 subject 字段根本不读（输入面不存在）；role 白名单
       * {reader,writer}，不提供 null=移除（移除走既有管理路径，审计同源）。
       */
      case 'knowledge/self-join': {
        if (!this.services.knowledgeSpaces) throw new Error('knowledge-spaces-not-configured')
        const spaceId = requiredString(args.spaceId, 'knowledge-space-id-invalid')
        const role = args.role === 'reader' || args.role === 'writer'
          ? args.role
          : null
        if (role === null) throw new Error('knowledge-self-join-role-invalid')
        // 服务端派生：tenant/subject 只来自登录会话行（principalOf(login)），
        // permissions 固定最小集（self-join 转 setMember 需 space:admin）。
        return await this.services.knowledgeSpaces.setMemberAs(
          {
            tenant: principal.tenantId,
            subject: principal.userId,
            permissions: ['knowledge:space:admin'],
          },
          spaceId,
          role,
          // SpaceService 在 BEGIN IMMEDIATE 内、成员写入前同步调用；禁用提交与
          // 成员 UPSERT 由同一写锁线性化，失败时成员和审计一起回滚。
          () => this.services.owners.assertActive(principal),
        )
      }
      /**
       * K2-EVAL-02 任务 5 S4：Answer Review 降级统计（D7 口径）。窗口与
       * 判定规则在网关内固定：验收期全部知识问答 turn（≥30 天或 ≥200 次复核
       * 调用先到为准），最小样本量 50，5% 目标阈值；不足最小样本量只记录
       * 数据不判定达标（measured: false）。
       */
      case 'answer-review/stats': {
        const from = new Date(this.now().getTime() - 30 * 86_400_000).toISOString()
        const counts = this.audit.answerReviewOutcomeCounts(principal.tenantId, { from })
        const reviewed = Object.values(counts).reduce((sum, n) => sum + n, 0)
        const unavailable = (counts['unavailable'] ?? 0) + (counts['unavailable_high_risk'] ?? 0)
        // ≥30 天（固定窗）与 ≥200 次先到为准：30 天窗是上界，不足 200 次也按
        // 已满窗统计（样本量独立判定）。
        const enoughCalls = reviewed >= 200
        const minSample = 50
        return {
          window: { days: 30, from, minCalls: 200, enoughCalls },
          reviewed,
          unavailable,
          unavailableRate: reviewed > 0 ? unavailable / reviewed : 0,
          counts,
          measured: reviewed >= minSample,
          threshold: 0.05,
        }
      }
      /**
       * K2-EVAL-02 任务 5 S4：未复核标记呈现读路径——按审计投影取本租户
       * Owner 名下会话指定 turn 的治理判定。会话属主校验先行（不通过即
       * 拒绝）；无记录 turn 返回 no-record（标记不呈现）。
       */
      case 'answer-review/status': {
        const sessionId = requiredString(args.sessionId, 'session-id-invalid')
        if (!Array.isArray(args.turns)) throw new Error('turns-invalid')
        const turns = args.turns
          .filter((t): t is number => typeof t === 'number' && Number.isSafeInteger(t) && t > 0)
          .slice(0, 100)
        const owned = new Set(this.services.sessions.ownedHarnessSessionIds(principal))
        if (!owned.has(sessionId)) throw new Error('session-ownership-denied')
        const verdicts = this.audit.answerReviewVerdicts(
          principal.tenantId,
          turns.map(turn => ({ sessionId, turn })),
        )
        return Object.fromEntries([...verdicts].map(([key, verdict]) => [key, verdict]))
      }
      default: throw new Error('owner-rpc-not-allowed')
    }
  }

  /**
   * 企业知识数据面同源代理：浏览器把 /v1/knowledge/* 发到 Owner 域，这里在
   * 既有登录会话 + 活跃账号 + CSRF 闸之后转发给 loopback capability-api，
   *  Bearer 桥票据继续由 capability-api 独立验签与治理，不绕过任何授权。
   */
  private async proxyKnowledgeDataFace(
    request: IncomingMessage,
    response: ServerResponse,
    login: LoginSessionRow,
    url: URL,
  ): Promise<void> {
    this.services.owners.assertActive(principalOf(login))
    this.assertCsrf(request, login, true)
    const { hostname, port } = this.capabilityApiAuthority
    if (!isIP(hostname) || (hostname !== '127.0.0.1' && hostname !== '::1')) {
      throw new Error('capability-api-loopback-required')
    }
    const method = request.method ?? 'GET'
    const chunks: Buffer[] = []
    let bodySize = 0
    for await (const chunk of request) {
      const buffer = Buffer.from(chunk)
      bodySize += buffer.length
      if (bodySize > 20 * 1024 * 1024) throw new Error('knowledge-payload-too-large')
      chunks.push(buffer)
    }
    const body = chunks.length === 0 ? undefined : Buffer.concat(chunks)
    const upstreamHeaders: Record<string, string> = {
      host: `${hostname}:${port}`,
      ...request.headers.authorization ? { authorization: String(request.headers.authorization) } : {},
      ...request.headers['x-request-id'] ? { 'x-request-id': String(request.headers['x-request-id']) } : {},
      ...request.headers['content-type'] ? { 'content-type': String(request.headers['content-type']) } : {},
      ...body ? { 'content-length': String(body.length) } : {},
    }
    await new Promise<void>((resolve, reject) => {
      const upstream = httpRequest({
        hostname,
        port,
        method,
        path: `${url.pathname}${url.search}`,
        headers: upstreamHeaders,
      }, (upstreamResponse) => {
        const result: Buffer[] = []
        let size = 0
        upstreamResponse.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 20 * 1024 * 1024) {
            upstreamResponse.destroy(new Error('knowledge-response-too-large'))
            return
          }
          result.push(Buffer.from(chunk))
        })
        upstreamResponse.once('error', reject)
        upstreamResponse.once('end', () => {
          const payload = Buffer.concat(result)
          this.sendNative(response, upstreamResponse.statusCode ?? 502, payload,
            String(upstreamResponse.headers['content-type'] ?? 'application/json; charset=utf-8'))
          resolve()
        })
      })
      upstream.once('error', reject)
      if (body) upstream.write(body)
      upstream.end()
    }).catch((error: unknown) => {
      throw new Error(`capability-api-unreachable: ${error instanceof Error ? error.message : 'unknown'}`)
    })
  }

  private async nativeRpc(
    request: IncomingMessage,
    response: ServerResponse,
    login: LoginSessionRow,
    pathMethod: string,
  ): Promise<void> {
    const principal = principalOf(login)
    // native 面：活跃账号即可（对话/运行时面）；租户级配置写方法的 admin 分级
    // 闸在 envelope 解析后按方法名叠加（assertNativeMethodRole，SEC-OMU-001）。
    // 方法白名单在 parseNativeRpcEnvelope 独立兜底（未登记 native-rpc-invalid）。
    // 闸口拒绝（含 native-rpc-admin-only）统一在本方法 catch 落 AUTH_DENIED：
    // sendError 只写 HTTP 错误码，不经此补审计则越权尝试无据可查。
    let method = pathMethod
    let audited = false
    try {
      this.services.owners.assertActive(principal)
      this.assertCsrf(request, login, true)
      const body = await bodyJson(request)
      const envelope = parseNativeRpcEnvelope(body)
      method = envelope.method
      if (pathMethod !== method) throw new Error('native-rpc-path-mismatch')
      // 分级闸（方案 v1 第 1 刀）：llm/credentials/settings 写与插件治理探针
      // 是租户级配置面，member 一律 native-rpc-admin-only；审计在外层 ownerRpc
      // 与本方法各失败点统一落 harness.rpc.* AUTH_DENIED。
      assertNativeMethodRole(method, principal.role)
      if (method === NATIVE_EVENT_RESULT_METHOD) {
        if (!exactKeys(envelope.payload, ['args'])) throw new Error('native-rpc-invalid')
        const result = parseRemoteEventResult(envelope.payload.args)
        const butler = await this.services.sessions.currentButlerSession(principal)
        const binding: NativeStreamBinding = {
          loginSessionId: login.session_id,
          loginTokenHash: login.token_hash,
          principal,
          employeeSessionId: butler.employeeSessionId,
          harnessSessionId: butler.sessionId,
          runtimeGeneration: this.services.runtime.metadata().runtimeGeneration,
          targetPanel: HANDOFF_PANEL,
        }
        const auditContext = {
          loginSessionId: binding.loginSessionId,
          employeeSessionId: binding.employeeSessionId,
          harnessSessionId: binding.harnessSessionId,
          runtimeGeneration: binding.runtimeGeneration,
          clientId: result.clientId,
          eventId: result.eventId,
        }
        try {
          this.assertNativeBinding(binding, result)
          const correlation = this.streams.assertEventResult({
            loginSessionId: binding.loginSessionId,
            loginTokenHash: binding.loginTokenHash,
            principal,
            employeeSessionId: binding.employeeSessionId,
            harnessSessionId: binding.harnessSessionId,
            runtimeGeneration: binding.runtimeGeneration,
            result,
          })
          this.appendAudit(principal, `harness.rpc.${method}`, true, null, {
            ...auditContext,
            event: correlation.event,
          })
          // 成功审计已落：随后 rawRpc 中继失败（harness-rpc-denied/response-invalid）
          // 是上游故障而非授权事件，外层 catch 不得再补 AUTH_DENIED 形成双行。
          audited = true
        } catch (error) {
          this.appendAudit(principal, `harness.rpc.${method}`, false, errorCode(error), auditContext)
          audited = true
          throw error
        }
        this.services.owners.assertActive(principal)
        const upstream = await this.services.runtime.rawRpc(`/api/${method}`, {
          type: 'client-request',
          rpcId: envelope.rpcId,
          method,
          payload: { args: result },
        }, () => this.services.owners.assertActive(principal))
        // 上游结果已返回也不能直接下发：恢复解析与 sendJson 前做最后一次活跃复核。
        this.services.owners.assertActive(principal)
        if (upstream.status !== 200) throw new Error('harness-rpc-denied')
        let upstreamBody: unknown
        try {
          upstreamBody = JSON.parse(upstream.body.toString('utf8')) as unknown
        } catch {
          throw new Error('harness-rpc-response-invalid')
        }
        if (!isPlainRecord(upstreamBody) || upstreamBody.type !== 'server-response'
          || upstreamBody.rpcId !== envelope.rpcId || !isPlainRecord(upstreamBody.result)
          || upstreamBody.result.ok !== true) {
          throw new Error('harness-rpc-response-invalid')
        }
        this.sendJson(response, 200, upstreamBody)
        return
      }
      if (method !== 'session/create' && this.forgedIdentityKey(envelope.payload.args)) {
        throw new Error('native-rpc-identity-forged')
      }
      const args = stripForgedIdentity(envelope.payload.args)
      assertNativeMethodArgs(method, args)
      const sessionId = sessionIdFromArgs(args)
      if (!NATIVE_GLOBAL_METHODS.has(method) && !sessionId) throw new Error('native-session-id-required')
      if (method === 'skills/list' && !sessionId) throw new Error('native-session-ownership-denied')
      let projection
      if (sessionId) {
        if (!this.services.sessions.ownedHarnessSessionIds(principal).includes(sessionId)) {
          // harness 客户端页面加载时会自建空白会话（不经 session/create），Owner
          // 在其中发首条消息会被归属检查 403。本形态下 Owner 即 harness 用户：
          // 会话真实存在于 harness 目录即收养（adopt 内部仍拒绝伪造 id）。
          if (!ADOPTABLE_METHODS.has(method)) throw new Error('native-session-ownership-denied')
          await this.services.sessions.adoptHarnessSession(principal, sessionId)
        }
        if (method !== 'session/create' && method !== 'session/page' && method !== 'session/projections'
          && method !== 'workspace/archiveSession' && method !== 'workspace/unarchiveSession') {
          projection = await this.services.sessions.projectionForPrincipal(principal, sessionId)
        }
      }
      let projectedArgs = this.stripUnknownIdentity(args)
      if (method === 'session/create') projectedArgs = args
      /** 归档/恢复拦截：native archiveSession 对 harness 已不存在的旧代映射
       * 直接 session/not-found（点击被前端 catch 吞掉，用户看到"点了没反应"）。
       * 网关改走适配器：先 harness 归档，僵尸映射本地落库兜底，并同步归档
       * 标记到 boss_agent_owner_employee_sessions（session/list 依此隐藏行）。
       * 应答必须携带原生 WorkspaceArchiveValue 形状（archivedSessionIds 等）：
       * 客户端 model 用它即时回显归档集合，缺了会导致前端 promise 失败、
       * 列表不刷新（用户看到"归档后要刷新页面行才消失"）。僵尸映射 harness
       * 没有应答，把 targetId 合入 archivedSessionIds 补齐回显。 */
      if (method === 'workspace/archiveSession' || method === 'workspace/unarchiveSession') {
        const nativeRequest = isPlainRecord(args.request) ? args.request : {}
        const targetId = typeof nativeRequest.sessionId === 'string' ? nativeRequest.sessionId : sessionId
        if (!targetId) throw new Error('native-session-id-required')
        const echo = method === 'workspace/archiveSession'
          ? await this.services.sessions.archiveSession(principal, targetId)
          : await this.services.sessions.unarchiveSession(principal, targetId)
        const merged = this.services.sessions.archiveState(principal, echo ?? {})
        if (method === 'workspace/archiveSession') {
          merged.archivedSessionIds = [...new Set([...merged.archivedSessionIds, targetId])]
        } else {
          merged.archivedSessionIds = merged.archivedSessionIds.filter(id => id !== targetId)
        }
        const owned = new Set(this.services.sessions.ownedHarnessSessionIds(principal))
        const value = filterNativeValue(method, merged, owned)
        this.appendAudit(principal, `harness.rpc.${method}`, true, null)
        this.sendJson(response, 200, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value },
        })
        return
      }
      if (method === 'session/create') {
        const nativeRequest = isPlainRecord(args.request) ? args.request : {}
        // TEST-OMU-081（R3 安全复审 F3）：外部会话创建只能锚定 Principal 自己的
        // 托管工作区；任意非空 workspaceId 直通会把会话收养到宿主任意目录。
        // 适配器内部调用不经网关，不受此谓词限制。
        if (typeof nativeRequest.workspaceId === 'string'
          && !this.services.sessions.ownedWorkspaceIds(principal).has(nativeRequest.workspaceId)) {
          throw new Error('native-workspace-ownership-denied')
        }
        const created = await this.services.sessions.createSession(principal, {
          ...projection ? {
            employeeDefinitionId: projection.employeeDefinitionId,
            employeeDefinitionVersion: projection.employeeDefinitionVersion,
          } : {},
          ...typeof nativeRequest.workspaceId === 'string' ? { workspaceId: nativeRequest.workspaceId } : {},
          ...typeof nativeRequest.sessionId === 'string' ? { sessionId: nativeRequest.sessionId } : {},
        })
        this.appendAudit(principal, `harness.rpc.${method}`, true, null)
        this.sendJson(response, 200, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: created },
        })
        return
      }
      if (method === 'session/list') {
        this.services.owners.assertActive(principal)
        const upstream = await this.services.runtime.rawRpc('/api/session/list', {
          ...body, method, payload: { args: { _request: {} } },
        }, () => this.services.owners.assertActive(principal))
        if (upstream.status !== 200) throw new Error('harness-rpc-denied')
        const parsed = JSON.parse(upstream.body.toString('utf8')) as {
          result?: { ok?: boolean; value?: unknown }
        }
        if (parsed.result?.ok !== true) throw new Error('harness-rpc-response-invalid')
        const owned = new Set(this.services.sessions.ownedHarnessSessionIds(principal))
        const value = filterNativeValue(method, parsed.result.value, owned)
        this.appendAudit(principal, `harness.rpc.${method}`, true, null)
        this.sendJson(response, 200, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value },
        })
        return
      }
      // TEST-OMU-082（R3 安全复审 F3 根禁闭）：外部 workspace/create 的 path
      // 必须落在该 Principal 的托管根内；harness 会收养任意已存在目录，不做
      // 根禁闭即可把宿主其他目录登记进进程级注册表并经 workspace/follow 泄漏。
      // 适配器服务端创建走 vaulted runtime.rpc，不经本网关。
      if (method === 'workspace/create') {
        const createRequest = isPlainRecord(args.request) ? args.request : {}
        if (!this.services.sessions.isManagedWorkspacePath(principal, createRequest.path)) {
          throw new Error('native-workspace-path-denied')
        }
      }
      // body/收养/投影等 await 完成后、真正转发前的统一活跃复核。
      // 已发出的 upstream RPC 不在此保证撤销（见 ACC-002 残余边界）。
      this.services.owners.assertActive(principal)
      const upstream = await this.services.runtime.rawRpc(`/api/${pathMethod}`, {
        ...body,
        method,
        payload: { args: projectedArgs },
      }, () => this.services.owners.assertActive(principal))
      if (upstream.status !== 200) throw new Error('harness-rpc-denied')
      let parsed: unknown
      try {
        parsed = JSON.parse(upstream.body.toString('utf8')) as unknown
      } catch {
        throw new Error('harness-rpc-response-invalid')
      }
      if (!isPlainRecord(parsed) || parsed.type !== 'server-response' || parsed.rpcId !== envelope.rpcId
        || !isPlainRecord(parsed.result)) throw new Error('harness-rpc-response-invalid')
      if (parsed.result.ok !== true) {
        const failure = parsed.result.error
        if (method !== 'llm/discoverModels' || parsed.result.ok !== false || !isPlainRecord(failure)
          || failure.code !== 'llm/model-discovery-rejected') throw new Error('harness-rpc-response-invalid')
        // Never relay the upstream error body, URL or credentials to the browser.
        const status = typeof failure.message === 'string'
          ? / answered (401|403|404|429|50[0234])\b/u.exec(failure.message)?.[1] : undefined
        const code = status ? `model-discovery-${status}` : 'model-discovery-failed'
        this.appendAudit(principal, `harness.rpc.${method}`, false, code)
        this.sendJson(response, 200, {
          type: 'server-response', rpcId: envelope.rpcId,
          result: { ok: false, error: { code, message: code } },
        })
        return
      }
      const owned = new Set(this.services.sessions.ownedHarnessSessionIds(principal))
      const value = filterNativeValue(method, parsed.result.value, owned)
      this.appendAudit(principal, `harness.rpc.${method}`, true, null)
      this.sendJson(response, 200, {
        type: 'server-response',
        rpcId: envelope.rpcId,
        result: { ok: true, value },
      })
    } catch (error) {
      if (!audited) this.appendAudit(principal, `harness.rpc.${method}`, false, errorCode(error))
      throw error
    }
  }

  private authenticate(request: IncomingMessage): LoginSessionRow | undefined {
    const token = cookies(request.headers.cookie)['boss-agent-session']
    if (!token) return undefined
    const row = this.storage.prepare<LoginSessionRow>(
      'SELECT * FROM boss_agent_owner_login_sessions WHERE token_hash=?',
    ).get(hash(token))
    if (!row || Date.parse(row.expires_at) <= this.now().getTime()) return undefined
    return row
  }

  private stripUnknownIdentity(args: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(args)) {
      if (/^(?:tenant|user|principal|runtime|employee|turn|call)/iu.test(key)) continue
      if (key === 'request' && isPlainRecord(value)) {
        result[key] = this.stripUnknownIdentity(value)
        continue
      }
      result[key] = value
    }
    return result
  }

  private forgedIdentityKey(value: unknown): string {
    if (!isPlainRecord(value)) return ''
    for (const [key, nested] of Object.entries(value)) {
      if (/^(?:tenantId|userId|principal|runtimeGeneration|employeeDefinitionVersion|employeeDefinitionId|employeeSessionId|turnRequestId|runtimeCallId)$/iu.test(key)) {
        return key
      }
      const nestedKey = this.forgedIdentityKey(nested)
      if (nestedKey) return nestedKey
    }
    return ''
  }

  private assertAuthority(request: IncomingMessage): void {
    const expected = new URL(this.origin).host
    if (request.headers.host !== expected) throw new Error('host-denied')
    const origin = request.headers.origin
    if (origin !== undefined && origin !== this.origin) throw new Error('origin-denied')
  }

  private assertBrowserMutation(request: IncomingMessage): void {
    if (request.headers.origin !== this.origin || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new Error('origin-denied')
    }
    const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.startsWith('application/json')) throw new Error('json-content-type-required')
  }

  private assertCsrf(request: IncomingMessage, login: LoginSessionRow, native = false): void {
    const header = request.headers['x-boss-agent-csrf']
    if (header !== undefined && String(header) !== cookies(request.headers.cookie)['boss-agent-csrf']) {
      throw new Error('csrf-invalid')
    }
    const supplied = String(header ?? (native ? cookies(request.headers.cookie)['boss-agent-csrf'] ?? '' : ''))
    const expected = Buffer.from(login.csrf_hash)
    const actual = Buffer.from(hash(supplied))
    if (supplied.length === 0 || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new Error('csrf-invalid')
    }
  }

  private pluginDataGateway(): PluginDataGateway {
    if (!this.pluginGateway) throw new Error('plugin-data-gateway-not-configured')
    return this.pluginGateway
  }

  private pluginService(): PluginManagementService {
    if (!this.plugins) throw new Error('plugin-center-not-configured')
    return this.plugins
  }

  private appendAudit(
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    context: Record<string, unknown> = {},
  ): void {
    const callId = randomUUID()
    const toolName = `boss_agent_owner_${action}`
    const safeContext = safeAuditContext(action, denyCode, context)
    this.storage.transaction((tx) => {
      this.audit.append(tx, {
        kind: allowed ? 'AUTHORIZED' : 'AUTH_DENIED',
        subject: principal.userId,
        tenant: principal.tenantId,
        toolName,
        callId,
        rootCallId: callId,
        denyCode,
        message: allowed ? 'allowed' : denyCode,
        arguments: safeContext,
        snapshotAllowlist: { [toolName]: Object.keys(safeContext) },
      }, this.now())
    })
  }

  private sendError(response: ServerResponse, error: unknown): void {
    if (response.writableEnded) return
    const code = errorCode(error)
    const status = code === 'harness-session-recovery-required' ? 409
      : /denied|required|invalid|csrf|fenced|forged|replayed|expired|not-allowed|admin-only/iu.test(code) ? 403
        : 400
    // message 携带真实原因（如"连接测试失败：configuration"），客户端工具层据此
    // 给 Boss Agent/Owner 可读反馈，而不是笼统的 owner-request-failed。
    const raw = error instanceof Error ? error.message : String(error)
    const message = raw === code ? undefined : raw.slice(0, 256)
    this.sendJson(response, status, { error: { code, ...message ? { message } : {} } })
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string | string[]> = {},
  ): void {
    const payload = Buffer.from(JSON.stringify(body))
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': payload.length,
      ...headers,
    })
    response.end(payload)
  }

  private sendNative(response: ServerResponse, status: number, body: Buffer, contentType: string): void {
    response.writeHead(status, {
      'content-type': contentType,
      'cache-control': 'no-store',
      'content-length': body.length,
      'x-content-type-options': 'nosniff',
    })
    response.end(body)
  }

  private async streamNativeEvents(
    response: ServerResponse,
    path: string,
    login: LoginSessionRow,
  ): Promise<void> {
    const principal = principalOf(login)
    // SSE 事件流是成员对话基础设施：活跃账号即可，逐帧 assertNativeBinding 持续校验。
    this.services.owners.assertActive(principal)
    const butler = await this.services.sessions.currentButlerSession(principal)
    const binding: SseBinding = {
      loginSessionId: login.session_id,
      loginTokenHash: login.token_hash,
      principal,
      employeeSessionId: butler.employeeSessionId,
      harnessSessionId: butler.sessionId,
      runtimeGeneration: this.services.runtime.metadata().runtimeGeneration,
      targetPanel: HANDOFF_PANEL,
      response,
      upstream: undefined as unknown as HarnessEventStream,
      buffer: '',
      closed: false,
    }
    this.assertNativeBinding(binding, { type: 'open', endpoint: '/plugins/events' })
    this.appendAudit(principal, 'native.sse.admitted', true, null, this.sseAuditContext(binding))
    const upstream = await this.services.runtime.openNativeEventStream(path, () => {
      this.assertNativeBinding(binding, { type: 'open', endpoint: '/plugins/events' })
    })
    const stream: SseBinding = { ...binding, upstream }
    try {
      // upstream 连接在途期间可能已禁用/撤权；加入枚举集合和发送响应头前最终复核。
      this.assertNativeBinding(stream, { type: 'open', endpoint: '/plugins/events' })
    } catch (error) {
      upstream.destroy()
      throw error
    }
    if (!String(upstream.contentType).toLowerCase().startsWith('text/event-stream')) {
      upstream.destroy()
      throw new Error('native-sse-content-type-denied')
    }
    this.sseConnections.add(stream)
    try {
      this.appendAudit(principal, 'native.sse.connected', true, null, {
        ...this.sseAuditContext(stream),
        endpoint: '/plugins/events',
      })
    } catch (error) {
      this.sseConnections.delete(stream)
      stream.closed = true
      upstream.destroy()
      throw error
    }
    try {
      response.writeHead(200, {
        'content-type': upstream.contentType,
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      })
      response.flushHeaders()
    } catch (error) {
      this.sseConnections.delete(stream)
      stream.closed = true
      upstream.destroy()
      throw error
    }
    upstream.source.on('data', (chunk: Buffer) => {
      if (stream.closed || response.writableEnded) return
      try {
        const parsed = parseSseEventChunk(stream.buffer + chunk.toString('utf8'))
        stream.buffer = parsed.remainder
        for (const frame of parsed.frames) {
          this.assertNativeBinding(stream, { type: 'item', endpoint: '/plugins/events', value: frame })
          response.write(frame)
        }
      } catch {
        this.revokeSseConnection(stream, 'native-sse-frame-invalid')
      }
    })
    upstream.source.on('end', () => {
      if (!stream.closed && !response.writableEnded) response.end()
      this.sseConnections.delete(stream)
    })
    upstream.source.on('error', () => this.revokeSseConnection(stream, 'native-sse-upstream-error'))
    response.on('close', () => {
      if (stream.closed) return
      stream.closed = true
      stream.buffer = ''
      upstream.destroy()
      this.sseConnections.delete(stream)
    })
  }

  private sseAuditContext(binding: SseBinding): Record<string, unknown> {
    return {
      loginSessionId: binding.loginSessionId,
      employeeSessionId: binding.employeeSessionId,
      harnessSessionId: binding.harnessSessionId,
      runtimeGeneration: binding.runtimeGeneration,
      targetPanel: binding.targetPanel,
    }
  }

  private revokeSseConnection(binding: SseBinding, reason: string): void {
    this.closeSseConnections({ binding }, reason)
  }
}

async function bodyJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > 1_048_576) throw new Error('request-too-large')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('json-object-required')
    return value as Record<string, unknown>
  } catch {
    throw new Error('json-body-invalid')
  }
}

function argsOf(body: Record<string, unknown>): Record<string, unknown> {
  const payload = body.payload
  const args = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>).args
    : body.args
  if (args === undefined) return {}
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('rpc-args-invalid')
  return args as Record<string, unknown>
}

function sessionIdOf(args: Record<string, unknown>): string {
  const request = args.request
  const sessionId = typeof request === 'object' && request !== null && !Array.isArray(request)
    ? (request as Record<string, unknown>).sessionId
    : args.sessionId
  return requiredString(sessionId, 'employee-session-id-invalid')
}

function cookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const separator = part.indexOf('=')
    if (separator < 1) continue
    result[part.slice(0, separator).trim()] = part.slice(separator + 1).trim()
  }
  return result
}

function principalOf(row: LoginSessionRow): OwnerPrincipal {
  // 角色取自登录会话行快照；assertAdmin/assertActive 每请求与库实时比对（SEC-OMU-002），
  // 快照被管理动作作废后（改角色/禁用/重置密码已删会话行）下一请求即 401 fail-closed。
  return { tenantId: row.tenant_id, userId: row.user_id, role: row.role }
}

function actorOf(row: LoginSessionRow): HumanOwnerActor {
  return { kind: 'human-owner', channel: 'owner-ui', sessionId: row.session_id }
}

function requiredString(value: unknown, code: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(code)
  return value
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * ADR-0009 §2.4：当前部署对外提供的租户级能力名。
 * 技能包 `requires.capabilities` 必须全部落在这个集合内才允许安装——
 * 它约束的是「这个部署有没有这种能力」，不替代运行时的能力授权判定。
 */
const OWNER_TENANT_CAPABILITIES: readonly string[] = Object.freeze([
  'connection.query', 'data.analyze', 'knowledge.search', 'knowledge.read',
  'knowledge.ingest', 'knowledge.retry', 'butler.status', 'butler.task.dispatch',
  'integration.publish',
])

function skillAuditContext(
  result: { skillId: string; name: string; version: string },
): Record<string, unknown> {
  return { skillId: result.skillId, skillName: result.name, skillVersion: result.version }
}

/** 把客户端导入参数收敛成服务端白名单字段，禁止透传任意对象。 */
function parseSkillImportRequest(args: Record<string, unknown>): SkillImportRequest {
  const sourceKind = args.sourceKind
  if (sourceKind === 'local') {
    return { sourceKind, directory: requiredString(args.directory, 'skill-directory-invalid') }
  }
  if (sourceKind === 'github') {
    return {
      sourceKind,
      repository: requiredString(args.repository, 'skill-source-invalid'),
      ...(args.subdir === undefined ? {} : { subdir: requiredString(args.subdir, 'skill-source-invalid') }),
    }
  }
  if (sourceKind === 'command') {
    const rawArgs = args.args ?? {}
    if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
      throw new Error('skill-command-arg-invalid')
    }
    const parsed: Record<string, string> = {}
    for (const [key, value] of Object.entries(rawArgs)) {
      if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(key)) {
        throw new Error('skill-command-arg-invalid')
      }
      parsed[key] = value
    }
    return {
      sourceKind,
      templateId: requiredString(args.templateId, 'skill-command-template-denied'),
      args: parsed,
    }
  }
  throw new Error('skill-source-invalid')
}

function errorCode(error: unknown): string {
  // 细粒度错误码允许冒号携带定位信息（如 integration-flow-step-required:mapping-proposed、
  // butler-scope-required:butler.status）；点号出现在能力名里，一并放行。
  // 其余任意异常仍降级为 owner-request-failed，避免把内部消息透成对外 code。
  return error instanceof Error && /^[a-z0-9][a-z0-9.:-]*$/u.test(error.message)
    ? error.message
    : 'owner-request-failed'
}

function safeAuditContext(
  action: string,
  denyCode: string | null,
  context: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = { action }
  for (const [key, value] of Object.entries(context)) {
    if (!AUDIT_CONTEXT_FIELDS.has(key)) continue
    if (value === null) result[key] = null
    else if (typeof value === 'string' && value.length <= 128) result[key] = value
    else if (typeof value === 'boolean') result[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) result[key] = value
  }
  if (denyCode !== null) result.denyCode = denyCode
  return result
}
