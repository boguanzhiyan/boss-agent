/** 连接授权后的续跑决策。单独成模块，避免把时序判断藏在 React 渲染里。 */
export type IntegrationFlowStep =
  | 'connection-proposed'
  | 'connection-tested'
  | 'schema-discovered'
  | 'mapping-proposed'
  | 'ontology-published'
  | 'capabilities-published'
  | string

/**
 * 返回要投递给同一个 Boss 会话的唯一一条续跑指令；undefined 表示流程已经
 * 越过需要续跑的阶段，绝不补跑 discover/mapping。
 */
export function connectionResumeInstruction(
  connectionId: string,
  step: IntegrationFlowStep | undefined,
): string | undefined {
  const suffix = '完成后只给事实结论；不要询问我是否已批准，也不要重复请求确认。'
  if (step === 'schema-discovered') {
    return `连接 ${connectionId} 已启用，结构快照已经存在。直接基于已有快照调用 propose_mapping 提交完整语义映射草案，`
      + `不要重复 discover_schema；保存成功后结束本轮。${suffix}`
  }
  if (step === 'connection-tested') {
    return `连接 ${connectionId} 已启用，连接测试已完成。请继续 discover_schema，再基于快照 propose_mapping；`
      + `映射保存成功后结束本轮，不要重复执行已完成步骤。${suffix}`
  }
  if (step === undefined || step === 'connection-proposed') {
    return `连接 ${connectionId} 已启用。请先确认连接测试状态，再完成 discover_schema 和 propose_mapping；`
      + `已完成的步骤不要重复执行，映射保存成功后结束本轮。${suffix}`
  }
  // mapping-proposed / ontology-published / capabilities-published / 其他终态：
  // 发布卡或后续状态已经由流程驱动，补跑只会制造重复消息和重复草案。
  return undefined
}

export interface ResumeActivity {
  readonly running: boolean | undefined
  readonly pendingInteraction: unknown
  readonly pendingSubmissions: readonly unknown[]
  readonly inputAvailable: boolean
}

/** 只有当前 turn、提问卡和已有排队消息都清空后，才允许自动续跑。 */
export function canSubmitConnectionResume(activity: ResumeActivity): boolean {
  return activity.inputAvailable
    && activity.running === false
    && (activity.pendingInteraction === undefined || activity.pendingInteraction === null)
    && activity.pendingSubmissions.length === 0
}

export interface SessionScopedFlow {
  readonly createdBy?: string
}

/** 接入流程由发起它的 Butler 会话创建；发布卡只应回到该会话，不能跨聊天悬挂。 */
export function flowsForSession<T extends SessionScopedFlow>(
  flows: readonly T[],
  sessionId: string | undefined,
): T[] {
  if (sessionId === undefined || sessionId === '') return []
  const owner = `butler:${sessionId}`
  return flows.filter(flow => flow.createdBy === owner)
}

/** 新出现的卡片代表新的待办阶段；旧阶段的状态消息不应继续挂在新卡下面。 */
export function addedCardKeys(previous: readonly string[], next: readonly string[]): string[] {
  const before = new Set(previous)
  return next.filter(key => !before.has(key))
}
