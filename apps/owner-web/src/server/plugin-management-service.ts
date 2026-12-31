
/* ============================================================================
 * Boss Agent 受控插件中心 · 服务端受控动作
 * 业务域：插件中心；合并步骤：发现 → 预览 → 确认 → 安装 → 启停/卸载；
 * 成功返回：人话 summary + facts + next；失败返回：稳定错误码 + 可操作 next。
 * ==========================================================================*/

import { createHash, randomUUID } from 'node:crypto'
import { AuditService } from '@boss-agent/audit'
import { canonicalHash } from '@boss-agent/contracts'
import type {
  HumanOwnerActor,
  OwnerConfirmationAction,
  OwnerPrincipal,
  PluginCenterEnvelope,
  PluginCenterErrorCode,
  PluginDataCapability,
  PluginInspectFacts,
  PluginInstallFacts,
  PluginInstallStatus,
  PluginInstallStatusFacts,
  PluginDataGrant,
  PluginListFacts,
  PluginRemoveFacts,
  PluginSetEnabledFacts,
} from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import type { HarnessRuntime } from '../runtime/harness-runtime.js'
import type { OwnerService } from '../domain/owner-service.js'
import {
  PluginInstanceService,
  type PluginInstancePrincipal,
} from '../domain/plugin-instance-service.js'
import { pluginDataQueryErrorCode } from './plugin-data-query-executor.js'

const PLUGIN_ACTION_BY_OPERATION = {
  install: 'plugin.install',
  enable: 'plugin.enable',
  disable: 'plugin.disable',
  remove: 'plugin.remove',
} as const satisfies Readonly<Record<string, OwnerConfirmationAction>>

const PLUGIN_ERROR_COPY: Record<PluginCenterErrorCode, { summary: string; reason: string; next: string; retry: boolean }> = {
  'permission-denied': {
    summary: '当前账号不能管理插件。', reason: '插件管理需要 Owner 登录身份。',
    next: '请使用 Owner 账号重新登录后重试。', retry: false,
  },
  'plugin-not-found': {
    summary: '没有找到这个插件实例。', reason: '实例不存在、已卸载，或不属于当前登录用户。',
    next: '请刷新插件列表后重新选择。', retry: false,
  },
  'plugin-incompatible': {
    summary: '这个插件与当前运行环境不兼容。', reason: '插件声明的能力或来源未通过受控门禁。',
    next: '请换用受控来源的插件包。', retry: false,
  },
  'installation-failed': {
    summary: '插件安装没有完成。', reason: '受控安装桥接返回失败。',
    next: '请重新预览安装；原请求 ID 不会重复执行。', retry: true,
  },
  'version-conflict': {
    summary: '插件状态已经变化。', reason: '当前页面状态与服务端状态不一致。',
    next: '请刷新插件列表后重新操作。', retry: false,
  },
  'confirmation-required': {
    summary: '还需要你确认这次插件操作。', reason: '插件写操作必须绑定一次性确认卡。',
    next: '请完成确认卡后重试。', retry: false,
  },
  'confirmation-expired': {
    summary: '确认卡已经过期。', reason: '确认卡超过有效期或被撤销。',
    next: '请重新发起操作并再次确认。', retry: true,
  },
  'page-conflict': {
    summary: '插件页面入口与固定页面冲突。', reason: '第三方插件试图覆盖 Boss Agent 固定页面。',
    next: '请换用独立的插件页面入口。', retry: false,
  },
  'uncertain-install-state': {
    summary: '安装结果暂时无法确认。', reason: '安装桥接超时或断连，服务端未确认实际结果。',
    next: '请稍后查询安装状态，不要重复安装。', retry: false,
  },
  'plugin-capability-denied': {
    summary: '插件没有获得这项数据能力。', reason: '插件未声明该能力、实例未被授权，或绑定的数据连接不可用。',
    next: '请在插件中心查看并重新授权数据能力，确认绑定连接已启用。', retry: false,
  },
  'plugin-data-gateway-required': {
    summary: '插件不能直接访问企业数据。', reason: '所有企业数据访问必须经 Boss Agent 受控数据网关。',
    next: '请改用网关提供的受控数据能力。', retry: false,
  },
}

const AUDIT_FIELDS: readonly string[] = [
  'action', 'target', 'profileId', 'requestId', 'instanceId', 'status',
]

/**
 * SEC-PLG-006 固定页面保护：Boss Agent 固定页面 key 与全局覆盖槽位。生产服务端
 * 在安装预览与启用前核对插件声明行，命中即拒绝（C 类全局覆盖默认禁止）。
 */
export const PROTECTED_SLOT_KEYS: ReadonlySet<string> = new Set([
  'sidebar', 'main.conversation', 'shell.overlay', 'root',
])

export const OWNER_FIXED_PANEL_KEYS: readonly string[] = [
  'owner-overview', 'owner-results', 'owner-experts', 'owner-skills', 'owner-systems',
  'owner-knowledge', 'owner-approvals', 'owner-plugins',
]

function normalizePanelKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  // `main[owner-overview]` / `main` key forms and bare ids all normalize to the key.
  const bracket = /^main\[(.+)\]$/u.exec(trimmed)
  return (bracket ? bracket[1] : trimmed).toLowerCase()
}

export function findProtectedPanelConflict(rows: readonly unknown[]): string | null {
  for (const raw of rows) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {}
    const id = normalizePanelKey(row.id)
    const key = normalizePanelKey(row.key ?? row.panelId)
    for (const candidate of [id, key]) {
      if (candidate === null) continue
      if (PROTECTED_SLOT_KEYS.has(candidate)) return candidate
      if (OWNER_FIXED_PANEL_KEYS.includes(candidate)) return candidate
    }
  }
  return null
}

