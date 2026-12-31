/**
 * EIP P5 Boss Agent 接入引导单测：
 * - 六工具只产草案/提案，不改治理状态（治理推进必须经确认卡/确认回执）；
 * - 秘密通道纪律：config/草案载荷含 secret 形态字段即拒（butler-secret-channel-denied）；
 * - 流程状态持久化（0026 boss_agent_integration_flows）：状态机推进、中断恢复（activeFlow）、
 *   幂等（同一连接至多一个活跃流程）；
 * - mysql 连接创建强制凭证走 secret 字段（Vault 一次性写入，明文不落业务库）；
 * - 错误分类回显（classifiedMessage）为可操作修复建议。
 * 边界：不触达真实 mysql 实例（探活/发现集成在 tests/connector，P7 端到端）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HumanOwnerActor, OwnerConnection, OwnerPrincipal } from '@boss-agent/contracts'
import { CredentialVault } from '@boss-agent/credential-vault'
import { CallerContextRegistry } from '@boss-agent/identity'
import { OntologyService, bindContextResolver, createOntologyContext, type TrustedOntologyContext } from '@boss-agent/ontology'
import {
  IntegrationFlowService,
  OwnerConnectionService,
  OwnerOperationJournal,
  OwnerService,
  ReadOnlyConnectionExecutor,
  buildDraftFromDiscovery,
  discoverRelationships,
  type RateThresholds,
} from '@boss-agent/owner-web'
import type { ConnectorAdapter, SchemaSnapshot } from '@boss-agent/connector-core'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function publishableEntity(
  name: string,
  evidence: unknown = ['snapshot'],
  confidence = 0.9,
): Record<string, unknown> {
  return {
    entityTypeId: name,
    name,
    table: name,
    primaryKey: ['id'],
    properties: [{ name: 'id', column: 'id', type: 'bigint' }],
    evidence,
    confidence,
  }
}

function publishableDraft(name = 'product'): Record<string, unknown> {
  return { entityTypes: [publishableEntity(name)] }
}

function fixture(options: {
  mysqlAllowedHosts?: readonly string[]
  postgresAllowedHosts?: readonly string[]
  postgresAllowPrivateHosts?: boolean
  mysqlAllowPrivateHosts?: boolean
  /** 测试注入点：确定性假 adapter（R16 计数/权限拒绝路径）。 */
  sqlAdapterFactory?: (connection: OwnerConnection) => ConnectorAdapter & { closePool(): Promise<void> }
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-integration-flow-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const principal: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }
  const vault = CredentialVault.open(join(directory, 'credentials.db'), new FakeKms(), 'data-source')
  const connections = new OwnerConnectionService(
    owners,
    vault,
    new ReadOnlyConnectionExecutor({
      sqliteRoots: [directory],
      mysqlAllowedHosts: options.mysqlAllowedHosts ?? ['db.example.internal'],
      postgresAllowedHosts: options.postgresAllowedHosts ?? ['127.0.0.1'],
      postgresAllowPrivateHosts: options.postgresAllowPrivateHosts ?? true,
    }),
    new OwnerOperationJournal(storage),
  )
  const registry = new CallerContextRegistry()
  const ontology = new OntologyService({ storage })
  const integration = new IntegrationFlowService({
    storage,
    owners,
    connections,
    ontology,
    registry,
    mysql: {
      allowedHosts: options.mysqlAllowedHosts ?? ['db.example.internal'],
      allowPrivateHosts: options.mysqlAllowPrivateHosts ?? true,
    },
    postgres: {
      allowedHosts: options.postgresAllowedHosts ?? ['127.0.0.1'],
      allowPrivateHosts: options.postgresAllowPrivateHosts ?? true,
    },
    dataVault: vault,
    ...(options.sqlAdapterFactory ? { sqlAdapterFactory: options.sqlAdapterFactory } : {}),
    now: () => new Date('2026-11-17T00:00:00Z'),
  })
  cleanups.push(() => {
    vault.close()
    storage.close()
  })
  return { directory, storage, owners, connections, integration, ontology, registry, principal, vault }
}

