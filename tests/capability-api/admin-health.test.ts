import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { composeCapability } from '@boss-agent/capability-api/lib/composition.js'
import type { ResolvedConfig } from '@boss-agent/capability-api/lib/config.js'
import type { CompositionResult } from '@boss-agent/capability-api/lib/composition.js'
import { setAdminRoutingEnabled } from '@boss-agent/capability-api/lib/admin-routes.js'
import { WorkerLeaseRepository } from '@boss-agent/workflow-service'

/**
 * 阶段六 T6：五级健康端点（Spec 03 §3 / 02 US-11~18）。
 *
 * 锁定行为：
 *   - L1–L5 各自的数据来源与判定（L3 租约三态、L5 业务事实三态）；
 *   - summary 规则：任一 degraded → degraded，unknown 不拉低；
 *   - L5 全部 SQL 显式 AND tenant=?；L3/L4 是全局基础设施信号（无租户谓词，
 *     与 AdminStore 的租户不变量显式分类——这是设计不是漏洞）；
 *   - 造数全部经公开 API + 回拨时钟（WorkerLeaseRepository.acquire 与种子行），
 *     不 sleep、不裸写 lease 表。
 */
const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const HOUR = 3600_000
const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

interface SqlCall {
  sql: string
  params: readonly unknown[]
}

function spyStorage(storage: { prepare: (sql: string) => unknown }): {
  calls: SqlCall[]
  restore: () => void
} {
  const calls: SqlCall[] = []
  const original = storage.prepare.bind(storage)
  const patched = (sql: string): unknown => {
    const stmt = original(sql) as {
      all?: (...p: unknown[]) => unknown
      get?: (...p: unknown[]) => unknown
      run?: (...p: unknown[]) => unknown
    }
    const wrap = <T>(name: 'all' | 'get' | 'run') => {
      const fn = stmt[name] as ((...p: unknown[]) => T) | undefined
      if (fn === undefined) return undefined
      return (...p: unknown[]) => {
        calls.push({ sql, params: p })
        return fn.apply(stmt, p)
      }
    }
    return { all: wrap('all'), get: wrap('get'), run: wrap('run') }
  }
  ;(storage as { prepare: (sql: string) => unknown }).prepare = patched
  return {
    calls,
    restore: () => {
      ;(storage as { prepare: (sql: string) => unknown }).prepare = original
    },
  }
}

function jwtFor(tenant: string, permissions: string[]): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'emp-001',
    tenant,
    clientId: 'workbench-backend',
    scopes: [],
    permissions,
    ttlSeconds: 300,
    secret: SECRET,
  })
}

function baseConfig(overrides: Partial<ResolvedConfig>): ResolvedConfig {
  return {
    mode: 'development',
    host: '127.0.0.1',
    port: 0,
    authnProviderId: 'workbench-jwt',
    jwtIssuer: 'boss-agent-workbench',
    jwtAudience: 'boss-agent-capability-api',
    jwtKeys: { k1: { alg: 'HS256', secret: SECRET } },
    connector: { baseUrl: 'http://127.0.0.1:8787', apiKey: 'dev-mock-key' },
    auditDbPath: '',
    debugWorkflows: false,
    adminApiEnabled: true,
    adminApiIgnored: false,
    warnings: [],
    defaulted: [],
    ...overrides,
  }
}

interface Started {
  app: CompositionResult
  server: Server
  baseUrl: string
  close: () => void
}

async function startComposed(config: ResolvedConfig): Promise<Started> {
  const app = composeCapability(config, migrationsDir)
  const server = createCapabilityServer(
    app.deps,
    { workflow: app.workflow },
    {},
    app.admin ? { admin: app.admin } : {},
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { app, server, baseUrl, close: () => { server.close(); app.close() } }
}

async function getJson(baseUrl: string, path: string, token: string | null) {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null }
}