function pluginError(code: PluginCenterErrorCode): PluginCenterEnvelope<never> {
  return { ok: false, error: { code, ...PLUGIN_ERROR_COPY[code] } }
}

function fail(error: unknown): PluginCenterEnvelope<never> {
  // 底层转发前撤权必须交给网关映射为 403；不能统一降级成业务安装失败。
  if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
  const code = error instanceof Error ? error.message : String(error)
  if (code in PLUGIN_ERROR_COPY) return pluginError(code as PluginCenterErrorCode)
  if (/confirmation.*expired|confirmation-not-pending|confirmation-not-approved|confirmation-replay-denied/iu.test(code)) {
    return pluginError('confirmation-expired')
  }
  if (/confirmation/iu.test(code)) return pluginError('confirmation-required')
  if (/not-found/iu.test(code)) return pluginError('plugin-not-found')
  if (/version-conflict|snapshot-mismatch|state-conflict/iu.test(code)) return pluginError('version-conflict')
  if (/uncertain|timeout|econnreset/iu.test(code)) return pluginError('uncertain-install-state')
  return pluginError('installation-failed')
}

function requiredText(value: unknown, code: PluginCenterErrorCode): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 256) throw new Error(code)
  return value.trim()
}

function assertNotForged(args: Record<string, unknown>): void {
  const forbidden = ['tenantId', 'userId', 'principal', 'permissions', 'dataScopes', 'credential', 'password', 'token']
  if (forbidden.some(field => field in args)) throw new Error('permission-denied')
}

function canonicalPluginParams(args: Record<string, unknown>): Record<string, unknown> {
  // requestId 不进快照：它是安装后才生成的幂等键，UI 确认卡 params 也不含它
  // （快照混入 requestId 会使 install 的参数 hash 永不匹配，T10 联调发现）。
  const keys = ['profileId', 'spec', 'registry', 'target', 'instanceId', 'expectedRevision', 'confirmed']
    .filter(key => key in args)
    .sort()
  return Object.fromEntries(keys.map(key => [key, args[key]]))
}

export interface PluginManagementDeps {
  readonly storage: BossAgentStorage
  readonly owners: OwnerService
  readonly runtime: HarnessRuntime
  readonly instances: PluginInstanceService
  readonly now: () => Date
  readonly audit: (
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    context: Record<string, unknown>,
  ) => void
}

/** Harness pluginManager 受控写桥接结果（ChangeResult 子集，人话判定用）。 */
interface NativeChangeResult {
  readonly warnings?: readonly unknown[]
  readonly enabled?: boolean
  readonly outcome?: unknown
}

/** Harness listBundles 行（真实安装态核对用）。 */
interface NativeBundleRow {
  readonly name?: unknown
  readonly enabled?: unknown
  readonly installed?: unknown
  readonly removable?: unknown
  readonly rows?: readonly unknown[]
}

/**
 * Harness 受控写桥接：服务端经 runtime.rpc 调用 pluginManager 的 @Remote
 * 方法（installBundle / setBundleEnabled / setPluginEnabled / removeBundle /
 * waitForInstall）。面向客户端的 native RPC 写白名单保持关闭不变
 * （SEC-PLG-002）；这是设计 §8.2 的"Boss Agent 服务端受控桥接"通道。
 */
class HarnessPluginBridge {
  constructor(
    private readonly runtime: HarnessRuntime,
    private readonly beforeForward?: () => void,
  ) {}

  async installBundle(spec: string, options: {
    requestId: string
    registry?: string
  }): Promise<{ ok: boolean; errorCode?: string }> {
    return this.call('pluginManager/installBundle', {
      spec,
      options: {
        enabled: false, // REQ-PLG-004：安装不自动启用。
        requestId: options.requestId,
        ...(options.registry === undefined ? {} : { registry: options.registry }),
      },
    })
  }

  async waitForInstall(requestId: string): Promise<{ ok: boolean; value?: NativeChangeResult }> {
    // runtime.rpc 已解包信封；waitForInstall 业务值可为 null（安装不存在/已完成查询）。
    const result = await this.runtime.rpc<NativeChangeResult | null>('pluginManager/waitForInstall', {
      requestId,
    }, this.beforeForward)
    if (result.httpStatus !== 200 || result.errorCode !== undefined) return { ok: false }
    return { ok: true, value: result.value ?? undefined }
  }

  async setBundleEnabled(name: string, enabled: boolean): Promise<{ ok: boolean; errorCode?: string }> {
    return this.call('pluginManager/setBundleEnabled', { name, enabled })
  }

  async setPluginEnabled(entryId: string, enabled: boolean): Promise<{ ok: boolean; errorCode?: string }> {
    return this.call('pluginManager/setPluginEnabled', { id: entryId, enabled })
  }

  async removeBundle(name: string): Promise<{ ok: boolean; errorCode?: string }> {
    return this.call('pluginManager/removeBundle', { name })
  }

  async listBundles(): Promise<{ ok: boolean; bundles?: readonly NativeBundleRow[] }> {
    // Harness listBundles() 是零参数 Remote 且返回裸 BundleInfo[]（03-design §8.2）。
    const result = await this.runtime.rpc<readonly NativeBundleRow[]>('pluginManager/listBundles', {}, this.beforeForward)
    if (result.httpStatus !== 200 || result.errorCode !== undefined) return { ok: false }
    return { ok: true, bundles: Array.isArray(result.value) ? result.value : [] }
  }

