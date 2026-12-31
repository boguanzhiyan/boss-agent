/**
 * 工作流实例状态取值（管理面值域校验用）。
 *
 * **为什么手写而不 import**：`apps/capability-api` 的依赖不含 `@boss-agent/workflow`
 * （见 package.json），而 `WorkflowStatus` 只存在于 `@boss-agent/workflow` 的
 * `workflow-types.ts` 且是**编译期类型**（运行时擦除）。因此运行时可用的
 * 取值集合只能在此镜像一份。
 *
 * **两处来源必须同时对齐**：
 *   - `packages/boss-agent-workflow/src/workflow-types.ts:8-19`（TypeScript 联合类型）
 *   - `storage/migrations/0012-compensation-state-machine.sql:71-75`（SQLite CHECK）
 *
 * **漂移防护**：`tests/capability-api/admin-t5.test.ts` 做双向验证——
 * ① 类型级：本数组的每个值可赋给 `@boss-agent/workflow` 的 `WorkflowStatus`；
 * ② 运行级：每个值写库被 CHECK 接受、非法值被拒绝。
 * 任一处漂移都会让测试转红，而不是让管理面静默接受一个引擎不存在的状态。
 */

/** 与 0012 迁移 CHECK 约束逐一对应的九个实例状态。 */
export const WORKFLOW_STATUSES = [
  'running',
  'waiting',
  'blocked',
  'cancelling',
  'cancelled',
  'succeeded',
  'failed',
  // H3-2：补偿进行中 / 补偿完成
  'compensating',
  'compensated',
] as const

export type WorkflowStatusValue = (typeof WORKFLOW_STATUSES)[number]

/** 值域校验用的集合（`parseAdminQuery` 的 engineStatus 参数）。 */
export const WORKFLOW_STATUS_SET: ReadonlySet<string> = new Set(WORKFLOW_STATUSES)

/** 供 400 错误消息使用的可读枚举串。 */
export const WORKFLOW_STATUSES_TEXT = WORKFLOW_STATUSES.join('/')

/**
 * 工作流**意图**阶段取值（workflows 端点 `phase` 参数的值域校验用）。
 *
 * 与实例状态（上面的 WORKFLOW_STATUSES）是两套不同语义：实例状态在
 * `boss_agent_workflow_instances.status`（引擎派生），意图阶段在
 * `boss_agent_workflow_intents.phase`（意图生命周期）。I-24 的教训：两者不可混用——
 * T4 曾把 `?status=` 当 phase 传入，而 Spec 03 §2.4 声明的参数名是 `phase`。
 *
 * 来源：`storage/migrations/0004-workflow-business-service.sql:26-29` 的 CHECK。
 * 漂移防护：`tests/capability-api/admin-read-surface.test.ts` 逐值写库验证。
 */
export const WORKFLOW_INTENT_PHASES = [
  'created',
  'materializing',
  'started',
  'start_failed',
  'cancel_requested',
  'cancelled',
] as const

export type WorkflowIntentPhase = (typeof WORKFLOW_INTENT_PHASES)[number]

/** 值域校验用的集合（`parseAdminQuery` 的 phase 参数）。 */
export const WORKFLOW_INTENT_PHASE_SET: ReadonlySet<string> = new Set(WORKFLOW_INTENT_PHASES)

/** 供 400 错误消息使用的可读枚举串。 */
export const WORKFLOW_INTENT_PHASES_TEXT = WORKFLOW_INTENT_PHASES.join('/')