describe('P5 Boss Agent 接入引导', () => {
  describe('秘密通道纪律', () => {
    it('connection config 含 secret 形态字段 → butler-secret-channel-denied（秘密只走 secret 字段）', async () => {
      const { integration, principal } = fixture()
      for (const key of ['password', 'Password', 'api_key', 'apiKey', 'accessToken', 'mySecretValue']) {
        await expect(integration.proposeConnection(principal, {
          connectionId: 'erp-mysql',
          type: 'mysql',
          config: { host: 'db.example.internal', [key]: 'plaintext' },
          secret: 'real-secret',
          idempotencyKey: `propose-${key}`,
          sessionId: 'butler-s1',
        })).rejects.toThrow('butler-secret-channel-denied')
      }
    })

    it('mapping 草案含 secret 形态字段 → butler-secret-channel-denied', () => {
      const { integration, principal } = fixture()
      expect(() => integration.proposeMapping(principal, {
        connectionId: 'erp-mysql',
        draft: {
          entityTypes: [{ name: 'product', evidence: ['sample'], confidence: 0.9, dbPassword: 'x' }],
        },
        sessionId: 'butler-s1',
      })).toThrow('butler-secret-channel-denied')
    })

    it('mysql 连接缺 secret 字段 → 用户话术（明文不进 config；接入面报错走分类翻译）', async () => {
      const { integration, principal } = fixture()
      await expect(integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        idempotencyKey: 'propose-no-secret',
        sessionId: 'butler-s1',
      })).rejects.toThrow('缺少数据库密码')
    })
  })

  describe('proposeConnection：连接草稿（不改治理状态）', () => {
    it('创建 draft 连接 + 活跃流程；连接未 enable（治理推进走确认卡）', async () => {
      const { integration, owners, principal } = fixture()
      const result = await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'mysql-secret',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s1',
      })
      const record = result as { flow: { flowId: string; step: string; status: string }; connection: { status: string } }
      expect(record.flow).toMatchObject({ step: 'connection-proposed', status: 'proposed' })
      expect(record.connection.status).toBe('draft')
      const connection = owners.getConnection(principal, 'erp-mysql')
      expect(connection?.status).toBe('draft')
    })

    it('幂等：同一连接重复 propose 返回既有活跃流程（不建第二条）', async () => {
      const { integration, storage, principal } = fixture()
      const first = await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'mysql-secret',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s1',
      })
      // 同一连接 + 同一幂等键：连接层幂等（journal replay），流程唯一
      const second = await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'mysql-secret',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s2',
      })
      const firstFlow = (first as { flow: { flowId: string } }).flow
      const secondFlow = (second as { flow: { flowId: string } }).flow
      expect(secondFlow.flowId).toBe(firstFlow.flowId)
      const active = storage.prepare<Record<string, unknown>>(
        "SELECT COUNT(*) AS n FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=? AND status NOT IN ('published','failed')",
      ).get('tenant-a', 'erp-mysql') as { n: number }
      expect(active.n).toBe(1)
    })

    it('propose 后自动建启用审批草案（approvalRequired 有实卡可批）；重提复用未决草案不重复建', async () => {
      const { integration, storage, principal } = fixture()
      const first = await integration.proposeConnection(principal, {
        connectionId: 'erp-pg',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 5432, database: 'erp', user: 'ro' },
        secret: 'pg-secret',
        idempotencyKey: 'propose-pg-1',
        sessionId: 'butler-s1',
      })
      const draftRow = storage.prepare<Record<string, unknown>>(
        "SELECT draft_id, kind, resource_id, status FROM boss_agent_owner_butler_drafts WHERE tenant_id=? AND resource_id=?",
      ).get('tenant-a', 'erp-pg') as Record<string, unknown>
      expect(draftRow).toBeDefined()
      expect(draftRow['kind']).toBe('connection.enable')
      expect(draftRow['status']).toBe('draft')
      const approval = (first as { approvalDraft: { draftId: string } }).approvalDraft
      expect(approval.draftId).toBe(String(draftRow['draft_id']))
      // 重提（新幂等键）：草案覆写 + 未决审批卡复用，不产生第二张卡
      // （凭证不变——vault put 语义是"已存在即比对"，改密码走 rotate）
      const second = await integration.proposeConnection(principal, {
        connectionId: 'erp-pg',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 55435, database: 'erp', user: 'ro' },
        secret: 'pg-secret',
        idempotencyKey: 'propose-pg-2',
        sessionId: 'butler-s1',
      })
      const secondApproval = (second as { approvalDraft: { draftId: string } }).approvalDraft
      expect(secondApproval.draftId).toBe(String(draftRow['draft_id']))
      const draftCount = storage.prepare<Record<string, unknown>>(
        'SELECT COUNT(*) AS n FROM boss_agent_owner_butler_drafts WHERE tenant_id=? AND resource_id=?',
      ).get('tenant-a', 'erp-pg') as { n: number }
      expect(draftCount.n).toBe(1)
      const updated = storage.prepare<Record<string, unknown>>(
        'SELECT config_json FROM boss_agent_owner_connections WHERE tenant_id=? AND connection_id=?',
      ).get('tenant-a', 'erp-pg') as { config_json: string }
      expect(updated.config_json).toContain('55435')
    })

    it('同 ID 草案重提即原地覆写（不再撞唯一约束）；已启用连接拒绝覆写', async () => {
      const { integration, owners, storage, principal } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-pg',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 5432, database: 'erp', user: 'ro' },
        secret: 'pg-secret',
        idempotencyKey: 'propose-pg-a',
        sessionId: 'butler-s1',
      })
      // 同 ID 换配置重提：draft 状态允许原地更新，不报 UNIQUE constraint
      await integration.proposeConnection(principal, {
        connectionId: 'erp-pg',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 55435, database: 'erp2', user: 'ro' },
        secret: 'pg-secret',
        idempotencyKey: 'propose-pg-b',
        sessionId: 'butler-s1',
      })
      const connection = owners.getConnection(principal, 'erp-pg')
      expect(connection?.config).toMatchObject({ port: 55435, database: 'erp2' })
      // 启用后不允许覆写（治理状态不可由接入面回退/篡改）：走审批草案链
      const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'owner-session-1' }
      const draftRow = storage.prepare<Record<string, unknown>>(
        "SELECT draft_id FROM boss_agent_owner_butler_drafts WHERE tenant_id=? AND resource_id=? AND status='draft'",
      ).get('tenant-a', 'erp-pg') as { draft_id: string }
      owners.decideButlerDraft(principal, actor, { draftId: draftRow.draft_id, approved: true })
      expect(owners.getConnection(principal, 'erp-pg')?.status).toBe('enabled')
      await expect(integration.proposeConnection(principal, {
        connectionId: 'erp-pg',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 55435, database: 'erp3', user: 'ro' },
        secret: 'pg-secret',
        idempotencyKey: 'propose-pg-c',
        sessionId: 'butler-s1',
      })).rejects.toThrow('已经启用或停用过')
    })

    it('秘密明文不落业务库', async () => {
      const { directory, integration, principal } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'super-secret-mysql-password',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s1',
      })
      expect(readFileSync(join(directory, 'owner.db'), 'utf8')).not.toContain('super-secret-mysql-password')
    })
  })

  describe('testConnection：后台探活 + 分类错误', () => {
    it('白名单为空 → fail-closed 且流程 failed，错误分类为可操作修复建议', async () => {
      const { integration, principal, storage } = fixture({ mysqlAllowedHosts: [] })
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'mysql-secret',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s1',
      })
      await expect(integration.testConnection(principal, { connectionId: 'erp-mysql', idempotencyKey: 'test-1' }))
        .rejects.toThrow('数据库白名单')
      const flow = integration.activeFlow(principal, 'erp-mysql')
      expect(flow).toBeNull() // failed 为终态
      const row = storage.prepare<Record<string, unknown>>(
        "SELECT status, last_error FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?",
      ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
      expect(row['status']).toBe('failed')
      expect(String(row['last_error'])).toContain('Boss Agent 数据库白名单')
    })

    it('无活跃流程直接探活 → integration-flow-step-required', async () => {
      const { integration, principal } = fixture()
      await expect(integration.testConnection(principal, { connectionId: 'ghost', idempotencyKey: 't1' }))
        .rejects.toThrow('integration-flow-step-required')
    })

    it('私网放行是部署级开关：deployment ON 时 127.0.0.1 不被误判私网（错误落到真实探针层）', async () => {
      // 2026-11-17 事故：私网双重设卡（deployment && config.allowPrivate）导致
      // 127.0.0.1 的本机库全部错杀成"私网地址未获许可"，真实错误（如密码不对）
      // 被掩盖。deployment ON → 不再看 config.allowPrivate → 探针真实出网。
      const { integration, principal } = fixture({ postgresAllowPrivateHosts: true })
      await integration.proposeConnection(principal, {
        connectionId: 'erp-pg',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 55435, database: 'boss_agent_erp', user: 'postgres' },
        secret: 'wrong-password',
        idempotencyKey: 'propose-pg1',
        sessionId: 'butler-s1',
      })
      await expect(integration.testConnection(principal, { connectionId: 'erp-pg', idempotencyKey: 'test-pg1' }))
        .rejects.toThrow(/认证失败|网络不可达/) // 不应是"私网地址未获许可"
    })

    it('deployment OFF → 私网 fail-closed（错误分类为可操作修复建议）', async () => {
      const { integration, principal } = fixture({ postgresAllowPrivateHosts: false })
      await integration.proposeConnection(principal, {
        connectionId: 'erp-pg2',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 55435, database: 'boss_agent_erp', user: 'postgres' },
        secret: 'any-secret',
        idempotencyKey: 'propose-pg2',
        sessionId: 'butler-s1',
      })
      await expect(integration.testConnection(principal, { connectionId: 'erp-pg2', idempotencyKey: 'test-pg2' }))
        .rejects.toThrow('私网地址未获许可')
    })

    it('同一连接探活失败一次即终态（failed）——失败不重置流程，Boss Agent 不得反复重试', async () => {
      const { integration, principal, storage } = fixture({ postgresAllowPrivateHosts: false })
      await integration.proposeConnection(principal, {
        connectionId: 'erp-pg3',
        type: 'postgres',
        config: { host: '127.0.0.1', port: 55435, database: 'boss_agent_erp', user: 'postgres' },
        secret: 'any-secret',
        idempotencyKey: 'propose-pg3',
        sessionId: 'butler-s1',
      })
      await expect(integration.testConnection(principal, { connectionId: 'erp-pg3', idempotencyKey: 't-a' }))
        .rejects.toThrow('私网地址未获许可')
      // failed 为终态：再次探活同一连接被拒（约定：一次失败即报告，不重试）
      await expect(integration.testConnection(principal, { connectionId: 'erp-pg3', idempotencyKey: 't-b' }))
        .rejects.toThrow('integration-flow-step-required')
      const row = storage.prepare<Record<string, unknown>>(
        'SELECT status FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?',
      ).get('tenant-a', 'erp-pg3') as Record<string, unknown>
      expect(row['status']).toBe('failed')
    })
  })

  describe('proposeMapping：AI 草案（附证据与置信度，不改治理状态）', () => {
    async function proposedFixture() {
      const fx = fixture()
      await fx.integration.proposeConnection(fx.principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'mysql-secret',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s1',
      })
      // 直接推进到 schema-discovered（探活/发现需真实 mysql，单测以状态机直达覆盖映射链）
      fx.storage.prepare(
        "UPDATE boss_agent_integration_flows SET status='testing', step='schema-discovered' WHERE tenant_id=? AND connection_id=?",
      ).run('tenant-a', 'erp-mysql')
      return fx
    }

    it('证据/置信度校验：缺证据或置信度越界即拒', async () => {
      const { integration, principal } = await proposedFixture()
      expect(() => integration.proposeMapping(principal, {
        connectionId: 'erp-mysql',
        draft: { entityTypes: [{ name: 'product', confidence: 0.9 }] },
        sessionId: 'butler-s1',
      })).toThrow('mapping-draft-evidence-required')
      expect(() => integration.proposeMapping(principal, {
        connectionId: 'erp-mysql',
        draft: { entityTypes: [{ name: 'product', evidence: ['sample'], confidence: 1.5 }] },
        sessionId: 'butler-s1',
      })).toThrow('mapping-draft-confidence-invalid')
    })

    it('合法草案落库（AI 列与验证列分离）并推进到 mapping-proposed', async () => {
      const { integration, storage, principal } = await proposedFixture()
      const result = integration.proposeMapping(principal, {
        connectionId: 'erp-mysql',
        draft: {
          entityTypes: [publishableEntity('product', [{ kind: 'data_sample', source: 'information_schema', detail: '列对齐' }], 0.92)],
        },
        sessionId: 'butler-s1',
      })
      expect(result).toMatchObject({ accepted: true, aiGenerated: true })
      const row = storage.prepare<Record<string, unknown>>(
        "SELECT status, step, ontology_draft_json, verification_json FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?",
      ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
      expect(row['step']).toBe('mapping-proposed')
      const draft = JSON.parse(String(row['ontology_draft_json'])) as Record<string, unknown>
      expect(Array.isArray(draft['entityTypes'])).toBe(true)
      // AI 草案落 AI 列，不污染验证列
      expect(row['verification_json']).toBeNull()
    })

    it('结构快照主键 + columnName 可作为发布依据；部分实体可发布时不阻断整份草案', async () => {
      const { integration, storage, principal } = await proposedFixture()
      storage.prepare(
        'INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run('snap-pk', 'tenant-a', 'erp-mysql', 'mysql', 'erp', JSON.stringify({
        tables: [{ name: 'Product', primaryKey: ['product_code'] }],
      }), 1, '2026-11-17T00:00:00.000Z', '2026-11-17T00:00:00.000Z')

      const validWithoutExplicitPk = {
        entityTypeId: 'product', name: 'Product', table: 'product',
        properties: [{ name: 'productCode', columnName: 'product_code', dataType: 'varchar' }],
        evidence: ['snapshot'], confidence: 0.9,
      }
      const invalid = {
        entityTypeId: 'ghost', name: 'Ghost', properties: [{ name: 'id', column: 'id' }],
        evidence: ['snapshot'], confidence: 0.9,
      }
      integration.proposeMapping(principal, {
        connectionId: 'erp-mysql',
        draft: { entityTypes: [validWithoutExplicitPk, invalid] },
        sessionId: 'butler-s1',
      })
      const flow = integration.activeFlow(principal, 'erp-mysql')!
      expect(flow.publishReady).toBe(true)
      expect(flow.publishIssues).toEqual([])
      const storedEntities = flow.ontologyDraft!['entityTypes'] as Record<string, unknown>[]
      expect(storedEntities[0]?.['primaryKey']).toEqual(['productCode'])
    })

    it('历史坏草案在 flows 读接口返回不可发布原因，供审批 dock 禁用发布按钮', async () => {
      const { integration, storage, principal } = await proposedFixture()
      storage.prepare(
        "UPDATE boss_agent_integration_flows SET status='mapped', step='mapping-proposed', ontology_draft_json=? WHERE tenant_id=? AND connection_id=?",
      ).run(JSON.stringify({
        entityTypes: [{ name: 'ghost', evidence: ['snapshot'], confidence: 0.9 }],
      }), 'tenant-a', 'erp-mysql')
      const flow = integration.activeFlow(principal, 'erp-mysql')!
      expect(flow.publishReady).toBe(false)
      expect(flow.publishIssues?.[0]).toContain('ghost')
      expect(flow.publishIssues?.[0]).toContain('缺物理表')
    })

    // W2 落地验证：确定性引擎在 ERP 黄金数据集上的输出，必须能原样作为 proposeMapping 的入参
    // （不额外包装证据/置信度），否则「Engine 输出即 materializeDraft 输入」（规范 §9）不成立。
    it('W2 引擎草案（ERP 黄金数据集回放）可直接通过 proposeMapping 卫生检查并落库', async () => {
      const { integration, storage, principal } = await proposedFixture()
      const dir = new URL('../fixtures/ontology-generation/erp-demo-2026-11-24/', import.meta.url)
      const readJson = <T>(file: string): T => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as T
      const dataset = readJson<{ thresholds: RateThresholds }>('dataset.json')
      const snapshot = readJson<SchemaSnapshot>('schema-snapshot.json')
      const recording = readJson<Record<string, Record<string, unknown> | null>>('profile-recording.json')
      const thresholds: RateThresholds = {
        keyUniquenessMin: dataset.thresholds.keyUniquenessMin,
        matchRateRequiredMin: dataset.thresholds.matchRateRequiredMin,
        matchRateOptionalMin: dataset.thresholds.matchRateOptionalMin,
        nullRateMaxRequired: dataset.thresholds.nullRateMaxRequired,
        minSampleRows: dataset.thresholds.minSampleRows,
      }
      const discovery = await discoverRelationships(snapshot, async (sql) => {
        if (!(sql in recording)) throw new Error(`recording-miss:${sql}`)
        return recording[sql]!
      }, { thresholds })
      const draft = buildDraftFromDiscovery(snapshot, discovery, { sourceId: 'boss-agent-erp-pg', thresholds })

      const result = integration.proposeMapping(principal, {
        connectionId: 'erp-mysql',
        draft: draft as unknown as Record<string, unknown>,
        sessionId: 'butler-s1',
      })
      expect(result).toMatchObject({ accepted: true, aiGenerated: true })

      const row = storage.prepare<Record<string, unknown>>(
        "SELECT step, ontology_draft_json FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?",
      ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
      expect(row['step']).toBe('mapping-proposed')
      const stored = JSON.parse(String(row['ontology_draft_json'])) as { relationshipTypes: unknown[] }
      expect(stored.relationshipTypes).toHaveLength(discovery.accepted.length)

      // accepted ≠ published（主用户 2026-11-24 约束）：引擎判定的 accepted 只说明
      // 「通过自动证据门槛」，草案落库不等于发布——不产生任何本体版本，流程仍停在
      // mapping-proposed，必须再走 Owner Review + 确认卡才能发布。
      const versions = storage.prepare<Record<string, unknown>>(
        'SELECT COUNT(*) AS n FROM boss_agent_ontology_versions',
      ).get() as { n: number }
      expect(versions.n).toBe(0)
    })

    // W1-P0（ADR-0010 §2.5/D6）：已发布流程不得经普通流程回退。
    // 回退会覆写草案 → 全量重物化 → 撞 UNIQUE(tenant,name) → 流程卡在 mapping-proposed。
    for (const publishedStep of ['ontology-published', 'capabilities-published'] as const) {
      it(`已发布流程（${publishedStep}）再提草案 → integration-flow-revision-required，草案与步骤均不变`, async () => {
        const { integration, storage, principal } = await proposedFixture()
        const originalDraft = { entityTypes: [{ name: 'published', evidence: ['snapshot'], confidence: 0.9 }] }
        storage.prepare(
          "UPDATE boss_agent_integration_flows SET status='mapped', step=?, ontology_draft_json=? WHERE tenant_id=? AND connection_id=?",
        ).run(publishedStep, JSON.stringify(originalDraft), 'tenant-a', 'erp-mysql')

        expect(() => integration.proposeMapping(principal, {
          connectionId: 'erp-mysql',
          draft: { entityTypes: [{ name: 'overwrite', evidence: ['snapshot'], confidence: 0.9 }] },
          sessionId: 'butler-s1',
        })).toThrow(`integration-flow-revision-required:${publishedStep}`)

        const row = storage.prepare<Record<string, unknown>>(
          "SELECT status, step, ontology_draft_json FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?",
        ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
        expect(row['step']).toBe(publishedStep)
        expect(row['status']).toBe('mapped')
        // 关键：草案未被覆写（覆写才是「发布事务必失败」的起点）
        expect(JSON.parse(String(row['ontology_draft_json']))).toEqual(originalDraft)
      })
    }

    it('发布前的跳步容忍不受影响（前置步骤缺失仍可推进到 mapping-proposed）', async () => {
      const { integration, storage, principal } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'mysql-secret',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s1',
      })
      // 流程停在 connection-proposed（跳过了 test/discover），proposeMapping 仍应放行
      const result = integration.proposeMapping(principal, {
        connectionId: 'erp-mysql',
        draft: publishableDraft(),
        sessionId: 'butler-s1',
      })
      expect(result).toMatchObject({ accepted: true })
      const row = storage.prepare<Record<string, unknown>>(
        "SELECT step FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?",
      ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
      expect(row['step']).toBe('mapping-proposed')
    })
  })

  // 草案审阅面板（Owner 侧）：改过的草案只回写草案 JSON，不推进也不回退流程——
  // 「排除/改名/换目标」因此不需要任何新的流程状态，发布仍走同一张确认卡。
  describe('saveDraftFromPanel：面板改草案只回写草案（不推进流程）', () => {
    const originalDraft = {
      entityTypes: [
        { entityTypeId: 'orders', name: 'orders', table: 'orders', primaryKey: ['id'], properties: [{ name: 'id', column: 'id', type: 'bigint' }], evidence: ['snapshot'], confidence: 0.95 },
        { entityTypeId: 'legacy_customer_ref', name: 'legacy_customer_ref', table: 'legacy_customer_ref', primaryKey: ['id'], properties: [{ name: 'id', column: 'id', type: 'bigint' }], evidence: ['snapshot'], confidence: 0.35 },
      ],
      relationshipTypes: [{
        relationshipTypeId: 'orders__customer_id__legacy_customer_ref',
        fromEntityTypeId: 'orders',
        toEntityTypeId: 'legacy_customer_ref',
        evidence: ['naming'],
        joinEvidence: { fromColumns: ['customer_id'], toColumns: ['cust_code'], toTable: 'legacy_customer_ref' },
      }],
      skipped: [],
      openIssues: [],
    }

    async function editableFixture() {
      const fx = fixture()
      await fx.integration.proposeConnection(fx.principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 'mysql-secret',
        idempotencyKey: 'propose-1',
        sessionId: 'butler-s1',
      })
      fx.storage.prepare(
        "UPDATE boss_agent_owner_connections SET status='enabled' WHERE tenant_id=? AND connection_id=?",
      ).run('tenant-a', 'erp-mysql')
      fx.storage.prepare(
        "UPDATE boss_agent_integration_flows SET status='testing', step='schema-discovered' WHERE tenant_id=? AND connection_id=?",
      ).run('tenant-a', 'erp-mysql')
      fx.integration.proposeMapping(fx.principal, {
        connectionId: 'erp-mysql',
        draft: structuredClone(originalDraft),
        sessionId: 'butler-s1',
      })
      return fx
    }

    function draftRow(storage: ReturnType<typeof fixture>['storage']): Record<string, unknown> {
      return storage.prepare<Record<string, unknown>>(
        "SELECT step, ontology_draft_json FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?",
      ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
    }

    it('排除实体后回写：实体与关系减少、排除项进 skipped、流程仍停在 mapping-proposed', async () => {
      const { integration, storage, principal } = await editableFixture()
      const edited = {
        ...structuredClone(originalDraft),
        entityTypes: originalDraft.entityTypes.filter((entity) => entity.entityTypeId !== 'legacy_customer_ref'),
        relationshipTypes: [],
        skipped: [{ item: 'legacy_customer_ref', reason: '[owner-excluded] 你在草案审阅中排除的实体' }],
      }
      const result = integration.saveDraftFromPanel(principal, { connectionId: 'erp-mysql', draft: edited })
      expect(result).toEqual({ saved: true, entityTypes: 1, relationshipTypes: 0, skipped: 1 })
      const row = draftRow(storage)
      expect(row['step']).toBe('mapping-proposed')
      expect(JSON.parse(String(row['ontology_draft_json']))).toEqual(edited)
    })

    it('reintegrateDraft：把落库的旧 AI 形态按结构快照重新识别，不推进流程', async () => {
      const { integration, storage, principal } = await editableFixture()
      storage.prepare(
        'INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run('snap-reidentify', 'tenant-a', 'erp-mysql', 'mysql', 'erp', JSON.stringify({
        tables: [{ name: 'orders', primaryKey: ['id'] }, { name: 'legacy_customer_ref', primaryKey: ['cust_code'] }],
      }), 2, '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')
      storage.prepare(
        "UPDATE boss_agent_integration_flows SET ontology_draft_json=? WHERE tenant_id=? AND connection_id=?",
      ).run(JSON.stringify({
        entityTypes: [
          { name: 'CustomerOrder', confidence: 0.9, evidence: ['erp.orders 表，PK id(bigint)'] },
          { name: 'LegacyCustomerRef', confidence: 0.8, evidence: ['erp.legacy_customer_ref 表，PK cust_code(char)'] },
        ],
        properties: [
          { entityType: 'CustomerOrder', name: 'id', columnName: 'id', evidence: 'erp.orders.id bigint PK', confidence: 0.95 },
          { entityType: 'LegacyCustomerRef', name: 'custCode', columnName: 'cust_code', evidence: 'erp.legacy_customer_ref.cust_code char PK', confidence: 0.9 },
        ],
        relationships: [{
          name: 'CustomerOrder.customerId -> LegacyCustomerRef.custCode',
          source: 'CustomerOrder', target: 'LegacyCustomerRef', cardinality: 'many-to-one',
          join: { fromColumn: 'erp.orders.customer_id', toColumn: 'erp.legacy_customer_ref.cust_code' },
          evidence: ['naming'], confidence: 0.7,
        }],
        skipped: [{ item: 'CustomerOrder', reason: '草案缺物理表（table），无法映射，已跳过' }],
      }), 'tenant-a', 'erp-mysql')

      const result = integration.reintegrateDraft(principal, 'erp-mysql')
      expect(result).toEqual({ reidentified: true, changed: true, entityTypes: 2, relationshipTypes: 1 })
      const stored = JSON.parse(String(draftRow(storage)['ontology_draft_json'])) as Record<string, unknown>
      const entities = stored['entityTypes'] as Array<Record<string, unknown>>
      expect(entities.map(entity => entity['table'])).toEqual(['orders', 'legacy_customer_ref'])
      expect(entities.map(entity => entity['primaryKey'])).toEqual([['id'], ['custCode']])
      expect((stored['skipped'] as unknown[]).length).toBe(0)
      const relation = (stored['relationshipTypes'] as Array<Record<string, unknown>>)[0]!
      expect(relation).toMatchObject({
        fromEntityTypeId: 'CustomerOrder', toEntityTypeId: 'LegacyCustomerRef', cardinality: 'N:1',
        joinEvidence: { fromColumns: ['customer_id'], toColumns: ['cust_code'] },
      })
      expect(draftRow(storage)['step']).toBe('mapping-proposed')
    })

    it('面板与 AI 通道同一套卫生判据：缺证据或含 secret 形态字段一律拒绝且草案不变', async () => {
      const { integration, storage, principal } = await editableFixture()
      expect(() => integration.saveDraftFromPanel(principal, {
        connectionId: 'erp-mysql',
        draft: { entityTypes: [{ name: 'product', confidence: 0.9 }] },
      })).toThrow('mapping-draft-evidence-required')
      expect(() => integration.saveDraftFromPanel(principal, {
        connectionId: 'erp-mysql',
        draft: { ...structuredClone(originalDraft), dbPassword: 'x' },
      })).toThrow('butler-secret-channel-denied')
      expect(JSON.parse(String(draftRow(storage)['ontology_draft_json']))).toEqual(originalDraft)
    })

    it('已发布流程不接受草案回写（revision-required 语义，不静默吞写）', async () => {
      const { integration, storage, principal } = await editableFixture()
      storage.prepare(
        "UPDATE boss_agent_integration_flows SET status='published', step='ontology-published' WHERE tenant_id=? AND connection_id=?",
      ).run('tenant-a', 'erp-mysql')
      expect(() => integration.saveDraftFromPanel(principal, {
        connectionId: 'erp-mysql',
        draft: structuredClone(originalDraft),
      })).toThrow('integration-flow-step-required:mapping-proposed')
      expect(JSON.parse(String(draftRow(storage)['ontology_draft_json']))).toEqual(originalDraft)
    })
  })

  describe('publishOntology：发布必须携带确认回执（治理状态唯一入口）', () => {
    it('确认回执缺失/无效 → 拒绝发布（Ontology 版本不产生）', async () => {
      const { integration, principal, storage } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 's',
        idempotencyKey: 'p1',
        sessionId: 's1',
      })
      await expect(integration.publishOntology(principal, {
        connectionId: 'erp-mysql',
        entityTypeIds: [],
        relationshipTypeIds: [],
        metricIds: [],
        confirmation: { confirmedBy: 'owner-a', confirmationHash: '' },
      })).rejects.toThrow()
      const versionRows = storage.prepare<Record<string, unknown>>(
        'SELECT COUNT(*) AS n FROM boss_agent_ontology_versions',
      ).get() as { n: number }
      expect(versionRows.n).toBe(0)
    })

    it('面板链 publishOntologyFromDraft：流程未到 mapping-proposed → 拒绝', async () => {
      const { integration, principal, owners } = fixture()
      const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }
      // 没有任何流程 → integration-flow-not-found
      await expect(integration.publishOntologyFromDraft(principal, {
        connectionId: 'erp-none', actor,
        confirmationId: 'c1', nonce: 'n1', confirmedBy: 'owner-a',
      })).rejects.toThrow()
      void owners
    })

    it('面板链：确认卡未批准 → 消费拒绝（发布不落库）', async () => {
      const { integration, principal, storage } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 's',
        idempotencyKey: 'p1',
        sessionId: 's1',
      })
      // 出卡（真人 UI 通道）但不批准 → consumeOntologyPublishConfirmation 拒绝
      const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }
      expect(() => owners.consumeOntologyPublishConfirmation(principal, {
        actor, confirmationId: 'no-such-card', nonce: 'n', connectionId: 'erp-mysql',
      })).toThrow()
      const versionRows = storage.prepare<Record<string, unknown>>(
        'SELECT COUNT(*) AS n FROM boss_agent_ontology_versions',
      ).get() as { n: number }
      expect(versionRows.n).toBe(0)
    })

    it('确认卡出卡锚定：流程未到 mapping-proposed → confirmation-request 拒绝', async () => {
      const { integration, principal, owners } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 's',
        idempotencyKey: 'p1',
        sessionId: 's1',
      })
      // 连接存在（草案态），但流程未到 mapping-proposed → 出卡被拒
      const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }
      expect(() => owners.requestConfirmation(principal, actor, {
        action: 'ontology.publish',
        resourceId: 'erp-mysql',
        resourceVersion: 1,
        params: { connectionId: 'erp-mysql' },
      })).toThrow('integration-flow-step-required:mapping-proposed')
    })

    it('流程未到 mapping-proposed → integration-flow-step-required', async () => {
      const { integration, principal } = fixture()
      await expect(integration.publishOntology(principal, {
        connectionId: 'erp-mysql',
        entityTypeIds: ['e1'],
        relationshipTypeIds: [],
        metricIds: [],
        confirmation: { confirmedBy: 'owner-a', confirmationHash: 'a'.repeat(64) },
      })).rejects.toThrow('integration-flow-step-required:mapping-proposed')
    })
  })

  describe('publishOntologyFromDraft：发布事务（R11 失败回滚 / 不烧卡 / 可重试）', () => {
    const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }

    /** 物化/发布不需要真实数据面：探针全部失败 → 关系跳过，实体照常落库（本组只验事务与卡语义）。 */
    function seedContext(): TrustedOntologyContext {
      const caller = {
        subject: 'owner:owner-a',
        tenant: 'tenant-a',
        dataScopes: ['tenant-a'],
        permissions: ['ontology:read', 'ontology:propose', 'ontology:validate', 'ontology:publish'],
        source: 'development-config',
      }
      return createOntologyContext(
        bindContextResolver({ resolve: () => caller } as never),
        null,
      )
    }

    async function enablePgConnection(context: ReturnType<typeof fixture>) {
      await context.integration.proposeConnection(context.principal, {
        connectionId: 'erp-pg',
        type: 'postgres',
        // 端口 1 = 必拒（探针失败即关系跳过，实体仍可物化）
        config: { host: '127.0.0.1', port: 1, database: 'erp', user: 'ro', schema: 'public' },
        secret: 'pg-secret',
        idempotencyKey: 'propose-erp-pg',
        sessionId: 'butler-s1',
      })
      const enable = context.owners.requestConfirmation(context.principal, actor, {
        action: 'connection.enable',
        resourceId: 'erp-pg',
        resourceVersion: 1,
        params: { connectionId: 'erp-pg', version: 1, enabled: true },
      })
      context.owners.approveConfirmation(context.principal, actor, enable.confirmation.confirmationId, enable.nonce)
      context.owners.enableConnection(context.principal, {
        connectionId: 'erp-pg',
        resourceVersion: 1,
        confirmationId: enable.confirmation.confirmationId,
        nonce: enable.nonce,
        actor,
        idempotencyKey: 'enable-erp-pg',
      })
    }

    function draftOf(entities: readonly { id: string; table: string }[]) {
      return {
        entityTypes: entities.map((entity) => ({
          entityTypeId: entity.id,
          table: entity.table,
          name: `${entity.id}_display`,
          primaryKey: ['id'],
          properties: [{ name: 'id', column: 'id', type: 'bigint' }],
          evidence: ['snapshot'],
          confidence: 0.9,
        })),
      }
    }

    function approvedPublishCard(context: ReturnType<typeof fixture>) {
      const challenge = context.owners.requestConfirmation(context.principal, actor, {
        action: 'ontology.publish',
        resourceId: 'erp-pg',
        resourceVersion: 1,
        params: { connectionId: 'erp-pg' },
      })
      context.owners.approveConfirmation(context.principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
      return challenge
    }

    const entityNames = (context: ReturnType<typeof fixture>) => context.storage
      .prepare<{ name: string }>("SELECT name FROM boss_agent_ontology_entity_types WHERE tenant='tenant-a' ORDER BY name")
      .all()
      .map((row) => row.name)
    const versionCount = (context: ReturnType<typeof fixture>) => (context.storage
      .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM boss_agent_ontology_versions')
      .get() as { n: number }).n
    const cardStatus = (context: ReturnType<typeof fixture>, confirmationId: string) => (context.storage
      .prepare<{ status: string }>("SELECT status FROM boss_agent_owner_confirmations WHERE confirmation_id=?")
      .get(confirmationId) as { status: string }).status
    const flowStep = (context: ReturnType<typeof fixture>) => (context.storage
      .prepare<{ step: string }>("SELECT step FROM boss_agent_integration_flows WHERE tenant_id='tenant-a' AND connection_id='erp-pg'")
      .get() as { step: string }).step

    it('中文实体和属性发布后保持独立，保留中文说明和物理主键列', async () => {
      const context = fixture()
      await enablePgConnection(context)
      const draft = draftOf([{ id: '订单', table: 'orders' }, { id: '客户', table: 'customers' }])
      const order = draft.entityTypes[0]!
      order.primaryKey = ['订单编号']
      order.properties = [
        { name: '订单编号', column: 'order_id', type: 'bigint' },
        { name: '订单总额', column: 'total_amount', type: 'decimal' },
        { name: '优惠金额', column: 'discount', type: 'decimal' },
      ]
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg', draft, sessionId: 'butler-s1',
      })
      const card = approvedPublishCard(context)
      await context.integration.publishOntologyFromDraft(context.principal, {
        connectionId: 'erp-pg', actor, confirmationId: card.confirmation.confirmationId,
        nonce: card.nonce, confirmedBy: 'owner-a',
      })
      expect(entityNames(context)).toHaveLength(2)
      const fields = context.owners.listPublishedOntologyFields(context.principal, 'erp-pg')
        .filter(item => item.table === 'orders')
      expect(new Set(fields.map(item => item.field)).size).toBe(3)
      expect(fields.map(item => item.column).sort()).toEqual(['discount', 'order_id', 'total_amount'])
      const mapping = context.storage.prepare<{ pk: string; props: string }>(
        `SELECT em.primary_key_columns AS pk, et.primary_key_properties AS props
           FROM boss_agent_ontology_entity_mappings em
           JOIN boss_agent_ontology_entity_types et ON et.entity_type_id=em.entity_type_id
          WHERE em.table_name='orders'`,
      ).get()!
      expect(JSON.parse(mapping.pk)).toEqual(['order_id'])
      expect(JSON.parse(mapping.props)).toEqual([fields.find(item => item.column === 'order_id')!.field])
      const overview = context.owners.listPublishedOntologyOverview(context.storage, context.principal, 'erp-pg')
      const properties = overview?.entities.find(item => item.table === 'orders')?.properties
      for (const { name, column } of order.properties) {
        const field = fields.find(item => item.column === column)!.field
        expect(properties?.find(item => item.field === field)?.description).toBe(name)
      }
    })

    it('中途撞同名 EntityType：已建对象整体回滚、卡保持 approved、修正草案后同一张卡可重试', async () => {
      const context = fixture()
      await enablePgConnection(context)
      context.ontology.createEntityType(seedContext(), {
        name: 'customers',
        displayName: '存量客户实体',
        primaryKeyProperties: ['id'],
        evidence: [{ kind: 'data_sample', source: 'seed', detail: '测试种子' }],
      })
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        // orders 先建成功，customers 撞同租户同名 → 抛错必须把 orders 一并回滚
        draft: draftOf([{ id: 'orders', table: 'orders' }, { id: 'customers', table: 'customers' }]),
        sessionId: 'butler-s1',
      })
      const card = approvedPublishCard(context)
      const input = {
        connectionId: 'erp-pg',
        actor,
        confirmationId: card.confirmation.confirmationId,
        nonce: card.nonce,
        confirmedBy: 'owner-a',
      }
      await expect(context.integration.publishOntologyFromDraft(context.principal, input)).rejects.toThrow('同租户同名')

      // 回滚证据（R11 原始缺陷：失败后实体数 14 → 16）
      expect(entityNames(context)).toEqual(['customers'])
      expect(versionCount(context)).toBe(0)
      expect(cardStatus(context, card.confirmation.confirmationId)).toBe('approved')
      expect(flowStep(context)).toBe('mapping-proposed')

      // 修正原因（去掉冲突实体）→ 同一张卡、同一 nonce 重新发布
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        draft: draftOf([{ id: 'orders', table: 'orders' }]),
        sessionId: 'butler-s1',
      })
      const published = await context.integration.publishOntologyFromDraft(context.principal, input) as Record<string, unknown>
      expect(published['version']).toBe(1)
      expect(published['published']).toEqual({ entityTypes: 1, relationshipTypes: 0, metrics: 0 })
      expect(cardStatus(context, card.confirmation.confirmationId)).toBe('used')
      expect(flowStep(context)).toBe('capabilities-published')
      expect(entityNames(context)).toEqual(['customers', 'orders'])
    })

    it('发布卡预检提前列出已有同名实体和草案内重名，修正后恢复可发布', async () => {
      const context = fixture()
      await enablePgConnection(context)
      context.ontology.createEntityType(seedContext(), {
        name: 'customers',
        displayName: '存量客户实体',
        primaryKeyProperties: ['id'],
        evidence: [{ kind: 'data_sample', source: 'seed', detail: '测试种子' }],
      })
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        draft: draftOf([{ id: 'orders', table: 'orders' }, { id: 'customers', table: 'customers' }]),
        sessionId: 'butler-s1',
      })

      const conflicted = context.integration.activeFlow(context.principal, 'erp-pg')!
      expect(conflicted.publishReady).toBe(false)
      expect(conflicted.publishIssues?.join('；')).toContain('customers')
      expect(conflicted.publishIssues?.join('；')).toContain('已被本租户已有本体对象占用')
      expect(() => context.integration.assertOntologyPublishReady(context.principal, 'erp-pg'))
        .toThrow(/ontology-conflict.*customers/u)

      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        draft: draftOf([{ id: 'orders', table: 'orders' }, { id: 'Orders', table: 'order_headers' }]),
        sessionId: 'butler-s1',
      })
      const duplicated = context.integration.activeFlow(context.principal, 'erp-pg')!
      expect(duplicated.publishReady).toBe(false)
      expect(duplicated.publishIssues?.join('；')).toContain('都会发布为 orders')

      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        draft: draftOf([{ id: 'orders', table: 'orders' }, { id: 'customers_v2', table: 'customers' }]),
        sessionId: 'butler-s1',
      })
      const corrected = context.integration.activeFlow(context.principal, 'erp-pg')!
      expect(corrected.publishReady).toBe(true)
      expect(corrected.publishIssues).toEqual([])
      expect(() => context.integration.assertOntologyPublishReady(context.principal, 'erp-pg')).not.toThrow()
    })

    it('关系和指标同名只显示条件性警告，不错误阻断可能被校验跳过的对象', async () => {
      const context = fixture()
      await enablePgConnection(context)
      const ctx = seedContext()
      const customer = context.ontology.createEntityType(ctx, {
        name: 'existing_customer', displayName: '客户', primaryKeyProperties: ['id'],
        evidence: [{ kind: 'data_sample', source: 'seed', detail: '测试种子' }],
      })
      const order = context.ontology.createEntityType(ctx, {
        name: 'existing_order', displayName: '订单', primaryKeyProperties: ['id'],
        evidence: [{ kind: 'data_sample', source: 'seed', detail: '测试种子' }],
      })
      context.ontology.createRelationshipType(ctx, {
        name: 'customer_orders',
        sourceEntityTypeId: order.entityTypeId,
        targetEntityTypeId: customer.entityTypeId,
        direction: 'directed',
        cardinality: 'N:1',
        evidence: [{ kind: 'foreign_key', source: 'seed', detail: '测试种子' }],
      })
      context.ontology.createMetric(ctx, {
        name: 'order_count', displayName: '订单数', baseEntityTypeId: order.entityTypeId,
        formula: 'COUNT(*)',
        evidence: [{ kind: 'data_sample', source: 'seed', detail: '测试种子' }],
      })

      const entities = draftOf([{ id: 'new_orders', table: 'orders' }, { id: 'new_customers', table: 'customers' }])
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        draft: {
          ...entities,
          relationshipTypes: [{
            relationshipTypeId: 'customer_orders',
            name: 'customer_orders',
            fromEntityTypeId: 'new_orders',
            toEntityTypeId: 'new_customers',
            joinEvidence: {
              fromColumns: ['customer_id'], toColumns: ['id'],
              fromTable: 'orders', toTable: 'customers',
            },
          }],
          metrics: [{
            metricId: 'order_count', name: 'order_count', entity: 'new_orders',
            expression: 'COUNT(*)', evidence: ['snapshot'], confidence: 0.9,
          }],
        },
        sessionId: 'butler-s1',
      })
      const flow = context.integration.activeFlow(context.principal, 'erp-pg')!
      expect(flow.publishReady).toBe(true)
      expect(flow.publishIssues).toEqual([])
      expect(flow.publishWarnings?.join('；')).toContain('关系“customer_orders”')
      expect(flow.publishWarnings?.join('；')).toContain('指标“order_count”')
      expect(() => context.integration.assertOntologyPublishReady(context.principal, 'erp-pg')).not.toThrow()
    })

    it('无可发布对象在 proposeMapping 阶段拒绝：不推进流程、不保存坏草案', async () => {
      const context = fixture()
      await enablePgConnection(context)
      const invalid = {
        entityTypes: [{
          entityTypeId: 'ghost', properties: [{ name: 'id', column: 'id' }],
          evidence: ['snapshot'], confidence: 0.9,
        }],
      }
      expect(() => context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg', draft: invalid, sessionId: 'butler-s1',
      })).toThrow('mapping-draft-not-publishable')
      const row = context.storage.prepare<{ step: string; ontology_draft_json: string | null }>(
        "SELECT step, ontology_draft_json FROM boss_agent_integration_flows WHERE tenant_id='tenant-a' AND connection_id='erp-pg'",
      ).get()!
      expect(row.step).not.toBe('mapping-proposed')
      expect(row.ontology_draft_json).toBeNull()
      expect(entityNames(context)).toEqual([])
      expect(versionCount(context)).toBe(0)
    })

    it('历史坏草案绕过 proposal 预检时，最终发布预检仍失败安全：不落对象、不烧卡、流程不动', async () => {
      const context = fixture()
      await enablePgConnection(context)
      const invalidDraft = JSON.stringify({
        entityTypes: [{
          entityTypeId: 'ghost', properties: [{ name: 'id', column: 'id' }],
          evidence: ['snapshot'], confidence: 0.9,
        }],
      })
      context.storage.prepare(
        "UPDATE boss_agent_integration_flows SET status='mapped', step='mapping-proposed', ontology_draft_json=? WHERE tenant_id='tenant-a' AND connection_id='erp-pg'",
      ).run(invalidDraft)
      const card = approvedPublishCard(context)
      await expect(context.integration.publishOntologyFromDraft(context.principal, {
        connectionId: 'erp-pg',
        actor,
        confirmationId: card.confirmation.confirmationId,
        nonce: card.nonce,
        confirmedBy: 'owner-a',
      })).rejects.toThrow('mapping-draft-not-publishable')

      expect(entityNames(context)).toEqual([])
      expect(versionCount(context)).toBe(0)
      expect(cardStatus(context, card.confirmation.confirmationId)).toBe('approved')
      expect(flowStep(context)).toBe('mapping-proposed')
    })

    it('卡不可用时先于物化被拒（只读预检）：错误来自确认卡，不是「至少一个实体」', async () => {
      const context = fixture()
      await enablePgConnection(context)
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        // 使用可发布草案，确保错误来自确认卡回执，而不是实体预检。
        draft: draftOf([{ id: 'orders', table: 'orders' }]),
        sessionId: 'butler-s1',
      })
      const card = approvedPublishCard(context)
      await expect(context.integration.publishOntologyFromDraft(context.principal, {
        connectionId: 'erp-pg',
        actor,
        confirmationId: card.confirmation.confirmationId,
        nonce: 'wrong-nonce',
        confirmedBy: 'owner-a',
      })).rejects.toThrow('confirmation-actor-mismatch')
      expect(cardStatus(context, card.confirmation.confirmationId)).toBe('approved')
      expect(flowStep(context)).toBe('mapping-proposed')
    })

    it('正常发布：版本落库并冻结、卡原子消费、流程收口', async () => {
      const context = fixture()
      await enablePgConnection(context)
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        draft: draftOf([{ id: 'orders', table: 'orders' }]),
        sessionId: 'butler-s1',
      })
      const card = approvedPublishCard(context)
      const published = await context.integration.publishOntologyFromDraft(context.principal, {
        connectionId: 'erp-pg',
        actor,
        confirmationId: card.confirmation.confirmationId,
        nonce: card.nonce,
        confirmedBy: 'owner-a',
      }) as Record<string, unknown>
      expect(published['version']).toBe(1)
      const version = context.storage.prepare<{ entity_type_ids: string; snapshot_json: string }>(
        'SELECT entity_type_ids, snapshot_json FROM boss_agent_ontology_versions WHERE version=1',
      ).get() as { entity_type_ids: string; snapshot_json: string }
      expect(JSON.parse(version.entity_type_ids)).toHaveLength(1)
      expect(JSON.parse(version.snapshot_json).confirmedBy).toBe('owner-a')
      expect(context.storage.prepare<{ source: string | null }>(
        'SELECT source_connection_id AS source FROM boss_agent_ontology_versions WHERE version=1',
      ).get()?.source).toBe('erp-pg')
      expect(cardStatus(context, card.confirmation.confirmationId)).toBe('used')
      expect(flowStep(context)).toBe('capabilities-published')
      expect(published['bossAccess']).toMatchObject({
        status: 'granted', employeeId: 'ai-butler', connectionId: 'erp-pg', scope: 'erp-pg:read',
      })
      expect(context.storage.prepare(
        `SELECT active FROM boss_agent_owner_capability_current_policy
         WHERE tenant_id='tenant-a' AND user_id='owner-a'
           AND employee_id='ai-butler' AND connection_id='erp-pg' AND scope='erp-pg:read'`,
      ).get()).toEqual({ active: 1 })
    })

    // 2026-11-24 实测回归：Boss Agent 交的是 AI 形态草案（表在 evidence 里、属性/关系在
    // 顶层）。此前面板按面板形态读 → 「表 — · 0 个属性 · 0 条关系」；物化也按面板形态读 →
    // 17 个实体全部以「草案缺物理表」跳过 → publishVersion 拒绝 → 主用户看到「发布没有成功」。
    it('AI 形态草案（evidence.table + 顶层 properties/relationships）可直接审阅并发布', async () => {
      const context = fixture()
      await enablePgConnection(context)
      await context.integration.proposeMapping(context.principal, {
        connectionId: 'erp-pg',
        draft: {
          entityTypes: [
            { name: 'Customer', evidence: { table: 'customers', columns: ['id', 'name'] }, confidence: 0.9 },
            { name: 'Order', evidence: { table: 'orders', columns: ['id', 'customerId'] }, confidence: 0.9 },
          ],
          properties: [
            { entityTypeName: 'Customer', name: 'customerId', columnName: 'id', dataType: 'bigint', evidence: 'customers.id', confidence: 0.9 },
            { entityTypeName: 'Customer', name: 'customerName', columnName: 'name', dataType: 'text', evidence: 'customers.name', confidence: 0.9 },
            { entityTypeName: 'Order', name: 'orderId', columnName: 'id', dataType: 'bigint', evidence: 'orders.id', confidence: 0.9 },
            { entityTypeName: 'Order', name: 'customerId', columnName: 'customerId', dataType: 'bigint', evidence: '列名对齐', confidence: 0.8 },
          ],
          relationships: [{
            name: 'Order_placedBy_Customer',
            sourceEntityTypeName: 'Order',
            targetEntityTypeName: 'Customer',
            joinKeys: [{ sourceColumn: 'orders.customerId', targetColumn: 'customers.id' }],
            evidence: { table: 'orders', note: '列名对齐推断', cardinality: 'N:1' },
            confidence: 0.7,
          }],
        },
        sessionId: 'butler-s1',
      })

      // 读侧（面板）：实体带物理表与属性、关系进 relationshipTypes。
      const flow = context.integration.activeFlow(context.principal, 'erp-pg')!
      const entities = flow.ontologyDraft!['entityTypes'] as Record<string, unknown>[]
      expect(entities.map((entity) => entity['table'])).toEqual(['customers', 'orders'])
      expect((entities[0]!['properties'] as unknown[]).length).toBe(2)
      expect(flow.ontologyDraft!['relationshipTypes']).toHaveLength(1)

      const card = approvedPublishCard(context)
      const published = await context.integration.publishOntologyFromDraft(context.principal, {
        connectionId: 'erp-pg',
        actor,
        confirmationId: card.confirmation.confirmationId,
        nonce: card.nonce,
        confirmedBy: 'owner-a',
      }) as Record<string, unknown>
      // 探针全部失败 → 关系按证据不足跳过（不烧卡不阻塞实体），实体照常发布。
      expect(published['published']).toMatchObject({ entityTypes: 2, relationshipTypes: 0 })
      expect(entityNames(context)).toEqual(['customer', 'order'])
      // 能力草案是发布后的内部产物：流程直达终态，无需主用户再说“提出能力草案”。
      const row = context.storage.prepare<Record<string, unknown>>(
        'SELECT step FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?',
      ).get('tenant-a', 'erp-pg')
      expect(row?.['step']).toBe('capabilities-published')
      expect(published['note']).toContain('Boss 已自动获得该连接的只读查询与分析权限')
    })
  })

  describe('publishCapabilities：Capability 草案（授权走 Owner grant 链）', () => {
    it('ontology-published 之前 → integration-flow-step-required；capability 缺实体/指标锚 → 拒', async () => {
      const { integration, principal } = fixture()
      expect(() => integration.publishCapabilities(principal, {
        connectionId: 'erp-mysql',
        ontologyVersion: 1,
        capabilities: [{ name: '产品查询', kind: 'data', entityName: 'product' }],
      })).toThrow('integration-flow-step-required:ontology-published')
    })

    it('合法草案推进到 capabilities-published（终态）', async () => {
      const { integration, storage, principal } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 's',
        idempotencyKey: 'p1',
        sessionId: 's1',
      })
      storage.prepare(
        "UPDATE boss_agent_integration_flows SET step='ontology-published' WHERE tenant_id=? AND connection_id=?",
      ).run('tenant-a', 'erp-mysql')
      const result = integration.publishCapabilities(principal, {
        connectionId: 'erp-mysql',
        ontologyVersion: 1,
        capabilities: [
          { name: '产品查询', kind: 'data', entityName: 'product' },
          { name: '销量合计', kind: 'analytics', metricName: 'sales_total' },
        ],
      })
      expect(result).toMatchObject({ aiGenerated: true, ontologyVersion: 1 })
      const row = storage.prepare<Record<string, unknown>>(
        "SELECT status, step FROM boss_agent_integration_flows WHERE tenant_id=? AND connection_id=?",
      ).get('tenant-a', 'erp-mysql') as Record<string, unknown>
      expect(row['status']).toBe('mapped') // capabilities-published 是终态步，状态保持活跃终值
      expect(row['step']).toBe('capabilities-published')
    })

    it('kind=data 缺 entityName / kind=analytics 缺 metricName → 拒', async () => {
      const { integration, principal, storage } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 's',
        idempotencyKey: 'p1',
        sessionId: 's1',
      })
      storage.prepare(
        "UPDATE boss_agent_integration_flows SET step='ontology-published' WHERE tenant_id=? AND connection_id=?",
      ).run('tenant-a', 'erp-mysql')
      expect(() => integration.publishCapabilities(principal, {
        connectionId: 'erp-mysql',
        ontologyVersion: 1,
        capabilities: [{ name: '产品查询', kind: 'data' }],
      })).toThrow('capability-entity-required')
      expect(() => integration.publishCapabilities(principal, {
        connectionId: 'erp-mysql',
        ontologyVersion: 1,
        capabilities: [{ name: '销量', kind: 'analytics' }],
      })).toThrow('capability-metric-required')
    })
  })

  describe('中断恢复（activeFlow）', () => {
    it('活跃流程可恢复；published/failed 后返回 null', async () => {
      const { integration, principal, storage } = fixture()
      await integration.proposeConnection(principal, {
        connectionId: 'erp-mysql',
        type: 'mysql',
        config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
        secret: 's',
        idempotencyKey: 'p1',
        sessionId: 's1',
      })
      const active = integration.activeFlow(principal, 'erp-mysql')
      expect(active?.step).toBe('connection-proposed')
      expect(active?.createdBy).toBe('butler:s1')
      // 失败 → 终态，恢复查询返回 null
      storage.prepare(
        "UPDATE boss_agent_integration_flows SET status='failed', last_error='x' WHERE tenant_id=? AND connection_id=?",
      ).run('tenant-a', 'erp-mysql')
      expect(integration.activeFlow(principal, 'erp-mysql')).toBeNull()
    })
  })

  describe('Ontology 可信上下文通道', () => {
    it('registry.withCaller ALS 内的 ontology 操作可执行（trusted-entry 主体）', async () => {
      const { integration, registry, principal } = fixture()
      const caller = {
        subject: 'owner:owner-a',
        tenant: 'tenant-a',
        dataScopes: ['tenant-a'],
        permissions: ['ontology:read'],
        source: 'trusted-entry',
      }
      // 与 IntegrationFlowService 同一 registry/token：ALS 内创建上下文可用
      const token = bindContextResolver(registry as never)
      await registry.withCaller(caller, async () => {
        // 流程内 withOntology 走同一 ALS 通道 —— 间接验证 token 绑定有效
        await expect(integration.proposeConnection(principal, {
          connectionId: 'erp-mysql',
          type: 'mysql',
          config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
          secret: 's',
          idempotencyKey: 'p1',
          sessionId: 's1',
        })).resolves.toBeDefined()
      })
    })
  })
})