  private async call(method: string, args: Record<string, unknown>): Promise<{ ok: boolean; errorCode?: string }> {
    const result = await this.runtime.rpc<unknown>(method, args, this.beforeForward)
    if (result.httpStatus !== 200) return { ok: false, errorCode: result.errorCode ?? `harness-http-${result.httpStatus}` }
    if (result.errorCode !== undefined) return { ok: false, errorCode: result.errorCode }
    return { ok: true }
  }
}

/**
 * Boss Agent 受控插件管理：不打开 native RPC 写白名单；安装/启停/卸载全部由本服务
 * 绑定 Owner 身份、Profile、revision、确认卡与审计后执行。
 */
export class PluginManagementService {
  constructor(private readonly deps: PluginManagementDeps) {}

  async list(principal: OwnerPrincipal, args: Record<string, unknown>): Promise<PluginCenterEnvelope<PluginListFacts>> {
    try {
      assertNotForged(args)
      this.deps.owners.assertAdmin(principal)
      const profileId = requiredText(args.profileId ?? this.deps.runtime.metadata().profileVersion, 'plugin-not-found')
      // Harness listBundles() 零参数且返回裸数组（03-design §8.2）；profile 归属由 Harness 会话决定。
      const result = await this.nativeRpc<readonly NativeBundleRow[]>(principal, 'pluginManager/listBundles', {})
      if (!result.ok) return pluginError('plugin-not-found')
      const bundles = this.userBundles(principal, result.value ?? [])
      const instances = this.deps.instances.list(principal).map(instance => ({
        instanceId: instance.instanceId,
        packageName: instance.packageName,
        version: instance.version,
        source: instance.source,
        enabled: instance.enabled,
        status: instance.status,
        installedAt: instance.installedAt,
      }))
      this.withAdminWrite(principal, () => {
        this.audit(principal, 'plugin.list', true, null, { profileId })
      })
      return {
        ok: true,
        summary: bundles.length === 0
          ? '当前 Profile 还没有可管理插件；可以从受控来源安装。'
          : `已读取 ${bundles.length} 个插件包；插件实例仅显示当前用户自己的。`,
        facts: { profileId, bundles, instances },
        next: bundles.length === 0 ? ['选择受控来源预览插件。'] : ['选择插件查看能力说明。'],
      }
    } catch (error) {
      return fail(error) as PluginCenterEnvelope<PluginListFacts>
    }
  }

  async inspect(principal: OwnerPrincipal, args: Record<string, unknown>): Promise<PluginCenterEnvelope<PluginInspectFacts>> {
    try {
      assertNotForged(args)
      this.deps.owners.assertAdmin(principal)
      const spec = requiredText(args.spec, 'plugin-not-found')
      const registry = args.registry === undefined ? undefined : requiredText(args.registry, 'plugin-not-found')
      // Harness inspect(spec, options?) 的 registry 属于 options 参数；返回 PluginSpecInspection 判别联合（03-design §8.2）。
      const result = await this.nativeRpc<Record<string, unknown>>(principal, 'pluginManager/inspect', {
        spec,
        ...(registry === undefined ? {} : { options: { registry } }),
      })
      if (!result.ok) return pluginError('plugin-incompatible')
      const value = result.value ?? {}
      // refused 形态（{status:'refused', problem, reason}）不进入安装预览。
      if (value.status === 'refused') return pluginError('plugin-incompatible')
      const capabilities = this.readCapabilities(value.capabilities)
      const problems = this.problems(value, capabilities)
      if (problems.length > 0) return pluginError('plugin-incompatible')
      // SEC-PLG-006 / REQ-PLG-007：预览即核对固定页面冲突，C 类覆盖插件不允许进入安装。
      if (findProtectedPanelConflict(Array.isArray(value.rows) ? value.rows : []) !== null) {
        return this.withAdminWrite(principal, () => {
          this.audit(principal, 'plugin.page.conflict', false, 'page-conflict', { target: spec })
          return pluginError('page-conflict')
        })
      }
      const facts: PluginInspectFacts = {
        source: typeof value.source === 'string' ? value.source : spec,
        name: typeof value.name === 'string' ? value.name : spec,
        version: typeof value.version === 'string' ? value.version : '未知',
        description: typeof value.description === 'string' ? value.description : '暂无说明。',
        isBundle: value.isBundle === true,
        registry: registry ?? null,
        problems,
        capabilities,
      }
      this.withAdminWrite(principal, () => {
        this.audit(principal, 'plugin.inspect', true, null, { target: facts.name })
      })
      return {
        ok: true,
        summary: `已读取 ${facts.name} ${facts.version} 的安装预览。`,
        facts,
        next: ['确认插件数据能力后，再发起安装。'],
      }
    } catch (error) {
      return fail(error) as PluginCenterEnvelope<PluginInspectFacts>
    }
  }

