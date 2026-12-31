class Gate1OwnerWorkflow extends HTMLElement {
  connectedCallback() {
    this.querySelector('[data-action="run"]').addEventListener('click', () => this.run())
  }

  async run() {
    const input = window.__gate1OwnerWorkflow
    delete window.__gate1OwnerWorkflow
    this.dataset.status = 'running'
    try {
      const result = await this.workflow(input)
      this.querySelector('[data-role="result"]').textContent = JSON.stringify(result)
      this.dataset.status = 'succeeded'
    } catch (error) {
      this.querySelector('[data-role="result"]').textContent = error instanceof Error ? error.message : String(error)
      this.dataset.status = 'failed'
    }
  }

  async api(csrf, method, args = {}) {
    const response = await fetch(`/boss-agent/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': csrf },
      body: JSON.stringify({ payload: { args } }),
    })
    const body = await response.json()
    if (!response.ok || !body.result?.ok) throw new Error(body.error?.code ?? body.result?.error?.code ?? `http-${response.status}`)
    return body.result.value
  }

  async confirm(csrf, action, resource, resourceVersion, params) {
    const confirmation = await this.api(csrf, 'boss-agent/owner/confirmation/request', { action, resource, resourceVersion, params })
    await this.api(csrf, 'boss-agent/owner/confirmation/approve', confirmation)
    return confirmation
  }

  async workflow(input) {
    const csrf = input.csrf
    const connectionId = 'metrics-db'
    const employeeId = 'browser-analyst'
    const scope = 'metrics:read'
    await this.api(csrf, 'boss-agent/owner/connection/create', {
      connectionId,
      type: 'sqlite',
      config: { dbPath: input.dbPath, sql: 'SELECT amount FROM metrics ORDER BY amount', field: 'amount' },
      secret: input.secret,
      idempotencyKey: 'browser-connection-create-1',
    })
    await this.api(csrf, 'boss-agent/owner/connection/test', { connectionId })
    const enabling = await this.confirm(csrf, 'connection-enable', connectionId, 1, { connectionId, version: 1, enabled: true })
    await this.api(csrf, 'boss-agent/owner/connection/enable', {
      connectionId, resourceVersion: 1, ...enabling, idempotencyKey: 'browser-connection-enable-1',
    })
    await this.api(csrf, 'boss-agent/owner/employee/create', {
      employeeId,
      name: 'Browser Analyst',
      persona: 'Read-only data analyst',
      skills: ['analysis'],
      bindings: [],
      tools: ['query'],
      scopes: [scope],
    })
    const publishing = await this.confirm(csrf, 'employee-publish', employeeId, 1, { employeeId, version: 1, publish: true })
    await this.api(csrf, 'boss-agent/owner/employee/publish', { employeeId, resourceVersion: 1, ...publishing })
    const binding = await this.confirm(csrf, 'employee-bind', employeeId, 1, { employeeId, fromVersion: 1, connectionId })
    const bound = await this.api(csrf, 'boss-agent/owner/employee/bind', { employeeId, resourceVersion: 1, connectionId, ...binding })
    await this.api(csrf, 'boss-agent/owner/authorization/grant', { employeeId, connectionId, scope })
    await this.api(csrf, 'boss-agent/owner/employee/project', { employeeDefinitionId: employeeId, employeeDefinitionVersion: bound.version })
    const session = await this.api(csrf, 'session/create', {
      tenantId: 'forged-tenant', userId: 'forged-user', runtimeCallId: 'forged-call',
    })
    const analysis = await this.api(csrf, 'boss-agent/owner/analysis/execute', {
      employeeSessionId: session.employeeSessionId,
      connectionId,
      scope,
      tenantId: 'forged-tenant',
      userId: 'forged-user',
      runtimeCallId: 'forged-call',
      runtimeGeneration: 'forged-generation',
    })
    return {
      sum: analysis.sum,
      average: analysis.average,
      employeeVersion: analysis.provenance.employeeDefinitionVersion,
      runtimeCallId: analysis.provenance.toolCallId,
      sessionId: session.sessionId,
    }
  }
}

customElements.define('boss-agent-owner-workflow', Gate1OwnerWorkflow)
