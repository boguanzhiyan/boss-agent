/**
 * Boss Agent 最小企业能力服务（只读）。
 *
 * 架构约束：本包属于 Boss Agent 企业能力层，禁止引用任何 @deepseek-ai/* 包或
 * Harness 运行时类型；Agent 侧（插件）与 API 侧共用同一服务入口。
 *
 * 数据安全：所有返回均按调用主体的 dataScopes 过滤；即使调用方绕过
 * pre-execute 直接到达本服务，越权数据也不会返回。
 */

export class ScopeViolationError extends Error {
  constructor(readonly code: string) {
    super(`主体无权访问资源 ${code}`)
    this.name = 'ScopeViolationError'
  }
}

export interface RegionInfo {
  code: string
  name: string
  readonlyEnabled: boolean
}

export interface ServiceStatus {
  service: string
  version: string
  timestamp: string
  regionCount: number
}

const REGIONS: readonly RegionInfo[] = [
  { code: 'CN-NORTH', name: '华北', readonlyEnabled: true },
  { code: 'CN-EAST', name: '华东', readonlyEnabled: true },
  { code: 'CN-SOUTH', name: '华南', readonlyEnabled: true },
]

export class BossAgentCapabilityService {
  constructor(private readonly version: string = '0.1.0') {}

  status(): ServiceStatus {
    return {
      service: '@boss-agent/capabilities',
      version: this.version,
      timestamp: new Date().toISOString(),
      regionCount: REGIONS.length,
    }
  }

  /** 只读：返回主体数据范围内、开放只读的区域。 */
  listReadableRegions(dataScopes: readonly string[]): readonly RegionInfo[] {
    return REGIONS.filter((region) => region.readonlyEnabled && dataScopes.includes(region.code))
  }

  /** 只读：按代码描述单个区域；超出主体数据范围即拒绝（服务边界校验）。 */
  describeRegion(dataScopes: readonly string[], code: string): RegionInfo {
    if (!dataScopes.includes(code)) throw new ScopeViolationError(code)
    const region = REGIONS.find((candidate) => candidate.code === code)
    if (region === undefined) throw new ScopeViolationError(code)
    return region
  }
}
