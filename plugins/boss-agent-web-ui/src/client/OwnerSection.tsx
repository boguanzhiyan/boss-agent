import { useEffect, useState, type FormEvent } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { OWNER_CONFIRMATION_ACTION } from './contract.js'
import type { OwnerApi } from './api.js'
import { setOwnerSurfaceState } from './surface-state.js'

type ButlerDraft = {
  draftId: string
  kind: string
  resourceId: string
  resourceVersion: number
  status: 'draft' | 'approved' | 'rejected'
}

type ButlerDelegation = {
  delegationId: string
  employeeId: string
  employeeDefinitionVersion: number
  status: 'active'
}

type ButlerState = {
  employeeId: 'ai-butler'
  employeeDefinitionVersion: number
  surface: 'ai-butler'
  mode: 'draft-only'
  drafts: readonly ButlerDraft[]
  delegations: readonly ButlerDelegation[]
}

const SKILL_OPTIONS = ['analysis', 'planning', 'reporting'] as const
const TOOL_OPTIONS = ['connection.query', 'data.analyze'] as const

interface Connection {
  connectionId: string
  type: 'http' | 'sqlite'
  status: 'draft' | 'enabled' | 'disabled'
  version: number
}

interface Employee {
  employeeId: string
  version: number
  name: string
  persona: string
  avatar?: string
  status: 'draft' | 'published'
  skills: readonly string[]
  tools: readonly string[]
  scopes: readonly string[]
  connectionIds: readonly string[]
}

interface EmployeeSession {
  sessionId: string
  employeeSessionId: string
  employeeDefinitionId: string
  employeeDefinitionVersion: number
  workspaceId?: string
}

interface AnalysisOperation {
  status: 'succeeded' | 'unknown' | 'failed_no_side_effect'
  reason: string | null
  response: {
    rows: readonly Record<string, unknown>[]
    analysis: {
      count: number
      sum: number
      average: number
      min: number
      max: number
      trend: number
    }
    provenance: {
      connectionId: string
      connectionVersion: number
      queriedAt: string
      employeeDefinitionVersion: number
      turnRequestId: string
      runtimeCallId: string
    }
  } | null
}

interface Injected {
  api: OwnerApi
  openSession: (sessionId: string, employeeName?: string) => Promise<void>
}

export type OwnerSectionProps = PropsRuntime<'settings.section'> & InjectFace<Injected>

const panelStyle = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: '#fff',
  minWidth: 0,
  boxShadow: 'var(--boss-agent-owner-shell-shadow)',
  borderRadius: 18,
  padding: 16,
  display: 'grid',
  gap: 12,
} as const

const actionRowStyle = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } as const