  async install(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    args: Record<string, unknown>,
  ): Promise<PluginCenterEnvelope<PluginInstallFacts>> {
    try {
      assertNotForged(args)
      this.deps.owners.assertAdmin(principal)
      const spec = requiredText(args.spec, 'plugin-not-found')
      const requestId = requiredText(args.requestId, 'plugin-not-found')
      const profileId = requiredText(args.profileId, 'plugin-not-found')
      if (args.enableAfterInstall === true) throw new Error('plugin-incompatible')
      const confirmationId = requiredText(args.confirmationId, 'confirmation-required')
      const nonce = requiredText(args.nonce, 'confirmation-required')
      const params = canonicalPluginParams(args)
      const existing = this.deps.storage.prepare<{ status: PluginInstallStatus; instance_id: string }>(
        `SELECT status,instance_id FROM boss_agent_plugin_install_requests
         WHERE tenant_id=? AND user_id=? AND request_id=?`,
      ).get(principal.tenantId, principal.userId, requestId)
      if (existing) {
        const status = await this.readInstallStatus(principal, requestId, existing.status, existing.instance_id)
        return {
          ok: true, summary: '这次安装请求已经处理过，返回已有结果。',
          facts: {
            packageName: spec, version: '受控来源', requestId, status: status.status,
          },
          next: [status.status === 'uncertain' ? '请核对安装状态，不要重复安装。' : '可继续管理插件。'],
          idempotentReplay: true,
        }
      }
      this.consumeConfirmation(principal, actor, confirmationId, nonce, 'plugin.install', spec, 1, params)
      const instanceId = randomUUID()
      const at = this.deps.now().toISOString()
      this.deps.storage.prepare(
        `INSERT INTO boss_agent_plugin_install_requests
          (tenant_id,user_id,request_id,instance_id,profile_id,spec,registry,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,'installing',?,?)`,
      ).run(principal.tenantId, principal.userId, requestId, instanceId, profileId, spec,
        typeof args.registry === 'string' ? args.registry : null, at, at)
      try {
        const capabilities = this.readCapabilities(args.capabilities)
        // Harness 受控写桥接：真实安装代码包（停用形态）；native 客户端写白名单不受影响。
        const bridge = this.bridge(principal)
        const installOutcome = await bridge.installBundle(spec, {
          requestId,
          ...(typeof args.registry === 'string' && args.registry !== '' ? { registry: args.registry } : {}),
        })
        // 上游响应 await 恢复后、判定 outcome 或写本地状态前重新复核；
        // 后续管理写入还会在 BEGIN IMMEDIATE 内再读一次 principals。
        this.deps.owners.assertAdmin(principal)
        if (!installOutcome.ok) {
          // 超时/断连进入 uncertain（SEC-PLG-005）；确定性失败进入 failed。
          const nativeCode = installOutcome.errorCode ?? ''
          if (/timeout|econnreset|aborted|uncertain|network/iu.test(nativeCode)) {
            return this.withAdminWrite(principal, () => {
              this.setInstallStatus(principal, requestId, 'uncertain')
              this.audit(principal, 'plugin.install.uncertain', true, 'uncertain-install-state', {
                target: spec, profileId, requestId, instanceId,
              })
              return pluginError('uncertain-install-state')
            })
          }
          return this.withAdminWrite(principal, () => {
            this.setInstallStatus(principal, requestId, 'failed')
            this.audit(principal, 'plugin.install.failed', true, 'installation-failed', {
              target: spec, profileId, requestId, instanceId,
            })
            return pluginError('installation-failed')
          })
        }
        const instance = this.withAdminWrite(principal, () => {
          const installed = this.deps.instances.install(principal, {
            instanceId,
            packageName: spec,
            version: '受控来源',
            source: typeof args.registry === 'string' ? args.registry : 'controlled-source',
            capabilities,
          })
          this.setInstallStatus(principal, requestId, 'installed-disabled')
          this.audit(principal, 'plugin.install.succeeded', true, null, {
            target: spec, profileId, requestId, instanceId: installed.instanceId, status: 'installed-disabled',
          })
          return installed
        })
        return {
          ok: true,
          summary: `已安装插件 ${spec}，当前为停用状态。`,
          facts: {
            packageName: spec, version: instance.version, requestId, status: 'installed-disabled',
          },
          next: ['在插件列表中启用该插件。'],
        }
      } catch (error) {
        // 发送前 Principal 复核失败属于授权拒绝；不得降级成 installation-failed
        // 后继续写 failed 状态或补业务审计。
        if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
        // runtime 以 reject/断连结束时同样经过 await；撤权必须优先于错误映射，
        // 不得在禁用提交后补写 failed/uncertain 或业务审计。
        this.deps.owners.assertAdmin(principal)
        const code = error instanceof Error ? error.message : String(error)
        if (/timeout|econnreset|aborted|uncertain/iu.test(code)) {
          return this.withAdminWrite(principal, () => {
            this.setInstallStatus(principal, requestId, 'uncertain')
            this.deps.instances.setStatus(principal, instanceId, 'uncertain')
            this.audit(principal, 'plugin.install.uncertain', true, 'uncertain-install-state', {
              target: spec, profileId, requestId, instanceId,
            })
            return pluginError('uncertain-install-state')
          })
        }
        return this.withAdminWrite(principal, () => {
          this.setInstallStatus(principal, requestId, 'failed')
          this.audit(principal, 'plugin.install.failed', true, 'installation-failed', {
            target: spec, profileId, requestId, instanceId,
          })
          return pluginError('installation-failed')
        })
      }
    } catch (error) {
      return fail(error) as PluginCenterEnvelope<PluginInstallFacts>
    }
  }