describe('publishOntologyFromDraft：数据面验证口径（R16 单次连接校验 / R13 探针分类 / R14 权限显式）', () => {
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }

  interface AdapterCounters { testConnection: number; executeQuery: number; statements: string[] }

  /** 假 adapter：按语句特征回包，便于断言「发布路径究竟发了几次校验、几条探针」。 */
  function fakeAdapter(overrides: {
    health?: () => Awaited<ReturnType<ConnectorAdapter['testConnection']>>
    query?: (statement: string) => Awaited<ReturnType<ConnectorAdapter['executeQuery']>>
  } = {}): { adapter: ConnectorAdapter & { closePool(): Promise<void> }; counters: AdapterCounters } {
    const counters: AdapterCounters = { testConnection: 0, executeQuery: 0, statements: [] }
    const adapter: ConnectorAdapter & { closePool(): Promise<void> } = {
      kind: 'postgres',
      testConnection: async () => {
        counters.testConnection += 1
        return overrides.health ? overrides.health() : { status: 'up' as const, durationMs: 1 }
      },
      executeQuery: async (plan) => {
        counters.executeQuery += 1
        counters.statements.push(plan.statement)
        if (overrides.query) return overrides.query(plan.statement)
        // 按四类探针语句回包，让一条关系能走到 accepted（默认健康数据面）
        if (plan.statement.includes('AS unmatched')) return { rows: [{ unmatched: 0, orphans: 0 }], durationMs: 1, truncated: false }
        if (plan.statement.includes('matched_keys')) return { rows: [{ matched_keys: 100 }], durationMs: 1, truncated: false }
        if (plan.statement.includes('AS null_keys')) return { rows: [{ total: 100, distinct_keys: 100, null_keys: 0 }], durationMs: 1, truncated: false }
        return { rows: [{ total: 100, nulls: 0, distinct_keys: 100, nonnull_rows: 100 }], durationMs: 1, truncated: false }
      },
      closePool: async () => undefined,
    }
    return { adapter, counters }
  }

  const draft = {
    entityTypes: [
      {
        entityTypeId: 'orders', table: 'orders', name: '订单', primaryKey: ['id'],
        properties: [{ name: 'id', column: 'id', type: 'bigint' }, { name: 'customer_id', column: 'customer_id', type: 'bigint' }],
        evidence: ['snapshot'], confidence: 0.9,
      },
      {
        entityTypeId: 'customers', table: 'customers', name: '客户', primaryKey: ['id'],
        properties: [{ name: 'id', column: 'id', type: 'bigint' }],
        evidence: ['snapshot'], confidence: 0.9,
      },
    ],
    relationshipTypes: [{
      relationshipTypeId: 'order_customer', fromEntityTypeId: 'orders', toEntityTypeId: 'customers',
      cardinality: 'N:1', name: '下单客户',
      evidence: { fromColumns: ['customer_id'], toColumns: ['id'], toTable: 'customers' },
    }],
  }

  async function seedAndPublish(adapterFactory?: (connection: OwnerConnection) => ConnectorAdapter & { closePool(): Promise<void> }) {
    const context = fixture(adapterFactory ? { sqlAdapterFactory: adapterFactory } : {})
    await context.integration.proposeConnection(context.principal, {
      connectionId: 'erp-pg',
      type: 'postgres',
      config: { host: '127.0.0.1', port: 5432, database: 'erp', user: 'ro', schema: 'public' },
      secret: 'pg-secret',
      idempotencyKey: 'propose-erp-pg',
      sessionId: 'butler-s1',
    })
    const enable = context.owners.requestConfirmation(context.principal, actor, {
      action: 'connection.enable',
      resourceId: 'erp-pg',
      resourceVersion: 1,
      params: { connectionId: 'erp-pg', version: 1, enabled: true },
    })
    context.owners.approveConfirmation(context.principal, actor, enable.confirmation.confirmationId, enable.nonce)
    context.owners.enableConnection(context.principal, {
      connectionId: 'erp-pg', resourceVersion: 1,
      confirmationId: enable.confirmation.confirmationId, nonce: enable.nonce,
      actor, idempotencyKey: 'enable-erp-pg',
    })
    await context.integration.proposeMapping(context.principal, {
      connectionId: 'erp-pg', draft, sessionId: 'butler-s1',
    })
    const card = context.owners.requestConfirmation(context.principal, actor, {
      action: 'ontology.publish', resourceId: 'erp-pg', resourceVersion: 1,
      params: { connectionId: 'erp-pg' },
    })
    context.owners.approveConfirmation(context.principal, actor, card.confirmation.confirmationId, card.nonce)
    const input = {
      connectionId: 'erp-pg', actor,
      confirmationId: card.confirmation.confirmationId, nonce: card.nonce, confirmedBy: 'owner-a',
    }
    return { context, card, input }
  }

  const entityCount = (context: ReturnType<typeof fixture>) => (context.storage
    .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM boss_agent_ontology_entity_types')
    .get() as { n: number }).n
  const cardStatus = (context: ReturnType<typeof fixture>, confirmationId: string) => (context.storage
    .prepare<{ status: string }>('SELECT status FROM boss_agent_owner_confirmations WHERE confirmation_id=?')
    .get(confirmationId) as { status: string }).status

  it('R16：发布路径只做一次连接校验（不再逐条 SELECT 1），探针按关系计 4 条', async () => {
    const { adapter, counters } = fakeAdapter()
    const { context, input } = await seedAndPublish(() => adapter)
    const published = await context.integration.publishOntologyFromDraft(context.principal, input) as {
      verification: { dataPlane: string; probes: { executed: number; skipped: number; failed: number } }
    }
    expect(counters.testConnection).toBe(1)
    expect(counters.executeQuery).toBe(4)
    expect(published.verification.dataPlane).toBe('up')
    expect(published.verification.probes).toMatchObject({ executed: 4, skipped: 0, failed: 0 })
    expect(entityCount(context)).toBe(2)
  })

  it('R16：数据面不可达 → 只校验一次、零探针，实体照常物化但验证标记为不完整', async () => {
    const { adapter, counters } = fakeAdapter({
      health: () => ({ status: 'down' as const, durationMs: 1, reason: 'network' as const, reasonCode: 'postgres-network:ECONNREFUSED' }),
    })
    const { context, input } = await seedAndPublish(() => adapter)
    const published = await context.integration.publishOntologyFromDraft(context.principal, input) as {
      skipped: { reason: string }[]
      verification: { dataPlane: string; probes: { executed: number; skipped: number; failed: number }; complete: boolean }
    }
    expect(counters.testConnection).toBe(1)
    expect(counters.executeQuery).toBe(0)
    expect(published.verification).toMatchObject({ dataPlane: 'down', complete: false })
    expect(published.verification.probes).toMatchObject({ executed: 0, skipped: 4, failed: 0 })
    expect(published.skipped.some((entry) => entry.reason.startsWith('[probe-not-executed]'))).toBe(true)
    expect(entityCount(context)).toBe(2)
  })

  it('R14：探针遇权限拒绝 → 发布 fail-loud，确认卡不被消费、零对象落库', async () => {
    const { adapter } = fakeAdapter({
      query: () => {
        const error = new Error('permission denied for table orders') as Error & { kind: string; code: string }
        error.kind = 'upstream-4xx'
        error.code = 'postgres-permission-denied:42501'
        throw error
      },
    })
    const { context, card, input } = await seedAndPublish(() => adapter)
    await expect(context.integration.publishOntologyFromDraft(context.principal, input))
      .rejects.toThrow(/数据面权限不足（postgres-permission-denied:42501）/)
    expect(entityCount(context)).toBe(0)
    expect(cardStatus(context, card.confirmation.confirmationId)).toBe('approved')
  })

  it('R13：探针执行失败（超时）→ 记为 failed 且关系跳过原因带分类码，不伪装成「未验证」', async () => {
    const { adapter, counters } = fakeAdapter({
      query: () => {
        const error = new Error('canceling statement due to statement timeout') as Error & { kind: string; code: string }
        error.kind = 'timeout'
        error.code = 'postgres-query-timeout'
        throw error
      },
    })
    const { context, input } = await seedAndPublish(() => adapter)
    const published = await context.integration.publishOntologyFromDraft(context.principal, input) as {
      skipped: { reason: string }[]
      verification: { probes: { executed: number; skipped: number; failed: number; failedKinds: Record<string, number> }; complete: boolean }
    }
    expect(counters.executeQuery).toBe(4)
    expect(published.verification.probes).toMatchObject({ executed: 0, skipped: 0, failed: 4 })
    expect(published.verification.probes.failedKinds['timeout:postgres-query-timeout']).toBe(4)
    expect(published.skipped.some((entry) => entry.reason.startsWith('[probe-failed:timeout:postgres-query-timeout]'))).toBe(true)
    expect(published.verification.complete).toBe(false)
  })
})

