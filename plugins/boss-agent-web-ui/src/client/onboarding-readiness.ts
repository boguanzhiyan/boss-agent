import type {
  OwnerConnection,
  OwnerIntegrationFlowRow,
} from './product-types.js'

export type OwnerOnboardingStatus = 'incomplete' | 'ready'

export type OwnerOnboardingStepId =
  | 'connection' | 'schema' | 'ontology' | 'capabilities'

export interface OwnerOnboardingStep {
  readonly id: OwnerOnboardingStepId
  readonly label: string
  readonly done: boolean
  readonly hint: string
}

export interface OwnerOnboardingReadiness {
  readonly status: OwnerOnboardingStatus
  readonly badge: string
  readonly headline: string
  readonly note: string
  readonly steps: readonly OwnerOnboardingStep[]
  readonly doneCount: number
}

/**
 * 与后端 IntegrationFlowStep 一一对应。published/failed 行会留在同一张表里，
 * 所以“当前完成度”取可见流程里最高的已到达步骤，而不是只看 activeFlow。
 */
const FLOW_STEP_RANK: Readonly<Record<string, number>> = Object.freeze({
  'connection-proposed': 1,
  'connection-tested': 2,
  'schema-discovered': 3,
  'mapping-proposed': 4,
  'ontology-published': 5,
  'capabilities-published': 6,
})

function latestFlowRank(flows: readonly OwnerIntegrationFlowRow[], connectionId: string): number {
  let rank = 0
  let newest = ''
  for (const flow of flows) {
    if (flow.connectionId !== connectionId || flow.status === 'failed') continue
    const candidate = FLOW_STEP_RANK[flow.step] ?? 0
    const updatedAt = flow.updatedAt ?? ''
    if (candidate > rank || (candidate === rank && updatedAt > newest)) {
      rank = candidate
      newest = updatedAt
    }
  }
  return rank
}

/**
 * 服务更新完成信号只由用户可见、可理解的接入事实推导：连接状态和持久化
 * 接入流程步骤。专家会话代际对齐由后台自动完成，不作为用户步骤展示；也不
 * 把 capability 草案误读成授权。
 */
export function deriveOnboardingReadiness(input: {
  connection: OwnerConnection | null
  flows: readonly OwnerIntegrationFlowRow[]
}): OwnerOnboardingReadiness {
  const { connection, flows } = input
  const rank = connection ? latestFlowRank(flows, connection.connectionId) : 0

  const steps: readonly OwnerOnboardingStep[] = [
    {
      id: 'connection',
      label: '连接已启用',
      done: connection?.status === 'enabled',
      hint: connection?.status === 'enabled' ? '专家查询有权放行' : '专家查询不会放行',
    },
    {
      id: 'schema',
      label: '表结构已发现',
      done: rank >= FLOW_STEP_RANK['schema-discovered']!,
      hint: rank >= FLOW_STEP_RANK['schema-discovered']! ? '已取得 SchemaSnapshot' : '等待 Boss Agent 完成接入探查',
    },
    {
      id: 'ontology',
      label: '本体已发布',
      done: rank >= FLOW_STEP_RANK['ontology-published']!,
      hint: rank >= FLOW_STEP_RANK['ontology-published']! ? '语义映射已落库' : '映射草案还需要你确认发布',
    },
    {
      id: 'capabilities',
      label: '能力草案已提出',
      done: rank >= FLOW_STEP_RANK['capabilities-published']!,
      hint: rank >= FLOW_STEP_RANK['capabilities-published']!
        ? '本体发布后已自动生成；授权仍需在「AI 员工」里单独确认'
        : '本体发布后自动生成',
    },
  ]

  const doneCount = steps.filter(step => step.done).length
  const allFlowStepsDone = rank >= FLOW_STEP_RANK['capabilities-published']! && connection?.status === 'enabled'
  const status: OwnerOnboardingStatus = !connection ? 'incomplete'
    : allFlowStepsDone ? 'ready'
      : 'incomplete'

  const badge = status === 'ready' ? '服务已更新'
    : `接入中 ${doneCount}/4`

  const headline = !connection ? '还没有可接入的连接'
    : status === 'ready' ? '接入内容已就绪，可以让 AI 专家使用新数据'
      : `接入进行中：已完成 ${doneCount}/4 项`

  return {
    status,
    badge,
    headline,
    note: '本体发布后已自动生成能力草案；授权仍需在「AI 员工」里单独确认。',
    steps,
    doneCount,
  }
}