  async installStatus(
    principal: OwnerPrincipal,
    args: Record<string, unknown>,
  ): Promise<PluginCenterEnvelope<PluginInstallStatusFacts>> {
    try {
      assertNotForged(args)
      this.deps.owners.assertAdmin(principal)
      const requestId = requiredText(args.requestId, 'plugin-not-found')
      const row = this.deps.storage.prepare<{ status: PluginInstallStatus; instance_id: string }>(
        `SELECT status,instance_id FROM boss_agent_plugin_install_requests
         WHERE tenant_id=? AND user_id=? AND request_id=?`,
      ).get(principal.tenantId, principal.userId, requestId)
      if (!row) return pluginError('plugin-not-found')
      const facts = await this.readInstallStatus(principal, requestId, row.status, row.instance_id)
      return {
        ok: true,
        summary: facts.status === 'uncertain' ? '安装结果需要人工核对，请勿重复安装。' : '已读取安装状态。',
        facts,
        next: facts.status === 'uncertain' ? ['请稍后再次查询状态。'] : ['继续管理插件。'],
      }
    } catch (error) {
      return fail(error) as PluginCenterEnvelope<PluginInstallStatusFacts>
    }
  }

  async setEnabled(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    enabled: boolean,
    args: Record<string, unknown>,
  ): Promise<PluginCenterEnvelope<PluginSetEnabledFacts>> {
    try {
      assertNotForged(args)
      this.deps.owners.assertAdmin(principal)
      const instanceId = requiredText(args.instanceId ?? args.target, 'plugin-not-found')
      const profileId = requiredText(args.profileId, 'plugin-not-found')
      const expectedRevision = String(requiredText(args.expectedRevision, 'version-conflict'))
      const confirmationId = requiredText(args.confirmationId, 'confirmation-required')
      const nonce = requiredText(args.nonce, 'confirmation-required')
      // 参数快照与 requestConfirmation 保持同一组 canonical key（不含 nonce），
      // 否则哈希永远无法匹配（nonce 是 request 之后才产生的）。
      const params = canonicalPluginParams(args)
      const action = enabled ? 'plugin.enable' : 'plugin.disable'
      this.consumeConfirmation(
        principal, actor, confirmationId, nonce, action, instanceId, Number(expectedRevision) || 1, params,
      )
      const instance = this.deps.instances.get(principal, instanceId)
      if (instance.status === 'uncertain') return pluginError('uncertain-install-state')
      // REQ-PLG-007：启用前重核固定页面冲突（listBundles 行含插件声明 key）。
      const bundles = await this.bridge(principal).listBundles()
      this.deps.owners.assertAdmin(principal)
      const targetBundle = bundles.bundles?.find(row => row.name === instance.packageName)
      if (enabled && targetBundle && findProtectedPanelConflict(targetBundle.rows ?? []) !== null) {
        return this.withAdminWrite(principal, () => {
          this.audit(principal, 'plugin.page.conflict', false, 'page-conflict', {
            target: instance.packageName, instanceId,
          })
          return pluginError('page-conflict')
        })
      }
      // Harness 受控桥接：bundle 级启用/停用（管理组件由 Harness readOnlyReason 保护，
      // Boss Agent 固定插件 key 由上方冲突检查拦截）。
      if (targetBundle) {
        const bridgeOutcome = await this.bridge(principal)
          .setBundleEnabled(instance.packageName, enabled)
        this.deps.owners.assertAdmin(principal)
        if (!bridgeOutcome.ok) {
          const nativeCode = bridgeOutcome.errorCode ?? ''
          if (/management-required|read-only|readonly|not-removable|unknown/iu.test(nativeCode)) {
            return pluginError('plugin-incompatible')
          }
          return pluginError('installation-failed')
        }
      }
      const updated = this.withAdminWrite(principal, () => {
        const changed = this.deps.instances.setEnabled(principal, instanceId, enabled)
        this.audit(principal, enabled ? 'plugin.enabled' : 'plugin.disabled', true, null, {
          target: instanceId, profileId, instanceId, status: changed.status,
        })
        return changed
      })
      return {
        ok: true,
        summary: enabled ? `已启用插件 ${updated.packageName}。` : `已停用插件 ${updated.packageName}。`,
        facts: { instanceId, enabled, status: enabled ? 'enabled' : 'disabled' },
        next: ['插件状态已更新。'],
      }
    } catch (error) {
      return fail(error) as PluginCenterEnvelope<PluginSetEnabledFacts>
    }
  }

  async remove(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    args: Record<string, unknown>,
  ): Promise<PluginCenterEnvelope<PluginRemoveFacts>> {
    try {
      assertNotForged(args)
      this.deps.owners.assertAdmin(principal)
      const instanceId = requiredText(args.instanceId ?? args.target, 'plugin-not-found')
      const profileId = requiredText(args.profileId, 'plugin-not-found')
      const confirmationId = requiredText(args.confirmationId, 'confirmation-required')
      const nonce = requiredText(args.nonce, 'confirmation-required')
      if (args.confirmed !== true) throw new Error('confirmation-required')
      // 快照与确认卡 params 对齐：卡绑定 expectedRevision（UI 卡固定 '1'），args 缺省时按同一默认派生，
      // 否则 remove 的参数 hash 永不匹配（T10 联调发现）。
      const params = canonicalPluginParams({ ...args, expectedRevision: String(args.expectedRevision ?? '1') })
      this.consumeConfirmation(principal, actor, confirmationId, nonce, 'plugin.remove', instanceId, 1, params)
      const instance = this.deps.instances.get(principal, instanceId)
      // Harness 受控桥接：真实卸载代码包；管理组件被 Harness readOnlyReason 拒绝，
      // 该失败映射为 plugin-incompatible，Boss Agent 实例记录保持不变。
      const bridgeOutcome = await this.bridge(principal).removeBundle(instance.packageName)
      this.deps.owners.assertAdmin(principal)
      if (!bridgeOutcome.ok) {
        const nativeCode = bridgeOutcome.errorCode ?? ''
        if (/management-required|read-only|readonly|not-removable|unknown/iu.test(nativeCode)) {
          return pluginError('plugin-incompatible')
        }
        if (/timeout|econnreset|aborted|uncertain/iu.test(nativeCode)) return pluginError('uncertain-install-state')
        return pluginError('installation-failed')
      }
      this.withAdminWrite(principal, () => {
        this.deps.instances.remove(principal, instanceId)
        this.audit(principal, 'plugin.removed', true, null, { target: instanceId, profileId, instanceId })
      })
      return {
        ok: true,
        summary: '插件已从当前用户实例中卸载。',
        facts: { instanceId, removed: true },
        next: ['如需再次使用，请重新预览并安装。'],
      }
    } catch (error) {
      return fail(error) as PluginCenterEnvelope<PluginRemoveFacts>
    }
  }

