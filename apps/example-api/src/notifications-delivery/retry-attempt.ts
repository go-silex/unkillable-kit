import type { DeliveryRef } from '@kit/notifications'
import { recordRetryDeadline } from '@kit/notifications/repos'
import type { KitDb } from '../lib/db-type'
import { createDeliveryRetryableError } from './retry'
import { type DeliveryAttemptResult, type DeliveryOutcome, deliveryCodeSchema } from './types'

export const SEND_STEP_BUDGET_MS = 60_000
export const SEND_STEP_TIMEOUT = '1 minute'
const DEADLINE_WRITE_BOUND_MS = 5_000
const THROW_MARGIN_MS = 1_000

function deadlineAt(now: number, hint: number | undefined): number {
  const seconds = Math.min(86_400, Math.max(1, Math.ceil(hint ?? 60)))
  return now + seconds * 1_000
}

export async function handleRetryable(
  db: KitDb,
  ref: DeliveryRef,
  result: Extract<DeliveryAttemptResult, { status: 'retryable' }>,
  startedAt = Date.now(),
): Promise<DeliveryOutcome> {
  const hint = result.retryAfterSeconds
  if (hint !== undefined && Number.isFinite(hint) && hint >= 0 && hint > 86_400) {
    return { status: 'failed', code: 'retry_after_exceeds_budget' }
  }
  const code = deliveryCodeSchema.safeParse(result.code)
  const diagnosticCode = code.success ? code.data : 'delivery_attempt_interrupted'
  const validHint = hint !== undefined && Number.isFinite(hint) && hint >= 0 ? hint : undefined
  const error = createDeliveryRetryableError({
    code: diagnosticCode,
    ...(validHint === undefined ? {} : { retryAfterSeconds: validHint }),
  })
  const room = SEND_STEP_BUDGET_MS - (Date.now() - startedAt) - THROW_MARGIN_MS
  const waitMs = Math.min(DEADLINE_WRITE_BOUND_MS, Math.max(0, room))
  if (waitMs > 0) {
    await Promise.race([
      recordRetryDeadline(db, ref, deadlineAt(Date.now(), validHint)).catch(() => {
        console.error('notification_delivery_retry_deadline_interrupted', { orgId: ref.orgId })
      }),
      new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs)
      }),
    ])
  }
  throw error
}