export function OwnerSection({ api, openSession, close }: OwnerSectionProps & Injected) {
  const [connections, setConnections] = useState<Connection[]>([])
  const [employees, setEmployees] = useState<Employee[]>([])
  const [currentEmployee, setCurrentEmployee] = useState<Employee | null>(null)
  const [butler, setButler] = useState<ButlerState | null>(null)
  const [employeeSessionId, setEmployeeSessionId] = useState('')
  const [analysis, setAnalysis] = useState<AnalysisOperation | null>(null)
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = async () => {
    const [nextConnections, nextEmployees] = await Promise.all([
      api.request<Connection[]>('connection/list'),
      api.request<Employee[]>('employee/list'),
    ])
    setConnections(nextConnections)
    setEmployees(nextEmployees)
  }

  const run = async (operation: () => Promise<void>) => {
    setBusy(true)
    setStatus('')
    try {
      await operation()
      await refresh()
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'owner-request-failed')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    const boot = async () => {
      const [nextConnections, nextEmployees, butler] = await Promise.all([
        api.request<Connection[]>('connection/list'),
        api.request<Employee[]>('employee/list'),
        api.request<ButlerState>('butler/state'),
      ])
      setConnections(nextConnections)
      setEmployees(nextEmployees)
      setButler(butler)
    }
    void run(boot)
  }, [])

  const createConnection = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const type = String(data.get('type'))
    const connectionId = String(data.get('connectionId') ?? '')
    const secret = String(data.get('secret') ?? '')
    const config = type === 'sqlite'
      ? {
          dbPath: String(data.get('dbPath') ?? ''),
          sql: String(data.get('sql') ?? ''),
        }
      : {
          url: String(data.get('url') ?? ''),
          allowlist: String(data.get('allowlist') ?? '').split(',').map((value) => value.trim()).filter(Boolean),
          authScheme: secret ? String(data.get('authScheme')) : 'none',
        }
    await run(async () => {
      await api.request('connection/create', {
        connectionId,
        type,
        config,
        ...secret ? { secret } : {},
        idempotencyKey: crypto.randomUUID(),
      })
      setStatus(`连接 ${connectionId} 已创建`)
    })
    form.reset()
  }

  const createEmployee = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const employeeId = String(data.get('employeeId') ?? '')
    await run(async () => {
      await api.request('employee/create', {
        employeeId,
        name: String(data.get('name') ?? ''),
        persona: String(data.get('persona') ?? ''),
        skills: Array.from(data.getAll('skills')).map(String),
        tools: Array.from(data.getAll('tools')).map(String),
        scopes: String(data.get('scopes') ?? '').split(',').map((value) => value.trim()).filter(Boolean),
        idempotencyKey: crypto.randomUUID(),
      })
      setStatus(`AI 员工 ${employeeId} 已创建`)
    })
    form.reset()
  }

  const confirm = async (
    action: string,
    resourceId: string,
    resourceVersion: number,
    params: Record<string, unknown>,
  ) => {
    if (!window.confirm(`确认变更 ${resourceId} v${resourceVersion}？`)) throw new Error('confirmation-cancelled')
    const challenge = await api.request<{
      confirmation: { confirmationId: string }
      nonce: string
    }>('confirmation/request', { action, resourceId, resourceVersion, params })
    await api.request('confirmation/approve', {
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
    })
    return challenge
  }

  const enableConnection = (connection: Connection) => run(async () => {
    const params = { connectionId: connection.connectionId, version: connection.version, enabled: true }
    const challenge = await confirm(
      OWNER_CONFIRMATION_ACTION.enableConnection, connection.connectionId, connection.version, params,
    )
    await api.request('connection/enable', {
      connectionId: connection.connectionId,
      resourceVersion: connection.version,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      idempotencyKey: crypto.randomUUID(),
    })
  })

  const rotateCredential = async (connection: Connection, event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const secret = String(new FormData(form).get('rotationSecret') ?? '')
    await run(async () => {
      const rotation = await api.request<{ status: 'succeeded' | 'unknown' | 'failed_no_side_effect' }>('connection/rotate', {
        connectionId: connection.connectionId,
        secret,
        idempotencyKey: crypto.randomUUID(),
      })
      setStatus(rotation.status === 'succeeded'
        ? `连接 ${connection.connectionId} 的凭据已轮换`
        : `连接 ${connection.connectionId} 的轮换结果为 ${rotation.status}，请先对账，不要直接重试`)
    })
    form.reset()
  }

  const revokeCredential = (connection: Connection) => run(async () => {
    if (!window.confirm(`确认撤销 ${connection.connectionId} 的凭据并停用连接？`)) {
      throw new Error('confirmation-cancelled')
    }
    const revoked = await api.request<boolean>('connection/revoke', { connectionId: connection.connectionId })
    setStatus(revoked
      ? `连接 ${connection.connectionId} 已停用，凭据已撤销`
      : `连接 ${connection.connectionId} 已停用，凭据此前已撤销`)
  })

  const publishEmployee = (employee: Employee) => run(async () => {
    const params = { employeeId: employee.employeeId, version: employee.version, publish: true }
    const challenge = await confirm(
      OWNER_CONFIRMATION_ACTION.publishEmployee, employee.employeeId, employee.version, params,
    )
    await api.request('employee/publish', {
      employeeId: employee.employeeId,
      resourceVersion: employee.version,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      idempotencyKey: crypto.randomUUID(),
    })
    setStatus(`员工 ${employee.name} 已发布。下一步：绑定已启用连接`)
  })

  const updateEmployee = async (employee: Employee, event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    await run(async () => {
      await api.request('employee/update', {
        employeeId: employee.employeeId,
        resourceVersion: employee.version,
        name: String(data.get('name') ?? ''),
        persona: String(data.get('persona') ?? ''),
        skills: Array.from(data.getAll('skills')).map(String),
        tools: Array.from(data.getAll('tools')).map(String),
        scopes: String(data.get('scopes') ?? '').split(',').map((value) => value.trim()).filter(Boolean),
        idempotencyKey: crypto.randomUUID(),
      })
      setStatus(`员工 ${employee.employeeId} 已创建 v${employee.version + 1} 草案，请确认发布`)
    })
  }

  const bind = (employee: Employee, connection: Connection) => run(async () => {
    const params = {
      employeeId: employee.employeeId,
      fromVersion: employee.version,
      connectionId: connection.connectionId,
      connectionVersion: connection.version,
    }
    const challenge = await confirm(
      OWNER_CONFIRMATION_ACTION.bindEmployeeConnection, employee.employeeId, employee.version, params,
    )
    await api.request('employee/bind', {
      ...params,
      resourceVersion: employee.version,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      idempotencyKey: crypto.randomUUID(),
    })
    setStatus(`已绑定 ${connection.connectionId}。下一步：授权数据范围`)
  })

  const prepareEmployeeSession = async (employee: Employee): Promise<EmployeeSession> => {
    if (employee.employeeId === 'ai-butler') return api.request<EmployeeSession>('butler/session')
    await api.request('employee/project', {
      employeeDefinitionId: employee.employeeId,
      employeeDefinitionVersion: employee.version,
    })
    const sessions = await api.request<EmployeeSession[]>('session/list')
    const existing = sessions.filter((session) => session.employeeDefinitionId === employee.employeeId
      && session.employeeDefinitionVersion === employee.version && typeof session.workspaceId === 'string').at(-1)
    if (!existing) {
      return api.request<EmployeeSession>('session/create', {
        employeeDefinitionId: employee.employeeId,
        employeeDefinitionVersion: employee.version,
      })
    }
    // Reconcile resolves the owner mapping; `session/resume` then activates the
    // underlying harness session so the harness-native `uiWorkspace.openSession`
    // can actually select it. Without the resume step the harness does not know
    // the mapped session and the owner surface stays on the (butler) session.
    await api.request('session/reconcile', { employeeSessionId: existing.employeeSessionId })
    return api.request<EmployeeSession>('session/resume', { sessionId: existing.employeeSessionId })
  }

  const openEmployeeSession = (employee: Employee) => run(async () => {
    const session = await prepareEmployeeSession(employee)
    setStatus(`已打开 ${employee.name} 的原生会话`)
    setOwnerSurfaceState(employee.employeeId === 'ai-butler' ? 'butler' : 'employee-session',
      employee.employeeId === 'ai-butler' ? undefined : employee.name)
    await openSession(session.sessionId, employee.employeeId === 'ai-butler' ? undefined : employee.name)
    close()
  })

  const openAnalysis = (employee: Employee) => run(async () => {
    const session = await prepareEmployeeSession(employee)
    setCurrentEmployee(employee)
    setEmployeeSessionId(session.employeeSessionId)
    setAnalysis(null)
    setStatus(`已准备 ${employee.name} 的查询会话，请执行只读查询分析`)
  })

  const enterButler = () => run(async () => {
    const state = await api.request<ButlerState>('butler/enter')
    const session = await api.request<EmployeeSession>('butler/session')
    setButler(state)
    setEmployeeSessionId(session.employeeSessionId)
    setCurrentEmployee(null)
    setStatus('已进入 Boss Agent（主用户助理）')
    setOwnerSurfaceState('butler')
    await openSession(session.sessionId)
    close()
  })

  const decideDraft = (draftId: string, approved: boolean) => run(async () => {
    if (!window.confirm(`确认${approved ? '批准' : '拒绝'}智能助手草案 ${draftId}？`)) {
      throw new Error('confirmation-cancelled')
    }
    await api.request('butler/draft/decide', { draftId, approved })
    setButler(await api.request<ButlerState>('butler/state'))
    setStatus(`智能助手草案已${approved ? '批准' : '拒绝'}`)
  })

  const grant = (employee: Employee, connectionId: string, scope: string) => run(async () => {
    if (!window.confirm(`确认授权 ${employee.employeeId} 通过 ${connectionId} 读取 ${scope}？`)) {
      throw new Error('confirmation-cancelled')
    }
    await api.request('authorization/grant', { employeeId: employee.employeeId, connectionId, scope })
    const session = await prepareEmployeeSession(employee)
    setCurrentEmployee(employee)
    setEmployeeSessionId(session.employeeSessionId)
    setAnalysis(null)
    setStatus(`已授权 ${scope}，请执行只读查询分析`)
  })

  const revoke = (
    employeeId: string,
    connectionId: string,
    scope: string,
    kind: 'capability' | 'approval',
  ) => run(async () => {
    if (!window.confirm(`确认撤销 ${kind}：${scope}？`)) throw new Error('confirmation-cancelled')
    await api.request('authorization/revoke', { employeeId, connectionId, scope, kind })
    setStatus(`已撤销 ${kind}`)
  })

  const setSkill = (employeeId: string, skill: string, active: boolean) => run(async () => {
    if (!window.confirm(`确认${active ? '启用' : '停用'} Skill ${skill}？`)) {
      throw new Error('confirmation-cancelled')
    }
    await api.request('authorization/skill', { employeeId, skill, active })
    setStatus(`Skill ${skill} 已${active ? '启用' : '停用'}`)
  })

  const executeAnalysis = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!currentEmployee || !employeeSessionId) return
    const data = new FormData(event.currentTarget)
    await run(async () => {
      const result = await api.request<AnalysisOperation>('analysis/execute', {
        employeeSessionId,
        connectionId: String(data.get('analysisConnectionId') ?? ''),
        scope: String(data.get('analysisScope') ?? ''),
        field: String(data.get('field') ?? ''),
        idempotencyKey: crypto.randomUUID(),
      })
      setAnalysis(result)
      setStatus(result.status === 'succeeded' ? '查询分析已完成' : `查询结果 ${result.status}，请勿直接重试`)
    })
  }

  return (
    <section data-aurora-page="workbench" aria-label="Owner 工作台" style={{ display: 'grid', gap: 20 }}>
      <h2>Owner 工作台</h2>
      <p>测试流程：创建并启用连接 → 创建并发布员工 → 绑定与授权 → 打开原生会话或执行查询分析。</p>
      <p role="status">{status}</p>
      <section aria-label="Boss Agent（主用户助理）" style={panelStyle}>
        <h3>Boss Agent（主用户助理）</h3>
        <button disabled={busy} onClick={() => { void enterButler() }}>进入智能助手并打开原生聊天</button>
        {butler && <>
          <p>治理模式：{butler.mode}；智能助手只能提交草案，不能自行批准。原生聊天顶部的「标准模式」是 Harness 运行模式，不是智能助手治理模式。</p>
          {butler.drafts.map((draft) => <div key={draft.draftId}>
            <span>{draft.kind} · {draft.resourceId} · v{draft.resourceVersion} · {draft.status}</span>
            {draft.status === 'draft' && <>
              <button disabled={busy} onClick={() => { void decideDraft(draft.draftId, true) }}>批准</button>
              <button disabled={busy} onClick={() => { void decideDraft(draft.draftId, false) }}>拒绝</button>
            </>}
          </div>)}
          {butler.delegations.map((delegation) => <span key={delegation.delegationId}>
            委派 {delegation.employeeId} · v{delegation.employeeDefinitionVersion} · {delegation.status}
          </span>)}
        </>}
      </section>
      <form onSubmit={(event) => { void createConnection(event) }} style={panelStyle}>
        <h3>第 1 步 · 新建只读连接</h3>
        <input name="connectionId" placeholder="连接 ID" required disabled={busy} />
        <select name="type" defaultValue="sqlite" disabled={busy}><option value="sqlite">SQLite</option><option value="http">HTTP</option></select>
        <input name="url" placeholder="HTTP URL（HTTP 连接）" disabled={busy} />
        <input name="allowlist" placeholder="目标主机 allowlist，逗号分隔" disabled={busy} />
        <select name="authScheme" defaultValue="bearer" disabled={busy}><option value="bearer">Bearer</option><option value="x-api-key">X-API-Key</option></select>
        <input name="secret" type="password" placeholder="凭据（可选，独立秘密通道）" autoComplete="off" disabled={busy} />
        <input name="dbPath" placeholder="SQLite 绝对路径" disabled={busy} />
        <textarea name="sql" placeholder="单条 SELECT 查询" disabled={busy} />
        <button type="submit" disabled={busy}>创建连接</button>
      </form>
      <section style={panelStyle}>
        <h3>连接列表</h3>
        {connections.length === 0 && <p>尚未创建连接。</p>}
        {connections.map((connection) => <div key={connection.connectionId} data-connection-id={connection.connectionId}>
          <div style={actionRowStyle}>
            <strong>{connection.connectionId}</strong>
            <span>{connection.type} · {connection.status} · v{connection.version}</span>
            <button disabled={busy} onClick={() => { void run(async () => {
              await api.request('connection/test', { connectionId: connection.connectionId, idempotencyKey: crypto.randomUUID() })
              setStatus(`连接 ${connection.connectionId} 测试通过`)
            }) }}>测试连接</button>
            {connection.status !== 'enabled' && <button disabled={busy} onClick={() => { void enableConnection(connection) }}>确认启用</button>}
          </div>
          {connection.type === 'http' && <form onSubmit={(event) => { void rotateCredential(connection, event) }} style={actionRowStyle}>
            <input name="rotationSecret" type="password" placeholder="新凭据（独立秘密通道）" autoComplete="off" required disabled={busy} />
            <button type="submit" disabled={busy}>轮换凭据</button>
            <button type="button" disabled={busy} onClick={() => { void revokeCredential(connection) }}>撤销凭据并停用</button>
          </form>}
        </div>)}
      </section>
      <form onSubmit={(event) => { void createEmployee(event) }} style={panelStyle}>
        <h3>第 2 步 · 新建 AI 员工</h3>
        <input name="employeeId" placeholder="员工 ID" required disabled={busy} />
        <input name="name" placeholder="名称" required disabled={busy} />
        <textarea name="persona" placeholder="职责与行为约束" disabled={busy} />
        <input name="scopes" placeholder="数据范围，逗号分隔" disabled={busy} />
        <fieldset disabled={busy}>
          <legend>专家技能</legend>
          {SKILL_OPTIONS.map((skill) => <label key={skill}>
            <input type="checkbox" name="skills" value={skill} defaultChecked={skill === 'analysis'} /> {skill}
          </label>)}
        </fieldset>
        <fieldset disabled={busy}>
          <legend>只读工具</legend>
          {TOOL_OPTIONS.map((tool) => <label key={tool}>
            <input type="checkbox" name="tools" value={tool} defaultChecked /> {tool}
          </label>)}
        </fieldset>
        <button type="submit" disabled={busy}>创建员工</button>
      </form>
      <section style={panelStyle}>
        <h3>第 3 步 · 发布、绑定与授权</h3>
        {employees.map((employee) => <div key={`${employee.employeeId}-${employee.version}`} data-employee-id={employee.employeeId}
          style={{ display: 'grid', gap: 10, padding: '12px 0', borderTop: '1px solid rgba(128, 128, 128, 0.2)' }}>
          <div><strong>{employee.name}</strong> · {employee.employeeId} · {employee.status} · v{employee.version}</div>
          <div style={actionRowStyle}>
            {employee.status === 'draft' && <button disabled={busy} onClick={() => { void publishEmployee(employee) }}>确认发布</button>}
            {employee.status === 'published' && connections.filter((connection) => connection.status === 'enabled' && !employee.connectionIds.includes(connection.connectionId)).map((connection) => (
              <button key={connection.connectionId} disabled={busy} onClick={() => { void bind(employee, connection) }}>绑定 {connection.connectionId}</button>
            ))}
            {employee.status === 'published' && <button disabled={busy} onClick={() => { void openEmployeeSession(employee) }}>打开原生会话</button>}
            {employee.status === 'published' && employee.connectionIds.length > 0
              && <button disabled={busy} onClick={() => { void openAnalysis(employee) }}>查询与分析</button>}
          </div>
          {employee.status === 'published' && employee.connectionIds.length > 0 && <div style={actionRowStyle}>
            <span>数据权限：</span>
            {employee.connectionIds.map((connectionId) => employee.scopes.map((scope) => (
              <span key={`${connectionId}-${scope}`}>
                <button disabled={busy} onClick={() => { void grant(employee, connectionId, scope) }}>
                  授权 {connectionId}/{scope}
                </button>
                <button disabled={busy} onClick={() => { void revoke(employee.employeeId, connectionId, scope, 'capability') }}>
                  撤销 Capability
                </button>
                <button disabled={busy} onClick={() => { void revoke(employee.employeeId, connectionId, scope, 'approval') }}>
                  撤销查询审批
                </button>
              </span>
            )))}
          </div>}
          {employee.status === 'published' && <div style={actionRowStyle}>
            <span>技能：</span>
            {employee.skills.map((skill) => <span key={skill}>
              <button disabled={busy} onClick={() => { void setSkill(employee.employeeId, skill, false) }}>停用 {skill}</button>
              <button disabled={busy} onClick={() => { void setSkill(employee.employeeId, skill, true) }}>启用 {skill}</button>
            </span>)}
          </div>}
          {employee.status === 'published' && <details>
            <summary>编辑并创建新版本</summary>
            <form onSubmit={(event) => { void updateEmployee(employee, event) }} style={{ display: 'grid', gap: 8, marginTop: 8 }}>
              <input name="name" defaultValue={employee.name} required disabled={busy} />
              <textarea name="persona" defaultValue={employee.persona} disabled={busy} />
              <input name="scopes" defaultValue={employee.scopes.join(',')} disabled={busy} />
              <fieldset disabled={busy}>
                <legend>专家技能</legend>
                {Array.from(new Set([...SKILL_OPTIONS, ...employee.skills])).map((skill) => <label key={skill}>
                  <input type="checkbox" name="skills" value={skill} defaultChecked={employee.skills.includes(skill)} /> {skill}
                </label>)}
              </fieldset>
              <fieldset disabled={busy}>
                <legend>只读工具</legend>
                {TOOL_OPTIONS.map((tool) => <label key={tool}>
                  <input type="checkbox" name="tools" value={tool} defaultChecked={employee.tools.includes(tool)} /> {tool}
                </label>)}
              </fieldset>
              <button type="submit" disabled={busy}>创建新版本</button>
            </form>
          </details>}
        </div>)}
      </section>
      {currentEmployee && employeeSessionId && <section style={panelStyle}>
        <h3>第 4 步 · 查询与分析 · {currentEmployee.name}</h3>
        <p>EmployeeSession：{employeeSessionId}</p>
        <p role="status">{status}</p>
        <form key={`${employeeSessionId}-${currentEmployee.version}`} onSubmit={(event) => { void executeAnalysis(event) }} style={{ display: 'grid', gap: 8 }}>
          <select name="analysisConnectionId" required disabled={busy}>
            {employees.find((employee) => employee.employeeId === currentEmployee.employeeId)
              ?.connectionIds.map((connectionId) => {
              const connection = connections.find((candidate) => candidate.connectionId === connectionId && candidate.status === 'enabled')
              return connection ? <option key={connectionId} value={connectionId}>{connectionId}</option> : null
            })}
          </select>
          <select name="analysisScope" required disabled={busy}>
            {employees.find((employee) => employee.employeeId === currentEmployee.employeeId)
              ?.scopes.map((scope) => <option key={scope} value={scope}>{scope}</option>)}
          </select>
          <input name="field" defaultValue="amount" placeholder="数值字段" required disabled={busy} />
          <button type="submit" disabled={busy}>执行只读查询分析</button>
        </form>
        {analysis && <div role="status">
          <strong>操作状态：{analysis.status}</strong>
          {analysis.reason && <p>{analysis.reason}</p>}
          {analysis.response && <>
            <p>来源：{analysis.response.provenance.connectionId} · 连接 v{analysis.response.provenance.connectionVersion} · {analysis.response.provenance.queriedAt}</p>
            <p>员工定义 v{analysis.response.provenance.employeeDefinitionVersion} · Turn {analysis.response.provenance.turnRequestId} · 调用 {analysis.response.provenance.runtimeCallId}</p>
            <dl>
              <dt>记录数</dt><dd>{analysis.response.analysis.count}</dd>
              <dt>合计</dt><dd>{analysis.response.analysis.sum}</dd>
              <dt>平均值</dt><dd>{analysis.response.analysis.average}</dd>
              <dt>最小 / 最大</dt><dd>{analysis.response.analysis.min} / {analysis.response.analysis.max}</dd>
              <dt>首尾趋势</dt><dd>{analysis.response.analysis.trend}</dd>
            </dl>
            <pre>{JSON.stringify(analysis.response.rows, null, 2)}</pre>
          </>}
        </div>}
      </section>}
    </section>
  )
}
