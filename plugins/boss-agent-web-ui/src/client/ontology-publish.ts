import { OwnerApiError, type OwnerApi } from './api.js'

export interface OntologyChallenge {
  readonly confirmationId: string
  readonly nonce: string
}

export interface AcknowledgedDisclosures extends OntologyChallenge {
  readonly disclosures: readonly string[]
}

export interface OntologyPublishResult {
  readonly version: number
  readonly published: { entityTypes: number; relationshipTypes: number; metrics: number }
  readonly relationshipDecisions?: readonly { item: string; status: string }[]
  readonly verification?: {
    complete: boolean
    coverage?: { complete: boolean; detail: string }
  }
}

export type OntologyPublishOutcome =
  | {
      readonly kind: 'disclosures'
      readonly challenge: OntologyChallenge
      readonly disclosures: readonly string[]
    }
  | {
      readonly kind: 'published'
      readonly result: OntologyPublishResult
    }

function sameDisclosures(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * 发布确认的两段式交互：首次请求只负责取披露；Owner 点“知晓限制”后才批准。
 * 确认 challenge 默认 60 秒有效，阅读披露可能超时。超时只允许换发一次并继续
 * 同一个 Owner 已确认的动作；若换发后的披露发生变化，必须重新给 Owner 看。
 */
export async function publishOntologyWithRenewal(
  api: OwnerApi,
  connectionId: string,
  acknowledged?: AcknowledgedDisclosures,
): Promise<OntologyPublishOutcome> {
  let challenge: OntologyChallenge | undefined = acknowledged === undefined
    ? undefined
    : { confirmationId: acknowledged.confirmationId, nonce: acknowledged.nonce }
  let hasAcknowledged = acknowledged !== undefined
  let acceptedDisclosures = acknowledged?.disclosures ?? []
  let canRenew = true

  for (;;) {
    if (challenge === undefined) {
      const issued = await api.request<{
        confirmation: { confirmationId: string }
        nonce: string
        disclosures?: readonly string[]
      }>('confirmation/request', {
        action: 'ontology.publish',
        resourceId: connectionId,
        resourceVersion: 1,
        params: { connectionId },
      })
      challenge = {
        confirmationId: issued.confirmation.confirmationId,
        nonce: issued.nonce,
      }
      const disclosures = issued.disclosures ?? []
      if (disclosures.length > 0 && (!hasAcknowledged || !sameDisclosures(disclosures, acceptedDisclosures))) {
        return { kind: 'disclosures', challenge, disclosures }
      }
      // 换发时披露未变：沿用 Owner 刚才的确认，不再要求点第二次。
      acceptedDisclosures = disclosures
      hasAcknowledged = true
    }

    try {
      await api.request('confirmation/approve', {
        confirmationId: challenge.confirmationId,
        nonce: challenge.nonce,
      })
      const result = await api.request<OntologyPublishResult>('integration/publish-ontology', {
        connectionId,
        confirmationId: challenge.confirmationId,
        nonce: challenge.nonce,
        confirmedBy: 'owner',
      })
      return { kind: 'published', result }
    } catch (error) {
      const expired = error instanceof OwnerApiError && error.code === 'confirmation-expired'
      if (!expired || !canRenew) throw error
      canRenew = false
      challenge = undefined
    }
  }
}