  private bridge(principal: OwnerPrincipal): HarnessPluginBridge {
    return new HarnessPluginBridge(this.deps.runtime, () => {
      this.deps.owners.assertAdmin(principal)
    })
  }

  /**
   * 插件管理写的最终授权闸：外层 BEGIN IMMEDIATE 串行化并发禁用/降级，
   * 并在同一写事务内实时读取 principals。实例、安装状态与业务审计加入该
   * 事务（现有领域服务会嵌套 join），任一守卫失败整体回滚。
   */
  private withAdminWrite<T>(principal: OwnerPrincipal, write: () => T): T {
    return this.deps.storage.transaction((tx): unknown => {
      this.deps.owners.assertAdmin(principal, tx)
      return write()
    }) as T
  }

  private async readInstallStatus(
    principal: OwnerPrincipal,
    requestId: string,
    status: PluginInstallStatus,
    instanceId: string,
  ): Promise<PluginInstallStatusFacts> {
    if (status === 'installing') {
      const row = this.deps.storage.prepare<{ status: PluginInstallStatus; spec: string }>(
        `SELECT status,spec FROM boss_agent_plugin_install_requests
         WHERE tenant_id=? AND user_id=? AND request_id=?`,
      ).get(principal.tenantId, principal.userId, requestId)
      if (row && row.status !== 'installing') return {
        requestId, status: row.status,
        summary: row.status === 'uncertain' ? '安装结果需要人工核对。' : '安装状态已更新。',
      }
      // pending 状态经 Harness 真实清单核对（SEC-PLG-005：先查证再行动）。
      if (row?.spec) {
        const bundles = await this.bridge(principal).listBundles()
        this.deps.owners.assertAdmin(principal)
        const installed = bundles.bundles?.some(item => item.name === row.spec && item.installed === true)
        if (installed === true) {
          this.withAdminWrite(principal, () => {
            this.setInstallStatus(principal, requestId, 'installed-disabled')
          })
          return { requestId, status: 'installed-disabled', summary: '安装已完成，插件为停用状态。' }
        }
      }
    }
    return {
      requestId, status,
      summary: status === 'uncertain' ? '安装结果需要人工核对。' : `安装状态：${status}`,
    }
  }

  private setInstallStatus(principal: PluginInstancePrincipal, requestId: string, status: PluginInstallStatus): void {
    this.deps.storage.prepare(
      `UPDATE boss_agent_plugin_install_requests SET status=?,updated_at=?
       WHERE tenant_id=? AND user_id=? AND request_id=?`,
    ).run(status, this.deps.now().toISOString(), principal.tenantId, principal.userId, requestId)
  }