type Storage = {
  prepare: (sql: string) => { run: (...p: unknown[]) => unknown; all: (...p: unknown[]) => unknown[] }
}

function seedTask(
  storage: Storage,
  opts: { taskId: string; tenant: string; status: string; createdAt: string; toolName?: string },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_tasks
         (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name,
          status, idempotency_key, failure_reason, created_at, ended_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      opts.taskId, `call-${opts.taskId}`, `call-${opts.taskId}`, null, 'emp-001', opts.tenant,
      opts.toolName ?? 'boss_agent_query_stock', opts.status, null, null, opts.createdAt,
      opts.status === 'running' ? null : opts.createdAt,
    )
}

function seedAudit(
  storage: Storage,
  opts: { eventId: string; tenant: string; seq: number; kind: string; at: string },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_audit_events
         (event_id, task_id, seq, kind, at, subject, tenant, tool_name,
          call_id, root_call_id, session_id, deny_code, message,
          arguments_snapshot, arguments_hash, request_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      opts.eventId, null, opts.seq, opts.kind, opts.at, 'emp-001', opts.tenant,
      'boss_agent_query_stock', `call-${opts.eventId}`, `call-${opts.eventId}`, null, null, null,
      null, null, null,
    )
}

interface HealthBody {
  data: {
    levels: Record<string, { status: string; source: string; checkedAt: string; detail?: string }>
    summary: string
  }
}

const HEALTH = ['admin:health:read']

