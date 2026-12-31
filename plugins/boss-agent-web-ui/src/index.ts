import type { Context } from '@deepseek-ai/cordis'
import { createOwnerApi, type OwnerApi } from './client/api.js'
import { applyHostRuntime } from './host-runtime.js'
export { applyHostRuntime } from './host-runtime.js'
export {
  answerReviewConfigFromEnv, applyAnswerReview, citesLowRelevanceNoise, isHighRiskAnswer,
  answerReviewSessionState, createAnswerReviewState,
  type AnswerReviewAgent, type AnswerReviewAuditInput, type AnswerReviewConfig,
  type AnswerReviewSessionEvent,
} from './answer-review-runtime.js'

export { createOwnerApi, type OwnerApi }

export const inject = ['webServer', 'agents', 'agentPresets']

/** Client Session truth is read through the Owner RPC and native Slot hooks.
 * The one-time WS handoff nonce lives only in the client JS realm memory; it is
 * sent as a query parameter because browser WebSocket cannot set headers. */
export function apply(ctx: Context): void {
  applyHostRuntime(ctx)
}