  private userBundles(principal: PluginInstancePrincipal, bundles: readonly unknown[]): PluginListFacts['bundles'] {
    const mine = this.deps.instances.list(principal)
    return bundles.map((raw): PluginListFacts['bundles'][number] => {
      const bundle = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw as Record<string, unknown>
        : {}
      // 真实 BundleInfo 行字段：name / version / description / enabled / error / rows[rowId,moduleName]（03-design §8.2）。
      const meta = bundle.meta && typeof bundle.meta === 'object' ? bundle.meta as Record<string, unknown> : {}
      const title = typeof meta.title === 'string' ? meta.title : undefined
      const metaDescription = typeof meta.description === 'string' ? meta.description : undefined
      const metaError = typeof meta.error === 'string' ? meta.error : undefined
      const managementError = bundle.error && typeof bundle.error === 'object' && typeof (bundle.error as Record<string, unknown>).code === 'string'
        ? String((bundle.error as Record<string, unknown>).code)
        : undefined
      const packageName = typeof bundle.name === 'string' && bundle.name !== '' ? bundle.name : undefined
      return {
      packageName: packageName ?? '未命名插件包',
      version: typeof bundle.version === 'string' ? bundle.version : undefined,
      description: metaDescription ?? (typeof bundle.description === 'string' ? bundle.description : undefined),
      enabled: bundle.enabled === true || mine.some((instance: { enabled: boolean; packageName: string }) => instance.enabled && packageName !== undefined && instance.packageName === packageName),
      problem: managementError ?? metaError ?? (typeof bundle.problem === 'string' ? bundle.problem : undefined),
      rows: Array.isArray(bundle.rows)
        ? bundle.rows.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object').map(row => ({
          id: typeof row.rowId === 'string' ? row.rowId : typeof row.id === 'string' ? row.id : 'unknown',
          title: typeof row.moduleName === 'string' ? row.moduleName : typeof row.title === 'string' ? row.title : '未命名插件',
          enabled: row.enabled === true,
          phase: typeof row.phase === 'string' ? row.phase : '',
          configurable: row.configurable === true,
        }))
        : [],
      }
    })
  }

  private readCapabilities(value: unknown): readonly PluginDataCapability[] {
    if (!Array.isArray(value)) return []
    return value.filter((item): item is PluginDataCapability => {
      if (!item || typeof item !== 'object') return false
      const capability = item as Record<string, unknown>
      const forbidden = ['tenantId', 'userId', 'principal', 'permissions', 'dataScopes', 'credential', 'password', 'token']
      return !forbidden.some(field => field in capability)
        && typeof capability.id === 'string'
        && ['read', 'write', 'destructive'].includes(String(capability.kind))
        && ['business-row', 'knowledge', 'connection-catalog', 'task'].includes(String(capability.resource))
        && typeof capability.explanation === 'string'
    })
  }

  private problems(value: Record<string, unknown>, capabilities: readonly PluginDataCapability[]): string[] {
    const problems: string[] = []
    if (Array.isArray(value.problems)) {
      for (const problem of value.problems) if (typeof problem === 'string') problems.push(problem)
    }
    if (capabilities.some(capability => /tenant|all data|skip scope|任何租户|所有数据|跳过范围/iu.test(capability.explanation))) {
      problems.push('plugin-capability-overbroad')
    }
    return problems
  }

  private consumeConfirmation(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    confirmationId: string,
    nonce: string,
    action: OwnerConfirmationAction,
    resourceId: string,
    resourceVersion: number,
    params: Record<string, unknown>,
  ): void {
    const row = this.deps.storage.prepare<{ status: string; expires_at: string }>(
      `SELECT status,expires_at FROM boss_agent_owner_confirmations
       WHERE confirmation_id=? AND tenant_id=? AND user_id=?`,
    ).get(confirmationId, principal.tenantId, principal.userId)
    if (!row || row.status !== 'approved') throw new Error('confirmation-required')
    if (Date.parse(row.expires_at) <= this.deps.now().getTime()) throw new Error('confirmation-expired')
    this.deps.owners.consumeConfirmationForPlugin(principal, actor, {
      confirmationId,
      nonce,
      actor,
      idempotencyKey: `plugin:${confirmationId}`,
      action,
      resourceId,
      resourceVersion,
      params,
    })
  }

  private async nativeRpc<T>(principal: OwnerPrincipal, method: string, args: unknown): Promise<{ ok: boolean; value?: T }> {
    // runtime.rpc 已解开 server-response 信封：成功时 value 即业务值，失败带 errorCode
    // （03-design §8.2）。此前误按双层 {result:{ok,value}} 解包，恒判失败。
    const result = await this.deps.runtime.rpc<T>(method, args, () => {
      this.deps.owners.assertAdmin(principal)
    })
    this.deps.owners.assertAdmin(principal)
    if (result.httpStatus !== 200 || result.errorCode !== undefined) return { ok: false }
    return { ok: true, value: result.value }
  }

  private audit(
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    context: Record<string, unknown>,
  ): void {
    const safe: Record<string, unknown> = {}
    for (const key of AUDIT_FIELDS) if (key in context) safe[key] = context[key]
    this.deps.audit(principal, action, allowed, denyCode, safe)
  }
}

/* 数据网关（T13）：插件只声明能力，所有企业数据访问经服务端受控网关。 */

export interface PluginDataAccessDeps {
  readonly owners: OwnerService
  readonly instances: PluginInstanceService
  /** 受控执行器（补正项 4）：缺省未注入时 dataAccess 只做能力判定与审计。 */
  readonly execute?: PluginDataExecutor
  readonly audit: (
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    context: Record<string, unknown>,
  ) => void
}

export interface PluginDataAccessResult {
  readonly ok: true
  readonly summary: string
  readonly facts: {
    readonly instanceId: string
    readonly capabilityId: string
    readonly resource: string
    readonly connectionRef: string | null
    readonly scopeDigest: string
  }
  readonly next: readonly string[]
}

export interface PluginGrantsFacts {
  readonly instanceId: string
  readonly grants: readonly PluginDataGrant[]
}

const FORBIDDEN_REQUEST_FIELDS = new Set([
  'tenantId', 'userId', 'principal', 'permissions', 'dataScopes',
  'credential', 'password', 'token', 'connectionId', 'sessionId',
])

function assertDataRequestShape(args: Record<string, unknown>): void {
  const nested = args.arguments
  if (nested !== undefined && (!nested || typeof nested !== 'object' || Array.isArray(nested))) {
    throw new Error('plugin-data-gateway-required')
  }
  const fields = [...FORBIDDEN_REQUEST_FIELDS]
  if (fields.some(field => field in args)) throw new Error('plugin-data-gateway-required')
  if (nested && fields.some(field => field in nested)) throw new Error('plugin-data-gateway-required')
}

function scopeDigest(principal: OwnerPrincipal, capabilityId: string, connectionRef: string | null): string {
  return createHash('sha256').update([
    principal.tenantId, principal.userId, capabilityId, connectionRef ?? '',
  ].join('\n')).digest('hex').slice(0, 16)
}

/** 由受控网关实现注入：走服务端派生身份的受控查询链，返回行级聚合结果。 */
export type PluginDataExecutor = (input: {
  readonly principal: OwnerPrincipal
  readonly actor: HumanOwnerActor
  readonly capabilityId: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly kind: PluginDataCapability['kind']
  readonly resource: string
  readonly connectionRef: string | null
}) => Promise<unknown>