describe('T6 五级健康端点（US-11~18）', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
    setAdminRoutingEnabled(false)
  })

  async function started(overrides: Partial<ResolvedConfig> = {}): Promise<{ started: Started; storage: Storage }> {
    const dir = mkdtempSync(join(tmpdir(), 'admin-health-'))
    dirs.push(dir)
    const s = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db'), ...overrides }))
    return { started: s, storage: s.app.workflow.workflowService.repositories.storage as unknown as Storage }
  }

  function freshLease(storage: Storage): void {
    // 公开 API + 当前时钟：lease_until = now+30s → L3 ok
    new WorkerLeaseRepository(storage as never).acquire('worker-loop', new Date(), 30_000)
  }

  it('US-11 全绿：新鲜租约 + 近窗成功任务 → 各级可探测级全 ok，L2 标注 dsh unknown，summary=ok', async () => {
    const { started: s, storage } = await started()
    try {
      freshLease(storage)
      seedTask(storage, { taskId: 't-ok', tenant: 'tenant-alpha', status: 'succeeded', createdAt: iso(Date.now() - HOUR) })

      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      expect(res.status).toBe(200)
      const h = (res.body as HealthBody).data
      for (const level of ['L1', 'L2', 'L3', 'L4', 'L5']) {
        expect(h.levels[level]!.status, level).toBe('ok')
      }
      // dsh 插件实时态跨进程不可知：detail 恒标注 unknown，不伪造
      expect(h.levels.L2!.detail).toContain('dsh-plugins=unknown')
      // unknown 不拉低：这里 L2 自身是 ok，dsh 注记在 detail 中
      expect(h.summary).toBe('ok')
    } finally {
      s.close()
    }
  })

  it('US-12 L3/L4 分离：回拨时钟造过期租约 → L3 degraded、L4 仍 ok', async () => {
    const { started: s, storage } = await started()
    try {
      // 公开 lease API + 回拨 40s 的时钟：lease_until = now-10s → 过期
      new WorkerLeaseRepository(storage as never).acquire('worker-loop', new Date(Date.now() - 40_000), 30_000)
      seedTask(storage, { taskId: 't-ok', tenant: 'tenant-alpha', status: 'succeeded', createdAt: iso(Date.now() - HOUR) })

      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      const h = (res.body as HealthBody).data
      expect(h.levels.L3!.status).toBe('degraded')
      expect(h.levels.L3!.detail).toContain('过期')
      expect(h.levels.L4!.status).toBe('ok')
      expect(h.summary).toBe('degraded')
    } finally {
      s.close()
    }
  })

  it('US-13 优雅停机：无租约行 → L3 unknown（不是 degraded），summary 不被拉低', async () => {
    const { started: s, storage } = await started()
    try {
      // 不造租约行（worker 未运行）；L5 给一个成功任务避免引入 L5 unknown 变量
      seedTask(storage, { taskId: 't-ok', tenant: 'tenant-alpha', status: 'succeeded', createdAt: iso(Date.now() - HOUR) })

      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      const h = (res.body as HealthBody).data
      expect(h.levels.L3!.status).toBe('unknown')
      expect(h.levels.L3!.detail).toContain('不存在')
      expect(h.summary).toBe('ok')
    } finally {
      s.close()
    }
  })

  it('US-14 L5 失败：注入失败终态、零成功 → L5 degraded、summary degraded；L1–L4 仍 ok', async () => {
    const { started: s, storage } = await started()
    try {
      freshLease(storage)
      seedTask(storage, { taskId: 't-f1', tenant: 'tenant-alpha', status: 'failed', createdAt: iso(Date.now() - HOUR) })

      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      const h = (res.body as HealthBody).data
      expect(h.levels.L5!.status).toBe('degraded')
      expect(h.summary).toBe('degraded')
      for (const level of ['L1', 'L2', 'L3', 'L4']) {
        expect(h.levels[level]!.status, level).toBe('ok')
      }
    } finally {
      s.close()
    }
  })

  it('US-15 L5 无流量：近窗零终态 → L5 unknown、summary=ok', async () => {
    const { started: s, storage } = await started()
    try {
      freshLease(storage)
      // 不种任何任务/终态
      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      const h = (res.body as HealthBody).data
      expect(h.levels.L5!.status).toBe('unknown')
      expect(h.summary).toBe('ok')
    } finally {
      s.close()
    }
  })

  it('US-16 卡住任务：running 超阈值（10 分钟）→ L5 degraded 且 detail 指向该任务', async () => {
    const { started: s, storage } = await started()
    try {
      freshLease(storage)
      seedTask(storage, { taskId: 't-stuck-1', tenant: 'tenant-alpha', status: 'running', createdAt: iso(Date.now() - 10 * MIN) })

      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      const h = (res.body as HealthBody).data
      expect(h.levels.L5!.status).toBe('degraded')
      expect(h.levels.L5!.detail).toContain('stuck=1')
      expect(h.levels.L5!.detail).toContain('t-stuck-1')
      expect(h.levels.L5!.detail).toContain('boss_agent_query_stock')
    } finally {
      s.close()
    }
  })

  it('US-17 schema 冻结：levels 恰好 L1–L5，字段与取值域固定', async () => {
    const { started: s, storage } = await started()
    try {
      freshLease(storage)
      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      expect(res.status).toBe(200)
      const h = (res.body as HealthBody).data
      expect(Object.keys(h.levels).sort()).toEqual(['L1', 'L2', 'L3', 'L4', 'L5'])
      for (const level of Object.values(h.levels)) {
        expect(['ok', 'degraded', 'unknown']).toContain(level.status)
        expect(typeof level.source).toBe('string')
        expect(level.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
        // detail 只允许 string（不允许结构化泄露面扩张）
        if (level.detail !== undefined) expect(typeof level.detail).toBe('string')
      }
      expect(['ok', 'degraded']).toContain(h.summary)
      // source 字段锁定各级数据来源（US-17 契约）
      expect(h.levels.L1!.source).toBe('startup-config')
      expect(h.levels.L2!.source).toBe('capability-components')
      expect(h.levels.L3!.source).toBe('worker-lease')
      expect(h.levels.L4!.source).toBe('self-probe')
      expect(h.levels.L5!.source).toBe('recent-business-facts')
    } finally {
      s.close()
    }
  })

  it('US-18 治理子信号：纯 AUTH_DENIED 近窗（无终态）→ L5 unknown（deny 不单独降级）', async () => {
    const { started: s, storage } = await started()
    try {
      freshLease(storage)
      seedAudit(storage, { eventId: 'ev-deny-1', tenant: 'tenant-alpha', seq: 1, kind: 'AUTH_DENIED', at: iso(Date.now() - HOUR) })

      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      const h = (res.body as HealthBody).data
      // 纯 403 拒绝不产生任务行，与"无流量"不可区分——L5 unknown 是正确语义；
      // deny 计数只在 detail 展示
      expect(h.levels.L5!.status).toBe('unknown')
      expect(h.levels.L5!.detail).toContain('denied=1')
    } finally {
      s.close()
    }
  })

  it('L1：存在配置警告 → degraded（detail 不泄露警告原文）', async () => {
    const { started: s, storage } = await started({ warnings: ['使用了开发凭证 dev-mock-key'] })
    try {
      freshLease(storage)
      seedTask(storage, { taskId: 't-ok', tenant: 'tenant-alpha', status: 'succeeded', createdAt: iso(Date.now() - HOUR) })

      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
      const h = (res.body as HealthBody).data
      expect(h.levels.L1!.status).toBe('degraded')
      // 警告原文含 dev-mock-key——detail 只能有计数，不能有明文
      expect(h.levels.L1!.detail).not.toContain('dev-mock-key')
      expect(JSON.stringify(res.body)).not.toContain('dev-mock-key')
      expect(h.summary).toBe('degraded')
    } finally {
      s.close()
    }
  })

  it('租户隔离：L5 业务事实限 caller.tenant（tenant-b 的失败对 tenant-a 不可见）；SQL 首参 tenant', async () => {
    const { started: s, storage } = await started()
    try {
      freshLease(storage)
      // tenant-b 有失败终态；tenant-a 无流量 → tenant-a 的 L5 必须是 unknown 而非 degraded
      seedTask(storage, { taskId: 't-b-fail', tenant: 'tenant-beta', status: 'failed', createdAt: iso(Date.now() - HOUR) })

      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', HEALTH))
        const h = (res.body as HealthBody).data
        expect(h.levels.L5!.status).toBe('unknown')
        expect(JSON.stringify(res.body)).not.toContain('t-b-fail')

        // L5 的租户化查询：所有触达业务表的 SELECT 必带 tenant 谓词且首参 caller.tenant
        const businessSelects = spy.calls.filter(
          (c) => /SELECT/i.test(c.sql)
            && (c.sql.includes('boss_agent_tasks') || c.sql.includes('boss_agent_workflow_instances') || c.sql.includes('boss_agent_audit_events')),
        )
        expect(businessSelects.length).toBeGreaterThan(0)
        for (const call of businessSelects) {
          expect(call.sql).toMatch(/tenant\s*=\s*\?/i)
          expect(call.params[0]).toBe('tenant-alpha')
        }
        // 显式分类对照：L3 租约查询是全局基础设施信号，无 tenant 谓词（设计使然，
        // 见 admin-health.ts 文件头；worker_lease 表本身无 tenant 列）
        const leaseSelects = spy.calls.filter((c) => c.sql.includes('boss_agent_workflow_worker_lease'))
        expect(leaseSelects.length).toBeGreaterThan(0)
        for (const call of leaseSelects) {
          expect(call.sql).not.toMatch(/tenant/i)
        }
      } finally {
        spy.restore()
      }
    } finally {
      s.close()
    }
  })

  it('无权限票据 → 403 permission-denied（授权链未被新端点绕过）', async () => {
    const { started: s } = await started()
    try {
      const res = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', ['admin:audit:read']))
      expect(res.status).toBe(403)
      expect((res.body as { error?: { code?: string } }).error?.code).toBe('permission-denied')
    } finally {
      s.close()
    }
  })
})
