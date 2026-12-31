import { randomUUID } from 'node:crypto'
import type { BossAgentStorage } from '@boss-agent/storage'
import type {
  PluginDataCapability,
  PluginDataGrant,
  UserPluginInstance,
  UserPluginInstanceStatus,
} from '@boss-agent/contracts'

export interface PluginInstancePrincipal {
  readonly tenantId: string
  readonly userId: string
}

export interface InstallPluginInstanceInput {
  readonly instanceId?: string
  readonly packageName: string
  readonly version: string
  readonly source: string
  readonly configRef?: string | null
  readonly credentialRef?: string | null
  readonly capabilities?: readonly PluginDataCapability[]
}

interface PluginInstanceRow {
  tenant_id: string
  user_id: string
  instance_id: string
  package_name: string
  version: string
  source: string
  enabled: number
  config_ref: string | null
  credential_ref: string | null
  status: UserPluginInstanceStatus
  installed_at: string
  updated_at: string
}

interface PluginGrantRow {
  capability_id: string
  kind: PluginDataCapability['kind']
  resource: PluginDataCapability['resource']
  connection_ref: string | null
  granted_at: string
}

const FORBIDDEN_CAPABILITY_FIELDS = new Set([
  'tenantId', 'userId', 'principal', 'permissions', 'dataScopes',
  'credential', 'password', 'token',
])

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{24,128}$/u
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u

function requiredText(value: unknown, code: string, maxLength = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) throw new Error(code)
  return value.trim()
}

function assertPrincipal(principal: PluginInstancePrincipal): void {
  requiredText(principal.tenantId, 'plugin-tenant-invalid', 128)
  requiredText(principal.userId, 'plugin-user-invalid', 128)
}

function validateCapability(input: PluginDataCapability): PluginDataCapability {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('plugin-capability-invalid')
  const raw = input as unknown as Record<string, unknown>
  if ([...FORBIDDEN_CAPABILITY_FIELDS].some(field => field in raw)) throw new Error('plugin-capability-forbidden-field')
  const id = requiredText(input.id, 'plugin-capability-id-invalid', 128)
  const explanation = requiredText(input.explanation, 'plugin-capability-explanation-invalid', 500)
  if (!['read', 'write', 'destructive'].includes(input.kind)) throw new Error('plugin-capability-kind-invalid')
  if (!['business-row', 'knowledge', 'connection-catalog', 'task'].includes(input.resource)) {
    throw new Error('plugin-capability-resource-invalid')
  }
  const forbiddenClaims = ['any tenant', 'all data', 'skip scope', '任何租户', '所有数据', '跳过范围']
  if (forbiddenClaims.some(claim => explanation.toLowerCase().includes(claim))) {
    throw new Error('plugin-capability-overbroad')
  }
  const connectionRef = input.connectionRef === undefined
    ? undefined
    : requiredText(input.connectionRef, 'plugin-capability-connection-invalid', 128)
  return {
    id,
    kind: input.kind,
    resource: input.resource,
    explanation,
    ...(connectionRef === undefined ? {} : { connectionRef }),
  }
}

function mapInstance(row: PluginInstanceRow): UserPluginInstance {
  return {
    tenantId: row.tenant_id,
    userId: row.user_id,
    instanceId: row.instance_id,
    packageName: row.package_name,
    version: row.version,
    source: row.source,
    enabled: row.enabled === 1,
    configRef: row.config_ref,
    credentialRef: row.credential_ref,
    status: row.status,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  }
}

function mapGrant(row: PluginGrantRow, instance: UserPluginInstance): PluginDataGrant {
  return {
    tenantId: instance.tenantId,
    userId: instance.userId,
    instanceId: instance.instanceId,
    capabilityId: row.capability_id,
    kind: row.kind,
    resource: row.resource,
    connectionRef: row.connection_ref,
    grantedAt: row.granted_at,
  }
}

/**
 * 用户级插件实例真相源。所有读写强制带 `(tenantId, userId)`；跨用户访问与
 * 实例不存在返回同一错误，避免泄露存在性。
 */
export class PluginInstanceService {
  constructor(
    private readonly storage: BossAgentStorage,
    private readonly now: () => Date = () => new Date(),
  ) {}