export interface PluginDataAccessOptions {
  readonly execute?: PluginDataExecutor
}

export class PluginDataGateway {
  constructor(private readonly deps: PluginDataAccessDeps) {}

  private audit(
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    context: Record<string, unknown>,
  ): void {
    const safe: Record<string, unknown> = {}
    for (const key of AUDIT_FIELDS) if (key in context) safe[key] = context[key]
    this.deps.audit(principal, action, allowed, denyCode, safe)
  }

  async grants(
    principal: OwnerPrincipal,
    args: Record<string, unknown>,
  ): Promise<PluginCenterEnvelope<PluginGrantsFacts>> {
    try {
      assertNotForged(args)
      this.deps.owners.assertAdmin(principal)
      const instanceId = requiredText(args.instanceId, 'plugin-not-found')
      const grants = this.deps.instances.listGrants(principal, instanceId)
      return {
        ok: true,
        summary: grants.length === 0 ? '这个插件没有声明数据能力。' : `已读取 ${grants.length} 项数据能力。`,
        facts: { instanceId, grants },
        next: ['数据能力只描述用途；实际范围由登录会话派生。'],
      }
    } catch (error) {
      return fail(error) as PluginCenterEnvelope<PluginGrantsFacts>
    }
  }

  async dataAccess(
    principal: OwnerPrincipal,
    actor: HumanOwnerActor,
    args: Record<string, unknown>,
    options: PluginDataAccessOptions = {},
  ): Promise<PluginCenterEnvelope<{
    readonly instanceId: string
    readonly capabilityId: string
    readonly resource: string
    readonly connectionRef: string | null
    readonly scopeDigest: string
    readonly data?: unknown
  }>> {
    try {
      assertDataRequestShape(args)
      this.deps.owners.assertAdmin(principal)
      const capabilityId = requiredText(args.capabilityId, 'plugin-capability-denied')
      const found = this.deps.instances.findGrant(principal, capabilityId)
      if (!found) throw new Error('plugin-capability-denied')
      const digest = scopeDigest(principal, capabilityId, found.grant.connectionRef)
      this.audit(principal, 'plugin.data.access', true, null, {
        action: capabilityId, instanceId: found.instance.instanceId, status: 'granted',
      })
      let data: unknown = null
      const execute = options.execute ?? this.deps.execute
      if (execute) {
        try {
          data = await execute({
            principal, actor, capabilityId,
            arguments: (args.arguments ?? {}) as Readonly<Record<string, unknown>>,
            kind: found.grant.kind,
            resource: found.grant.resource,
            connectionRef: found.grant.connectionRef,
          })
          this.deps.owners.assertAdmin(principal)
        } catch (error) {
          if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
          // 执行失败同样落 plugin.data.denied 审计（fail-closed：不带数据细节出网关）。
          const code = pluginDataQueryErrorCode(error)
          if (code !== null) {
            try {
              this.audit(principal, 'plugin.data.denied', false, code, {
                action: capabilityId, instanceId: found.instance.instanceId,
              })
            } catch { /* 审计失败不掩盖拒绝结果 */ }
            return pluginError(code as PluginCenterErrorCode) as PluginCenterEnvelope<{ readonly instanceId: string; readonly capabilityId: string; readonly resource: string; readonly connectionRef: string | null; readonly scopeDigest: string }>
          }
          throw error
        }
      }
      return {
        ok: true,
        summary: '数据请求已通过插件数据网关，范围由登录身份派生。',
        facts: {
          instanceId: found.instance.instanceId,
          capabilityId,
          resource: found.grant.resource,
          connectionRef: found.grant.connectionRef,
          scopeDigest: digest,
        },
        ...(data !== null ? { data } : {}),
        next: ['返回结果已按当前用户的数据范围过滤。'],
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'plugin-capability-denied') {
        try {
          this.audit(principal, 'plugin.data.denied', false, 'plugin-capability-denied', {
            action: typeof args.capabilityId === 'string' ? args.capabilityId : 'unknown',
          })
        } catch { /* 审计失败不掩盖拒绝结果 */ }
      }
      return fail(error) as PluginCenterEnvelope<{
        readonly instanceId: string
        readonly capabilityId: string
        readonly resource: string
        readonly connectionRef: string | null
        readonly scopeDigest: string
        readonly data?: unknown
      }>
    }
  }
}

/** 受控插件中心审计入口：复用 Owner Web 的 AuditService，不写业务数据表。 */
export function appendOwnerAudit(
  storage: BossAgentStorage,
  principal: OwnerPrincipal,
  action: string,
  allowed: boolean,
  denyCode: string | null,
  context: Record<string, unknown>,
): void {
  const callId = randomUUID()
  const safe: Record<string, unknown> = { action }
  for (const key of AUDIT_FIELDS) if (key in context) safe[key] = context[key]
  if (denyCode !== null) safe.denyCode = denyCode
  new AuditService(storage).append(storage, {
    kind: allowed ? 'AUTHORIZED' : 'AUTH_DENIED',
    subject: principal.userId,
    tenant: principal.tenantId,
    toolName: `boss_agent_owner_${action}`,
    callId,
    rootCallId: callId,
    denyCode,
    message: allowed ? 'allowed' : denyCode,
    arguments: safe,
    snapshotAllowlist: { [`boss_agent_owner_${action}`]: Object.keys(safe) },
  }, new Date())
}