describe('R14：发布确认卡的数据覆盖披露（不静默假设完整）', () => {
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }

  async function mappingProposed() {
    const context = fixture()
    await context.integration.proposeConnection(context.principal, {
      connectionId: 'erp-mysql',
      type: 'mysql',
      config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
      secret: 'mysql-secret',
      idempotencyKey: 'propose-1',
      sessionId: 'butler-s1',
    })
    context.integration.proposeMapping(context.principal, {
      connectionId: 'erp-mysql',
      draft: publishableDraft(),
      sessionId: 'butler-s1',
    })
    return context
  }

  const requestCard = (context: ReturnType<typeof fixture>) => context.owners.requestConfirmation(
    context.principal, actor, {
      action: 'ontology.publish',
      resourceId: 'erp-mysql',
      resourceVersion: 1,
      params: { connectionId: 'erp-mysql' },
    },
  )

  const seedSnapshot = (
    context: ReturnType<typeof fixture>,
    snapshotId: string,
    snapshotJson: Record<string, unknown>,
    capturedAt: string,
  ) => {
    context.storage.prepare(
      `INSERT INTO boss_agent_ontology_schema_snapshots
        (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(snapshotId, 'tenant-a', 'erp-mysql', 'mysql', 'erp', JSON.stringify(snapshotJson), 3, capturedAt, capturedAt)
  }

  it('没有结构发现快照 → 披露「不基于任何数据面结构证据」', async () => {
    const context = await mappingProposed()
    const card = requestCard(context)
    expect(card.disclosures ?? []).toContain('该连接尚无结构发现快照：本次发布不基于任何数据面结构证据')
  })

  it('覆盖完整 + 预算未耗尽 → 不出披露（无披露 = 检查过且完整）', async () => {
    const context = await mappingProposed()
    seedSnapshot(context, 'snap-ok', { coverage: { complete: true, detail: '覆盖完整' } }, '2026-11-24T00:00:00.000Z')
    const card = requestCard(context)
    expect(card.disclosures ?? []).toEqual([])
  })

  it('结构覆盖不完整 → 披露缺表事实；旧快照没有覆盖判定 → 披露「无法确认」', async () => {
    const context = await mappingProposed()
    seedSnapshot(
      context,
      'snap-partial',
      { coverage: { complete: false, discovered: 3, total: 18, detail: '本账号只能看到 18 张表中的 3 张' } },
      '2026-11-24T00:00:00.000Z',
    )
    const partial = requestCard(context)
    expect((partial.disclosures ?? []).some((line) => line.includes('数据覆盖不完整：本账号只能看到 18 张表中的 3 张'))).toBe(true)

    // 旧快照（无 coverage 字段）同样是「不能确认完整」，必须披露而不是当作完整
    seedSnapshot(context, 'snap-legacy', { tables: [] }, '2026-11-24T01:00:00.000Z')
    const legacy = requestCard(context)
    expect((legacy.disclosures ?? []).some((line) => line.includes('无法确认该库是否还有本账号看不见的表'))).toBe(true)
  })

  it('草案探针预算耗尽 → 卡片披露「关系结论不完整」', async () => {
    const context = await mappingProposed()
    seedSnapshot(context, 'snap-ok2', { coverage: { complete: true, detail: '覆盖完整' } }, '2026-11-24T00:00:00.000Z')
    context.storage.prepare(
      "UPDATE boss_agent_integration_flows SET ontology_draft_json=? WHERE tenant_id='tenant-a' AND connection_id='erp-mysql'",
    ).run(JSON.stringify({
      ...publishableDraft(),
      provenance: {
        probeBudget: { limit: 5_000, statementTimeoutMs: 3_000, uniqueStatements: 5_000, executed: 4_900, failed: 0, overBudget: 37, exhausted: true, valueDomainIncomplete: true },
      },
    }))
    const card = requestCard(context)
    const disclosures = card.disclosures ?? []
    expect(disclosures.some((line) => line.includes('关系发现探针预算耗尽') && line.includes('37'))).toBe(true)
    expect(disclosures.some((line) => line.includes('值域兜底阶段因预算耗尽提前收尾'))).toBe(true)
  })
})

describe('G3 批次 2：发布前四层完整性核对（确认卡披露 + 发布回执，不阻断）', () => {
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }

  /** 覆盖完整的快照：orders/customer 按需带 scope 列（customersScope，默认无 → scope 缺项）。 */
  const integritySnapshot = (options: { customersScope?: boolean } = {}) => ({
    coverage: { complete: true, detail: '覆盖完整' },
    tables: [
      { name: 'orders', primaryKey: ['id'], columns: [{ name: 'id' }, { name: 'customer_id' }, { name: 'data_scope' }] },
      {
        name: 'customers',
        primaryKey: ['id'],
        columns: [
          { name: 'id' },
          { name: 'customer_name' },
          ...(options.customersScope ? [{ name: 'data_scope' }] : []),
        ],
      },
    ],
  })

  async function mappingProposedWithDraft(draft: Record<string, unknown>, snapshotJson?: Record<string, unknown>) {
    const context = fixture()
    await context.integration.proposeConnection(context.principal, {
      connectionId: 'erp-mysql',
      type: 'mysql',
      config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
      secret: 'mysql-secret',
      idempotencyKey: 'propose-1',
      sessionId: 'butler-s1',
    })
    context.integration.proposeMapping(context.principal, {
      connectionId: 'erp-mysql',
      draft,
      sessionId: 'butler-s1',
    })
    if (snapshotJson !== undefined) {
      context.storage.prepare(
        `INSERT INTO boss_agent_ontology_schema_snapshots
          (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run('snap-integrity', 'tenant-a', 'erp-mysql', 'mysql', 'erp', JSON.stringify(snapshotJson), 2, '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z')
    }
    return context
  }

  const requestCard = (context: ReturnType<typeof fixture>) => context.owners.requestConfirmation(
    context.principal, actor, {
      action: 'ontology.publish',
      resourceId: 'erp-mysql',
      resourceVersion: 1,
      params: { connectionId: 'erp-mysql' },
    },
  )

  /** 全绿的草案：两实体都有主键（含 id 属性）/业务名，一条关系带两端 JOIN 列。 */
  const completeDraft = () => ({
    entityTypes: [
      {
        entityTypeId: 'orders', table: 'orders', name: '订单', primaryKey: ['id'],
        properties: [
          { name: 'id', column: 'id', type: 'bigint' },
          { name: 'customer_id', column: 'customer_id', type: 'bigint' },
        ],
        evidence: ['snapshot'], confidence: 0.9,
      },
      {
        entityTypeId: 'customers', table: 'customers', name: '客户', primaryKey: ['id'],
        properties: [
          { name: 'id', column: 'id', type: 'bigint' },
          { name: 'customer_name', column: 'customer_name', type: 'text' },
        ],
        evidence: ['snapshot'], confidence: 0.9,
      },
    ],
    relationshipTypes: [{
      relationshipTypeId: 'order_customer', fromEntityTypeId: 'orders', toEntityTypeId: 'customers',
      cardinality: 'N:1', name: '下单客户',
      evidence: { fromColumns: ['customer_id'], toColumns: ['id'], toTable: 'customers' },
    }],
  })

  it('四层全绿 → 确认卡无完整性披露（无披露 = 检查过且完整）', async () => {
    const context = await mappingProposedWithDraft(completeDraft(), integritySnapshot({ customersScope: true }))
    const card = requestCard(context)
    expect(card.disclosures ?? []).toEqual([])
  })

  it('实体层：实体缺物理表 → 披露将跳过的实体名', async () => {
    const draft = completeDraft()
    ;(draft.entityTypes as Record<string, unknown>[]).push({
      entityTypeId: 'ghost', properties: [{ name: 'id', column: 'id', type: 'bigint' }],
      evidence: ['snapshot'], confidence: 0.9,
    })
    const context = await mappingProposedWithDraft(draft, integritySnapshot())
    const card = requestCard(context)
    expect((card.disclosures ?? []).some((line) =>
      line.includes('实体完整性') && line.includes('ghost') && line.includes('跳过'))).toBe(true)
  })

  it('关系层：关系缺两端 JOIN 列 → 披露关系名', async () => {
    const draft = completeDraft()
    ;(draft.relationshipTypes as Record<string, unknown>[]).push({
      relationshipTypeId: 'broken_join', fromEntityTypeId: 'orders', toEntityTypeId: 'customers',
      cardinality: 'N:1', name: '坏关系',
      evidence: { fromColumns: [], toColumns: [], toTable: 'customers' },
    })
    const context = await mappingProposedWithDraft(draft, integritySnapshot())
    const card = requestCard(context)
    expect((card.disclosures ?? []).some((line) =>
      line.includes('关系完整性') && line.includes('broken_join'))).toBe(true)
  })

  it('字段层：进入发布的字段没给业务名（name）→ 披露缺名计数', async () => {
    const draft = completeDraft()
    draft.entityTypes = [
      {
        entityTypeId: 'orders', table: 'orders', name: '订单', primaryKey: ['id'],
        // customer_id 属性没给 name，物化器会退回物理列名（问数模型只见技术列名）。
        properties: [
          { name: 'id', column: 'id', type: 'bigint' },
          { column: 'customer_id', type: 'bigint' },
        ],
        evidence: ['snapshot'], confidence: 0.9,
      },
      {
        entityTypeId: 'customers', table: 'customers', name: '客户', primaryKey: ['id'],
        properties: [
          { name: 'id', column: 'id', type: 'bigint' },
          { name: 'customer_name', column: 'customer_name', type: 'text' },
        ],
        evidence: ['snapshot'], confidence: 0.9,
      },
    ]
    const context = await mappingProposedWithDraft(draft, integritySnapshot({ customersScope: true }))
    const card = requestCard(context)
    expect((card.disclosures ?? []).some((line) =>
      line.includes('字段完整性') && line.includes('1/4'))).toBe(true)
  })

  it('scope 层：实体无行级查看范围列 → 披露实体名与 DataScope 提示；快照带 scope 列则不披露', async () => {
    const context = await mappingProposedWithDraft(completeDraft(), integritySnapshot())
    const card = requestCard(context)
    const line = (card.disclosures ?? []).find((item) => item.includes('行级查看范围'))
    expect(line).toBeDefined()
    expect(line).toContain('customers')
    expect(line).toContain('DataScope')
    expect(line).toContain('1/2')

    // customers 表快照带 data_scope 列 → scope 层全绿，无该披露。
    const scoped = await mappingProposedWithDraft(completeDraft(), integritySnapshot({ customersScope: true }))
    const scopedCard = requestCard(scoped)
    expect((scopedCard.disclosures ?? []).some((item) => item.includes('行级查看范围'))).toBe(false)
  })

  it('快照缺失时完整性核对不抛错、scope 层不下判定（证据缺失由 R14 覆盖披露说明）', async () => {
    const context = await mappingProposedWithDraft(completeDraft())
    const card = requestCard(context)
    // 快照缺失：R14 覆盖披露在；scope 层无证据可查，不叠加披露、不虚构结论。
    expect((card.disclosures ?? []).some((line) => line.includes('不基于任何数据面结构证据'))).toBe(true)
    expect((card.disclosures ?? []).some((line) => line.includes('行级查看范围'))).toBe(false)
  })

  it('发布回执带 integrity 报告；四层缺项不回退发布事务（对象与版本照常落库）', async () => {
    const { adapter } = (() => {
      const adapter: ConnectorAdapter & { closePool(): Promise<void> } = {
        kind: 'postgres',
        testConnection: async () => ({ status: 'up' as const, durationMs: 1 }),
        executeQuery: async () => ({ rows: [], durationMs: 1, truncated: false }),
        closePool: async () => undefined,
      }
      return { adapter }
    })()
    const context = fixture({ sqlAdapterFactory: () => adapter })
    await context.integration.proposeConnection(context.principal, {
      connectionId: 'erp-pg',
      type: 'postgres',
      config: { host: '127.0.0.1', port: 5432, database: 'erp', user: 'ro', schema: 'public' },
      secret: 'pg-secret',
      idempotencyKey: 'propose-erp-pg',
      sessionId: 'butler-s1',
    })
    const enable = context.owners.requestConfirmation(context.principal, actor, {
      action: 'connection.enable', resourceId: 'erp-pg', resourceVersion: 1,
      params: { connectionId: 'erp-pg', version: 1, enabled: true },
    })
    context.owners.approveConfirmation(context.principal, actor, enable.confirmation.confirmationId, enable.nonce)
    context.owners.enableConnection(context.principal, {
      connectionId: 'erp-pg', resourceVersion: 1,
      confirmationId: enable.confirmation.confirmationId, nonce: enable.nonce,
      actor, idempotencyKey: 'enable-erp-pg',
    })
    // 缺项草案：customers 无 scope 列（快照列不含 scope）、关系缺 JOIN 列。
    await context.integration.proposeMapping(context.principal, {
      connectionId: 'erp-pg',
      draft: {
        entityTypes: [{
          entityTypeId: 'customers', table: 'customers', name: '客户', primaryKey: ['id'],
          properties: [
            { name: 'id', column: 'id', type: 'bigint' },
            { name: 'customer_name', column: 'customer_name', type: 'text' },
          ],
          evidence: ['snapshot'], confidence: 0.9,
        }],
        relationshipTypes: [{
          relationshipTypeId: 'broken', fromEntityTypeId: 'customers', toEntityTypeId: 'customers',
          evidence: { fromColumns: [], toColumns: [] },
        }],
      },
      sessionId: 'butler-s1',
    })
    context.storage.prepare(
      `INSERT INTO boss_agent_ontology_schema_snapshots
        (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('snap-pg', 'tenant-a', 'erp-pg', 'postgres', 'erp', JSON.stringify(integritySnapshot()), 2, '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z')
    const card = context.owners.requestConfirmation(context.principal, actor, {
      action: 'ontology.publish', resourceId: 'erp-pg', resourceVersion: 1,
      params: { connectionId: 'erp-pg' },
    })
    context.owners.approveConfirmation(context.principal, actor, card.confirmation.confirmationId, card.nonce)
    const published = await context.integration.publishOntologyFromDraft(context.principal, {
      connectionId: 'erp-pg', actor,
      confirmationId: card.confirmation.confirmationId, nonce: card.nonce, confirmedBy: 'owner-a',
    }) as {
      version: number
      integrity: { scopeLayer: { total: number; missingScopeColumn: string[] }; relationshipLayer: { missingJoinColumns: string[] } }
    }

    // 披露在回执里，事务没有回退：版本落库、卡消费、流程收口。
    expect(published.version).toBe(1)
    expect(published.integrity.scopeLayer).toMatchObject({ total: 1, missingScopeColumn: ['customers'] })
    expect(published.integrity.relationshipLayer.missingJoinColumns).toContain('broken')
    expect((context.storage.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM boss_agent_ontology_entity_types').get() as { n: number }).n).toBe(1)
    expect((context.storage.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM boss_agent_ontology_versions').get() as { n: number }).n).toBe(1)
    expect((context.storage.prepare<{ status: string }>('SELECT status FROM boss_agent_owner_confirmations WHERE confirmation_id=?')
      .get(card.confirmation.confirmationId) as { status: string }).status).toBe('used')
  })
})

describe('P2 发布预演 + Owner 确认保留 + 连接级数据量门槛（2026-11-24 主用户反馈）', () => {
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'ui-s1' }

  /** 假 adapter：目标表只有 5 行（演示零售库的量级），源表 100 行。 */
  function smallDataAdapter() {
    const counters = { testConnection: 0, executeQuery: 0 }
    const adapter: ConnectorAdapter & { closePool(): Promise<void> } = {
      kind: 'postgres',
      testConnection: async () => {
        counters.testConnection += 1
        return { status: 'up' as const, durationMs: 1 }
      },
      executeQuery: async (plan) => {
        counters.executeQuery += 1
        if (plan.statement.includes('AS null_keys')) {
          return { rows: [{ total: 5, distinct_keys: 5, null_keys: 0 }], durationMs: 1, truncated: false }
        }
        if (plan.statement.includes('AS unmatched')) return { rows: [{ unmatched: 0, orphans: 0 }], durationMs: 1, truncated: false }
        if (plan.statement.includes('matched_keys')) return { rows: [{ matched_keys: 100 }], durationMs: 1, truncated: false }
        return { rows: [{ total: 100, nulls: 0, distinct_keys: 100, nonnull_rows: 100 }], durationMs: 1, truncated: false }
      },
      closePool: async () => undefined,
    }
    return { adapter, counters }
  }

  const baseDraft = (options: { ownerConfirmed?: boolean } = {}) => ({
    entityTypes: [
      {
        entityTypeId: 'orders', table: 'orders', name: '订单', primaryKey: ['id'],
        properties: [{ name: 'id', column: 'id', type: 'bigint' }, { name: 'customer_id', column: 'customer_id', type: 'bigint' }],
        evidence: ['snapshot'], confidence: 0.9,
      },
      {
        entityTypeId: 'customers', table: 'customers', name: '客户', primaryKey: ['id'],
        properties: [{ name: 'id', column: 'id', type: 'bigint' }],
        evidence: ['snapshot'], confidence: 0.9,
      },
    ],
    relationshipTypes: [{
      relationshipTypeId: 'order_customer', fromEntityTypeId: 'orders', toEntityTypeId: 'customers',
      cardinality: 'N:1', name: '下单客户',
      evidence: { fromColumns: ['customer_id'], toColumns: ['id'], toTable: 'customers' },
      ...(options.ownerConfirmed === true ? { ownerConfirmed: true } : {}),
    }],
  })

  async function mappingProposed(options: { ownerConfirmed?: boolean } = {}) {
    const { adapter, counters } = smallDataAdapter()
    const context = fixture({ sqlAdapterFactory: () => adapter })
    await context.integration.proposeConnection(context.principal, {
      connectionId: 'erp-pg',
      type: 'postgres',
      config: { host: '127.0.0.1', port: 5432, database: 'erp', user: 'ro', schema: 'public' },
      secret: 'pg-secret',
      idempotencyKey: 'propose-erp-pg',
      sessionId: 'butler-s1',
    })
    const enable = context.owners.requestConfirmation(context.principal, actor, {
      action: 'connection.enable',
      resourceId: 'erp-pg',
      resourceVersion: 1,
      params: { connectionId: 'erp-pg', version: 1, enabled: true },
    })
    context.owners.approveConfirmation(context.principal, actor, enable.confirmation.confirmationId, enable.nonce)
    context.owners.enableConnection(context.principal, {
      connectionId: 'erp-pg', resourceVersion: 1,
      confirmationId: enable.confirmation.confirmationId, nonce: enable.nonce,
      actor, idempotencyKey: 'enable-erp-pg',
    })
    await context.integration.proposeMapping(context.principal, {
      connectionId: 'erp-pg', draft: baseDraft(options), sessionId: 'butler-s1',
    })
    return { context, counters }
  }

  const entityCount = (context: ReturnType<typeof fixture>) => (context.storage
    .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM boss_agent_ontology_entity_types')
    .get() as { n: number }).n
  const versionCount = (context: ReturnType<typeof fixture>) => (context.storage
    .prepare<{ n: number }>('SELECT COUNT(*) AS n FROM boss_agent_ontology_versions')
    .get() as { n: number }).n

  it('预演：样本量不足的关系标为「待你确认」并给出可操作的门槛建议；预演本身零写入', async () => {
    const { context } = await mappingProposed()
    const preview = await context.integration.previewOntologyFromDraft(context.principal, { connectionId: 'erp-pg' })

    expect(preview.dataPlane).toBe('up')
    expect(preview.publishable.entityTypes).toBe(2)
    expect(preview.publishable.relationshipTypes).toBe(0)
    expect(preview.entities.every((decision) => decision.status === 'accepted')).toBe(true)
    expect(preview.relationships).toHaveLength(1)
    expect(preview.relationships[0]!.status).toBe('needs_review')
    expect(preview.relationships[0]!.reason).toContain('样本量不足')
    expect(preview.suggestion).toMatchObject({ minSampleRows: 5, wouldAccept: 1 })
    expect(preview.suggestion!.note).toContain('当前门槛是 20 行')

    // 预演不落任何对象、不产生版本、流程不动（面板可以放心反复点）
    expect(entityCount(context)).toBe(0)
    expect(versionCount(context)).toBe(0)
    expect(context.integration.activeFlow(context.principal, 'erp-pg')!.step).toBe('mapping-proposed')
  })

  it('Owner 确认保留 + 门槛降到 5 行后：同一条关系自动判为可发布，发布结果带 ownerConfirmed 证据', async () => {
    const { context } = await mappingProposed()
    const connection = context.owners.listConnections(context.principal).find((item) => item.connectionId === 'erp-pg')!

    // 治理链：发卡 → 批准 → 消费（连接版本不变，只改 config_json）
    const challenge = context.owners.requestConfirmation(context.principal, actor, {
      action: 'connection.rate-thresholds',
      resourceId: 'erp-pg',
      resourceVersion: connection.version,
      params: { connectionId: 'erp-pg', version: connection.version, minSampleRows: 5 },
    })
    context.owners.approveConfirmation(context.principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
    const updated = context.owners.setConnectionRateThresholds(context.principal, {
      connectionId: 'erp-pg',
      minSampleRows: 5,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      actor,
      idempotencyKey: 'threshold-erp-pg',
    })
    expect(updated.config['ontologyRateThresholds']).toMatchObject({ minSampleRows: 5 })
    expect(updated.version).toBe(connection.version)

    const preview = await context.integration.previewOntologyFromDraft(context.principal, { connectionId: 'erp-pg' })
    expect(preview.thresholds.minSampleRows).toBe(5)
    expect(preview.suggestion).toBeNull()
    expect(preview.relationships[0]!.status).toBe('accepted')
    expect(preview.publishable.relationshipTypes).toBe(1)
  })

  it('门槛参数越界（0/21/小数）→ 发卡即拒，connection 配置不变', async () => {
    const { context } = await mappingProposed()
    const connection = context.owners.listConnections(context.principal).find((item) => item.connectionId === 'erp-pg')!
    for (const minSampleRows of [0, 21, 2.5]) {
      expect(() => context.owners.requestConfirmation(context.principal, actor, {
        action: 'connection.rate-thresholds',
        resourceId: 'erp-pg',
        resourceVersion: connection.version,
        params: { connectionId: 'erp-pg', version: connection.version, minSampleRows },
      })).toThrow('rate-threshold-invalid')
    }
    const after = context.owners.listConnections(context.principal).find((item) => item.connectionId === 'erp-pg')!
    expect(after.config['ontologyRateThresholds']).toBeUndefined()
  })

  it('关系草案带 ownerConfirmed（面板「确认保留」）→ 发布绕过样本量待审，rejected 仍不放行', async () => {
    const { context } = await mappingProposed({ ownerConfirmed: true })
    const card = context.owners.requestConfirmation(context.principal, actor, {
      action: 'ontology.publish', resourceId: 'erp-pg', resourceVersion: 1,
      params: { connectionId: 'erp-pg' },
    })
    context.owners.approveConfirmation(context.principal, actor, card.confirmation.confirmationId, card.nonce)
    const published = await context.integration.publishOntologyFromDraft(context.principal, {
      connectionId: 'erp-pg', actor,
      confirmationId: card.confirmation.confirmationId, nonce: card.nonce, confirmedBy: 'owner-a',
    }) as { published: { entityTypes: number; relationshipTypes: number }; relationshipDecisions?: { item: string; status: string; reason: string; detail?: Record<string, unknown> }[] }

    expect(published.published).toMatchObject({ entityTypes: 2, relationshipTypes: 1 })
    const decision = published.relationshipDecisions?.find((entry) => entry.item === 'order_customer')
    expect(decision?.status).toBe('accepted')
    expect(decision?.reason).toContain('样本量不足')
  })
})

describe('G5 批次 3b：接入体检（聚合只读诊断，不外呼数据面）', () => {
  it('全链缺项：连接不存在 → 连接层 missing，summary 报 1 项待处理', () => {
    const { integration, principal } = fixture()
    const checkup = integration.checkup(principal, 'ghost-conn') as {
      healthy: boolean
      layers: { layer: string; state: string }[]
      summary: string
    }
    expect(checkup.healthy).toBe(false)
    expect(checkup.layers).toHaveLength(1)
    expect(checkup.layers[0]).toMatchObject({ layer: '连接', state: 'missing' })
    expect(checkup.summary).toContain('1 项待处理')
    expect(checkup.summary).toContain('连接层')
  })

  it('连接 draft 未启用：连接层 pending 给出确认卡指引 + 流程层报等待启用', async () => {
    const { integration, principal } = fixture()
    await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql',
      type: 'mysql',
      config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
      secret: 'mysql-secret',
      idempotencyKey: 'propose-1',
      sessionId: 'butler-s1',
    })
    const checkup = integration.checkup(principal, 'erp-mysql') as {
      healthy: boolean
      layers: { layer: string; state: string; detail: string }[]
    }
    const connection = checkup.layers.find((item) => item.layer === '连接')!
    const flow = checkup.layers.find((item) => item.layer === '接入流程')!
    expect(connection.state).toBe('pending')
    expect(connection.detail).toContain('待你确认的事项')
    expect(flow.detail).toContain('等待 Owner 启用连接')
    expect(checkup.healthy).toBe(false)
    // 不触达数据面：结构层 missing、映射层 missing（都没有证据）
    expect(checkup.layers.find((item) => item.layer === '结构发现')!.state).toBe('missing')
    expect(checkup.layers.find((item) => item.layer === '语义映射')!.state).toBe('missing')
  })

  it('快照带完整 coverage → 结构层 ok；缺 coverage 判定 → pending（不默认完整）', async () => {
    const { integration, storage, principal } = fixture()
    await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql',
      type: 'mysql',
      config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
      secret: 'mysql-secret',
      idempotencyKey: 'propose-1',
      sessionId: 'butler-s1',
    })
    storage.prepare(
      `INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
       VALUES ('snap-1', 'tenant-a', 'erp-mysql', 'mysql', 'src-1', ?, 1, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')`,
    ).run(JSON.stringify({
      tables: [{ name: 'orders', primaryKey: ['id'], columns: [{ name: 'id' }] }],
      coverage: { complete: true, detail: '全部 8 张表可见' },
    }))
    const okCheckup = integration.checkup(principal, 'erp-mysql') as {
      layers: { layer: string; state: string; detail: string }[]
    }
    const okLayer = okCheckup.layers.find((item) => item.layer === '结构发现')!
    expect(okLayer.state).toBe('ok')
    expect(okLayer.detail).toContain('完整')

    storage.prepare(
      `INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
       VALUES ('snap-2', 'tenant-a', 'erp-mysql', 'mysql', 'src-1', ?, 1, '2026-12-11T01:00:00Z', '2026-12-11T01:00:00Z')`,
    ).run(JSON.stringify({
      tables: [{ name: 'orders', primaryKey: ['id'], columns: [{ name: 'id' }] }],
      coverage: { complete: false, detail: '本账号只见 3/8 张表' },
    }))
    const pendingCheckup = integration.checkup(principal, 'erp-mysql') as {
      layers: { layer: string; state: string; detail: string }[]
    }
    // 取最新快照（captured_at DESC LIMIT 1）
    const pendingLayer = pendingCheckup.layers.find((item) => item.layer === '结构发现')!
    expect(pendingLayer.state).toBe('pending')
    expect(pendingLayer.detail).toContain('3/8')
    expect(pendingLayer.detail).toContain('DBA')
  })

  it('映射草案有 scope 缺项 → 语义映射 pending 引用四层披露文案；草案齐备 → ok', async () => {
    const { integration, storage, principal } = fixture()
    await integration.proposeConnection(principal, {
      connectionId: 'erp-mysql',
      type: 'mysql',
      config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
      secret: 'mysql-secret',
      idempotencyKey: 'propose-1',
      sessionId: 'butler-s1',
    })
    // 快照：orders 表无 scope 首选列；audit 表也无。映射草案两个实体都指向 orders。
    storage.prepare(
      `INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
       VALUES ('snap-1', 'tenant-a', 'erp-mysql', 'mysql', 'src-1', ?, 1, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')`,
    ).run(JSON.stringify({
      tables: [{ name: 'orders', primaryKey: ['id'], columns: [{ name: 'id' }, { name: 'amount' }] }],
      coverage: { complete: true, detail: '全部表可见' },
    }))
    // 直接写草案进流程行（proposeMapping 依赖 connection enabled，这里直插绕开）
    storage.prepare(
      `UPDATE boss_agent_integration_flows SET ontology_draft_json=?, step='mapping-proposed', status='mapped'
       WHERE tenant_id='tenant-a' AND connection_id='erp-mysql'`,
    ).run(JSON.stringify({ entityTypes: [publishableEntity('orders')] }))
    const checkup = integration.checkup(principal, 'erp-mysql') as {
      layers: { layer: string; state: string; detail: string }[]
    }
    const mapping = checkup.layers.find((item) => item.layer === '语义映射')!
    expect(mapping.state).toBe('pending')
    expect(mapping.detail).toContain('行级查看范围')
    expect(mapping.detail).toContain('DataScope')

    // 补 scope 首选列 → 语义映射 ok（healthy 仍 false？不：连接 draft 仍 pending，
    // 这里只断言映射层翻转）
    storage.prepare(
      `INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
       VALUES ('snap-2', 'tenant-a', 'erp-mysql', 'mysql', 'src-1', ?, 1, '2026-12-11T01:00:00Z', '2026-12-11T01:00:00Z')`,
    ).run(JSON.stringify({
      tables: [{ name: 'orders', primaryKey: ['id'], columns: [{ name: 'id' }, { name: 'amount' }, { name: 'tenant_id' }] }],
      coverage: { complete: true, detail: '全部表可见' },
    }))
    const after = integration.checkup(principal, 'erp-mysql') as {
      layers: { layer: string; state: string; detail: string }[]
    }
    expect(after.layers.find((item) => item.layer === '语义映射')!.state).toBe('ok')
    expect(after.layers.find((item) => item.layer === '语义映射')!.detail).toContain('行级查看范围列就绪')
  })
})
