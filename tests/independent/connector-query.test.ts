import { describe, expect, it, vi } from 'vitest'
import {
  DIALECTS,
  STATUS_TRANSITIONS,
  assertRegisteredIdent,
  assertResultCompleteness,
  assertSingleSelect,
  canTransition,
  compileSelect,
  extractRows,
  inScope,
  isReadOnlyProven,
  requiresScopePushdownOrFallback,
  validateNetworkTarget,
  verifyReadOnly,
  withScopePath,
  type QueryEntitySpec,
} from '@boss-agent/contracts'

const spec: QueryEntitySpec = {
  entity: 'stock',
  table: 'inventory.stock',
  scopeField: 'plant',
  fields: [
    { name: 'plant', column: 'plant_code', filterable: true, groupable: true },
    { name: 'material', column: 'material_code', filterable: true, groupable: true },
    { name: 'quantity', column: 'quantity', aggregatable: true, functions: ['sum'] },
  ],
}

describe('连接器边界纯算法', () => {
  it('注册标识只接受白名单字符集，拒绝注入字符与超长名', () => {
    expect(() => assertRegisteredIdent('plant_code', '列名')).not.toThrow()
    expect(() => assertRegisteredIdent('plant_code; DROP TABLE stock', '列名')).toThrow(/非法/)
    expect(() => assertRegisteredIdent('a'.repeat(65), '列名')).toThrow(/非法/)
  })

  it.each([
    ['SELECT * FROM stock; DROP TABLE stock', '多语句'],
    ['SELECT 1 -- comment', 'SQL 注释'],
    ['SELECT /* comment */ 1', '块注释'],
    ['UPDATE stock SET quantity = 0', 'DML'],
    ['SELECT pg_sleep(10)', '危险函数'],
    ['SELECT 1;', '尾分号之后仍含非法函数', 'SELECT 1; DROP TABLE stock'],
  ])('拒绝 %s（%s）', (text, _label, actual = text) => {
    expect(() => assertSingleSelect(actual)).toThrow(/仅允许 SELECT|禁止多语句|禁止 SQL 注释|禁止 DML|受控聚合函数/)
  })

  it('允许受控单 SELECT 与受控聚合，且不把输入原样拼接', () => {
    expect(() => assertSingleSelect('SELECT COUNT(*) FROM stock')).not.toThrow()
    expect(() => assertSingleSelect('SELECT SUM(quantity) FROM stock')).not.toThrow()
    expect(() => assertSingleSelect('SELECT decode(quantity, 1) FROM stock')).toThrow(/受控聚合函数/)
  })

  it('强制把用户 DataScope AND 到 WHERE，并参数化用户筛选和范围值', () => {
    const result = compileSelect(spec, {
      operation: 'list',
      filters: [{ field: 'material', operator: 'eq', value: "M1' OR 1=1" }],
      limit: 500,
      offset: -3,
    }, { allowedScopes: ['F01', 'F02'] }, DIALECTS.postgres)
    expect(result.text).toContain('WHERE "material_code" = $1 AND "plant_code" IN ($2, $3)')
    expect(result.params).toEqual(["M1' OR 1=1", 'F01', 'F02'])
    expect(result.text).toContain('LIMIT 200 OFFSET 0')
    expect(() => assertSingleSelect(result.text)).not.toThrow()
  })

  it.each([
    ['空 DataScope', { allowedScopes: [] }, { operation: 'list' as const }, /数据范围为空/],
    ['越权范围值', { allowedScopes: ['F01) OR 1=1'] }, { operation: 'list' as const }, /DataScope 值非法/],
    ['未注册字段', { allowedScopes: ['F01'] }, { operation: 'list' as const, filters: [{ field: 'secret', operator: 'eq', value: 'x' }] }, /不支持筛选/],
    ['非法操作符', { allowedScopes: ['F01'] }, { operation: 'list' as const, filters: [{ field: 'material', operator: 'like', value: 'x' }] }, /操作符非法/],
    ['未注册分组字段', { allowedScopes: ['F01'] }, { operation: 'aggregate' as const, groupBy: ['secret'], metrics: [{ field: 'quantity', function: 'count' }] }, /不支持分组/],
    ['未登记 SUM', { allowedScopes: ['F01'] }, { operation: 'aggregate' as const, metrics: [{ field: 'material', function: 'sum' }] }, /不支持 SUM/],
  ])('compileSelect 拒绝 %s', (_label, scope, query, pattern) => {
    expect(() => compileSelect(spec, query as never, scope, DIALECTS.postgres)).toThrow(pattern as RegExp)
  })

  it('COUNT/聚合始终带 DataScope，且多方言只改变占位符/分页表达', () => {
    const pgCount = compileSelect(spec, { operation: 'count' }, { allowedScopes: ['F01'] }, DIALECTS.postgres)
    expect(pgCount.text).toContain('WHERE "plant_code" IN ($1)')
    const mysqlList = compileSelect(spec, { operation: 'list' }, { allowedScopes: ['F01'] }, DIALECTS.mysql)
    expect(mysqlList.text).toContain('`plant_code` IN (?)')
    const oracleAgg = compileSelect(spec, {
      operation: 'aggregate',
      groupBy: ['material'],
      metrics: [{ field: 'quantity', function: 'sum' }],
    }, { allowedScopes: ['F01'] }, DIALECTS.oracle)
    expect(oracleAgg.text).toContain('SUM("quantity")')
    expect(oracleAgg.text).toContain('WHERE "plant_code" IN (:1)')
    expect(() => assertSingleSelect(oracleAgg.text)).not.toThrow()
  })

  it('只读证明三项均真才允许，任何探测异常都 fail-closed', async () => {
    const probe = {
      accountReadOnly: vi.fn(async () => true),
      sessionReadOnly: vi.fn(async () => true),
      tablesReadOnly: vi.fn(async () => true),
    }
    expect(isReadOnlyProven(await verifyReadOnly(probe, ['stock']))).toBe(true)
    expect(probe.tablesReadOnly).toHaveBeenCalledWith(['stock'])
    expect(isReadOnlyProven({ accountReadOnly: true, sessionReadOnly: true, tablesReadOnly: false })).toBe(false)
    const failing = { ...probe, tablesReadOnly: vi.fn(async () => { throw new Error('probe failed') }) }
    expect(isReadOnlyProven(await verifyReadOnly(failing, ['stock']))).toBe(false)
  })

  it('公开面拒绝未登记主机、非 HTTPS、内嵌凭据及 DNS 解析到非公网地址', async () => {
    const network = { mode: 'public' as const, allowHosts: ['erp.example.com'], resolve: vi.fn(async () => ['93.184.216.34']) }
    expect((await validateNetworkTarget('https://erp.example.com/api', network)).hostname).toBe('erp.example.com')
    await expect(validateNetworkTarget('http://erp.example.com/api', network)).rejects.toThrow(/https/)
    await expect(validateNetworkTarget('https://evil.example.com/api', network)).rejects.toThrow(/未登记/)
    await expect(validateNetworkTarget('https://user:pass@erp.example.com/api', network)).rejects.toThrow(/凭据/)
    await expect(validateNetworkTarget('https://erp.example.com/api', { ...network, resolve: undefined })).rejects.toThrow(/DNS 解析钩子/)
    for (const address of ['10.0.0.5', '169.254.169.254', '192.0.0.9', '::1', '2001:db8::1', '::ffff:10.0.0.5', 'not-an-ip']) {
      const ssrf = { ...network, resolve: vi.fn(async () => [address]) }
      await expect(validateNetworkTarget('https://erp.example.com/api', ssrf)).rejects.toThrow(/非公网地址|解析结果非法/)
    }
  })

  it('内网策略要求登记地址为私有 IP，禁止域名解析到公网地址', async () => {
    const network = { mode: 'intranet' as const, allowHosts: ['10.0.0.8'], allowPorts: [8443], resolve: vi.fn(async () => ['10.0.0.8']) }
    expect((await validateNetworkTarget('https://10.0.0.8:8443/api', network)).hostname).toBe('10.0.0.8')
    await expect(validateNetworkTarget('https://erp.example.com/api', network)).rejects.toThrow(/私有 IP|未登记/)
    const leaked = { ...network, resolve: vi.fn(async () => ['8.8.8.8']) }
    await expect(validateNetworkTarget('https://10.0.0.8:8443/api', leaked)).rejects.toThrow(/公网地址/)
    const redirected = { ...network, resolve: vi.fn(async () => ['10.0.0.9']) }
    await expect(validateNetworkTarget('https://10.0.0.8:8443/api', redirected)).rejects.toThrow(/不一致/)
  })

  it('loopback、链路本地、云元数据与 IPv6 映射别名一律 fail-closed', async () => {
    for (const host of [
      '169.254.169.254', '[::ffff:7f00:1]', '[::ffff:a9fe:a9fe]',
      '[64:ff9b::7f00:1]', '[2002:7f00:1::]', '[fe80::1]',
    ]) {
      const network = { mode: 'intranet' as const, allowHosts: [host], allowPorts: [80], resolve: vi.fn(async () => [host]) }
      await expect(validateNetworkTarget(`http://${host}/latest/meta-data`, network)).rejects.toThrow(/loopback|链路本地|元数据|非法/)
    }
    const rebound = { mode: 'intranet' as const, allowHosts: ['10.0.0.8'], allowPorts: [80], resolve: vi.fn(async () => ['169.254.169.254']) }
    await expect(validateNetworkTarget('http://10.0.0.8/api', rebound)).rejects.toThrow(/loopback|链路本地|元数据/)
    const reboundWithMockPolicy = { ...rebound, allowLoopback: true }
    await expect(validateNetworkTarget('http://10.0.0.8/api', reboundWithMockPolicy)).rejects.toThrow(/非公网地址|链路本地|元数据/)
    const metadataWithMockPolicy = {
      mode: 'intranet' as const,
      allowHosts: ['169.254.169.254'],
      allowPorts: [80],
      allowLoopback: true,
      resolve: vi.fn(async () => ['169.254.169.254']),
    }
    await expect(validateNetworkTarget('http://169.254.169.254/latest/meta-data', metadataWithMockPolicy)).rejects.toThrow(/loopback|链路本地|元数据|非法/)
  })

  it('嵌套行提取只接受对象行，拒绝非 JSON/超大响应/数组路径/原型链路径', () => {
    const rows = [{ plant: 'F01' }, null, ['bad'], { plant: 'F02' }]
    const body = JSON.stringify({ data: { rows } })
    expect(extractRows({ data: { rows } }, 'data.rows')).toEqual([{ plant: 'F01' }, { plant: 'F02' }])
    expect(() => extractRows({ data: { rows } }, 'data.rows', { maxBytes: 10 })).toThrow(/响应超过上限/)
    expect(extractRows(body, 'data.rows')).toEqual([{ plant: 'F01' }, { plant: 'F02' }])
    expect(extractRows({ data: [{ plant: 'F01' }] }, 'data.rows')).toBeUndefined()
    expect(extractRows({ data: { rows: 'not-array' } }, 'data.rows')).toBeUndefined()
    expect(() => extractRows('not-json', 'data.rows')).toThrow(/合法 JSON/)
    expect(() => extractRows(body, 'data.rows', { maxBytes: 10 })).toThrow(/响应超过上限/)
    expect(() => extractRows({ constructor: { prototype: [] } }, '__proto__')).toThrow(/rowsPath 非法/)
  })

  it('连接状态机只允许登记转变，禁止从 draft 直接启用', () => {
    expect(canTransition('draft', 'testing')).toBe(true)
    expect(canTransition('testing', 'ready')).toBe(true)
    expect(canTransition('ready', 'enabled')).toBe(true)
    expect(canTransition('draft', 'enabled')).toBe(false)
    expect(canTransition('enabled', 'enabled')).toBe(false)
    expect(Object.isFrozen(STATUS_TRANSITIONS)).toBe(true)
  })

  it('无下推且无有限服务端过滤必须拒绝；下推参数只写登记 origin 的相对路径', () => {
    expect(requiresScopePushdownOrFallback({ scopeField: 'plant', scopePushdown: { param: 'plant' } })).toBe('pushdown')
    expect(requiresScopePushdownOrFallback({ scopeField: 'plant', fallbackFilter: { maxRows: 200, maxBytes: 65536, reason: '源端受限过滤' } })).toBe('fallback')
    expect(requiresScopePushdownOrFallback({ scopeField: 'plant' })).toBe('reject')
    expect(requiresScopePushdownOrFallback({ scopeField: 'plant', fallbackFilter: { maxRows: 0, maxBytes: 1, reason: '' } })).toBe('reject')
    expect(requiresScopePushdownOrFallback({ fallbackFilter: { maxRows: 200, maxBytes: 65536, reason: '源端受限过滤' } })).toBe('reject')
    expect(withScopePath('/api/stock?limit=10', 'plant', ['F01', 'F02'])).toBe('/api/stock?limit=10&plant=F01%2CF02')
    expect(() => withScopePath('/api/stock', 'plant', [])).toThrow(/数据范围为空/)
    expect(() => withScopePath('https://evil.example.com/api', 'plant', ['F01'])).toThrow(/origin/)
  })

  it('fallback 过滤只返回用户 DataScope 内的数据；结果达到上限不得输出统计/聚合', () => {
    expect(inScope({ plant: 'F01' }, 'plant', ['F01'])).toBe(true)
    expect(inScope({ plant: 'F02' }, 'plant', ['F01'])).toBe(false)
    expect(inScope({ plant: undefined }, 'plant', ['F01'])).toBe(false)
    const inherited = Object.create({ plant: 'F01' }) as Record<string, unknown>
    expect(inScope(inherited, 'plant', ['F01'])).toBe(false)
    expect(() => assertResultCompleteness('count', 200, 200)).toThrow(/完整性上限/)
    expect(() => assertResultCompleteness('aggregate', 199, 200)).not.toThrow()
    expect(() => assertResultCompleteness('aggregate', 199, 200, { truncated: true })).toThrow(/不完整/)
    expect(() => assertResultCompleteness('aggregate', 199, 200, { hasMore: true })).toThrow(/不完整/)
  })
})