  install(principal: PluginInstancePrincipal, input: InstallPluginInstanceInput): UserPluginInstance {
    assertPrincipal(principal)
    const packageName = requiredText(input.packageName, 'plugin-package-invalid', 128)
    if (!IDENTIFIER_PATTERN.test(packageName)) throw new Error('plugin-package-invalid')
    const version = requiredText(input.version, 'plugin-version-invalid', 64)
    const source = requiredText(input.source, 'plugin-source-invalid', 256)
    const capabilities = (input.capabilities ?? []).map(validateCapability)
    const instanceId = input.instanceId ?? randomUUID()
    if (!INSTANCE_ID_PATTERN.test(instanceId)) throw new Error('plugin-instance-id-invalid')
    const at = this.now().toISOString()
    return this.storage.transaction((tx) => {
      const duplicate = tx.prepare(
        'SELECT instance_id FROM boss_agent_user_plugin_instances WHERE tenant_id=? AND user_id=? AND instance_id=?',
      ).get(principal.tenantId, principal.userId, instanceId)
      if (duplicate) throw new Error('plugin-instance-conflict')
      tx.prepare(
        `INSERT INTO boss_agent_user_plugin_instances
          (tenant_id,user_id,instance_id,package_name,version,source,enabled,
           config_ref,credential_ref,status,installed_at,updated_at)
         VALUES (?,?,?,?,?,?,0,?,?,'installed',?,?)`,
      ).run(
        principal.tenantId, principal.userId, instanceId, packageName, version, source,
        input.configRef ?? null, input.credentialRef ?? null, at, at,
      )
      for (const capability of capabilities) {
        tx.prepare(
          `INSERT INTO boss_agent_user_plugin_grants
            (tenant_id,user_id,instance_id,capability_id,kind,resource,connection_ref,granted_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        ).run(
          principal.tenantId, principal.userId, instanceId, capability.id, capability.kind,
          capability.resource, capability.connectionRef ?? null, at,
        )
      }
      return this.require(tx, principal, instanceId)
    })
  }

  list(principal: PluginInstancePrincipal): readonly UserPluginInstance[] {
    assertPrincipal(principal)
    return this.storage.prepare<PluginInstanceRow>(
      `SELECT * FROM boss_agent_user_plugin_instances
       WHERE tenant_id=? AND user_id=? AND status!='removed'
       ORDER BY installed_at DESC, instance_id`,
    ).all(principal.tenantId, principal.userId).map(mapInstance)
  }

  get(principal: PluginInstancePrincipal, instanceId: string): UserPluginInstance {
    assertPrincipal(principal)
    requiredText(instanceId, 'plugin-instance-id-invalid', 128)
    return this.require(this.storage, principal, instanceId)
  }

  /** 不存在与跨用户访问返回同一错误，且查询条件始终带当前用户键。 */
  private require(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: PluginInstancePrincipal,
    instanceId: string,
  ): UserPluginInstance {
    const row = storage.prepare<PluginInstanceRow>(
      `SELECT * FROM boss_agent_user_plugin_instances
       WHERE tenant_id=? AND user_id=? AND instance_id=? AND status!='removed'`,
    ).get(principal.tenantId, principal.userId, instanceId)
    if (!row) throw new Error('plugin-not-found')
    return mapInstance(row)
  }

  setEnabled(principal: PluginInstancePrincipal, instanceId: string, enabled: boolean): UserPluginInstance {
    assertPrincipal(principal)
    requiredText(instanceId, 'plugin-instance-id-invalid', 128)
    return this.storage.transaction((tx) => {
      this.require(tx, principal, instanceId)
      const at = this.now().toISOString()
      const status: UserPluginInstanceStatus = enabled ? 'enabled' : 'disabled'
      const changed = tx.prepare(
        `UPDATE boss_agent_user_plugin_instances
         SET enabled=?, status=?, updated_at=?
         WHERE tenant_id=? AND user_id=? AND instance_id=? AND status!='removed'`,
      ).run(enabled ? 1 : 0, status, at, principal.tenantId, principal.userId, instanceId)
      if (changed.changes !== 1) throw new Error('plugin-not-found')
      return this.require(tx, principal, instanceId)
    })
  }

  remove(principal: PluginInstancePrincipal, instanceId: string): UserPluginInstance {
    assertPrincipal(principal)
    requiredText(instanceId, 'plugin-instance-id-invalid', 128)
    return this.storage.transaction((tx) => {
      this.require(tx, principal, instanceId)
      const at = this.now().toISOString()
      tx.prepare(
        `UPDATE boss_agent_user_plugin_instances
         SET enabled=0, status='removed', updated_at=?
         WHERE tenant_id=? AND user_id=? AND instance_id=? AND status!='removed'`,
      ).run(at, principal.tenantId, principal.userId, instanceId)
      tx.prepare(
        'DELETE FROM boss_agent_user_plugin_grants WHERE tenant_id=? AND user_id=? AND instance_id=?',
      ).run(principal.tenantId, principal.userId, instanceId)
      return storageRowAsRemoved(this.requireRemoved(tx, principal, instanceId))
    })
  }

  private requireRemoved(
    storage: Pick<BossAgentStorage, 'prepare'>,
    principal: PluginInstancePrincipal,
    instanceId: string,
  ): PluginInstanceRow {
    const row = storage.prepare<PluginInstanceRow>(
      `SELECT * FROM boss_agent_user_plugin_instances
       WHERE tenant_id=? AND user_id=? AND instance_id=? AND status='removed'`,
    ).get(principal.tenantId, principal.userId, instanceId)
    if (!row) throw new Error('plugin-not-found')
    return row
  }

  setStatus(
    principal: PluginInstancePrincipal,
    instanceId: string,
    status: Extract<UserPluginInstanceStatus, 'failed' | 'uncertain' | 'installed'>,
  ): UserPluginInstance {
    assertPrincipal(principal)
    requiredText(instanceId, 'plugin-instance-id-invalid', 128)
    return this.storage.transaction((tx) => {
      this.require(tx, principal, instanceId)
      tx.prepare(
        `UPDATE boss_agent_user_plugin_instances SET status=?, updated_at=?
         WHERE tenant_id=? AND user_id=? AND instance_id=? AND status!='removed'`,
      ).run(status, this.now().toISOString(), principal.tenantId, principal.userId, instanceId)
      return this.require(tx, principal, instanceId)
    })
  }

  listGrants(principal: PluginInstancePrincipal, instanceId: string): readonly PluginDataGrant[] {
    assertPrincipal(principal)
    this.require(this.storage, principal, instanceId)
    return this.storage.prepare<PluginGrantRow>(
      `SELECT capability_id,kind,resource,connection_ref,granted_at
       FROM boss_agent_user_plugin_grants
       WHERE tenant_id=? AND user_id=? AND instance_id=? ORDER BY capability_id`,
    ).all(principal.tenantId, principal.userId, instanceId).map(row => mapGrant(row, {
      tenantId: principal.tenantId,
      userId: principal.userId,
      instanceId,
    } as UserPluginInstance))
  }

  findGrant(
    principal: PluginInstancePrincipal,
    capabilityId: string,
  ): { readonly instance: UserPluginInstance; readonly grant: PluginDataGrant } | null {
    assertPrincipal(principal)
    requiredText(capabilityId, 'plugin-capability-id-invalid', 128)
    const row = this.storage.prepare<PluginGrantRow & PluginInstanceRow>(`
      SELECT i.*, g.capability_id, g.kind, g.resource, g.connection_ref, g.granted_at
        FROM boss_agent_user_plugin_grants g
        JOIN boss_agent_user_plugin_instances i
          ON i.tenant_id=g.tenant_id AND i.user_id=g.user_id AND i.instance_id=g.instance_id
       WHERE g.tenant_id=? AND g.user_id=? AND g.capability_id=?
         AND i.status='enabled' AND i.enabled=1
       ORDER BY g.granted_at DESC LIMIT 1
    `).get(principal.tenantId, principal.userId, capabilityId)
    if (!row) return null
    const instance = mapInstance(row)
    return { instance, grant: mapGrant(row, instance) }
  }
}

function storageRowAsRemoved(row: PluginInstanceRow): UserPluginInstance {
  return mapInstance(row)
}
