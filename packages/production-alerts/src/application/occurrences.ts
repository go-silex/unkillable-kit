import type { ExceptionOccurrence, Runtime } from '../incident-groups'
import type { ApplicationTarget } from './config'

/** A renderable `service.version` token. */
export const RELEASE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const FINGERPRINT = /^[0-9a-f]{32}$/
const ERROR_TYPE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/

/** One stored `kit.exception` record as the telemetry read returns it. */
export type EventRow = {
  observed_at: number
  release: string | null
  error_type: string | null
  fingerprint: unknown
  runtime: unknown
}

/**
 * The target's occurrences among stored `kit.exception` records; `rejectedAt` keeps the time of
 * each rejected one, `null` when the time itself is unusable.
 */
export function acceptOccurrences(eventRows: EventRow[], target: ApplicationTarget) {
  const occurrences: ExceptionOccurrence[] = []
  const rejectedAt: (number | null)[] = []
  for (const row of eventRows) {
    const occurrence = acceptOccurrence(row, target)
    if (occurrence) occurrences.push(occurrence)
    else rejectedAt.push(Number.isSafeInteger(row.observed_at) ? row.observed_at : null)
  }
  return { occurrences, rejectedAt }
}

function acceptOccurrence(
  row: EventRow,
  target: ApplicationTarget,
): ExceptionOccurrence | undefined {
  const { fingerprint, runtime } = row
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) return undefined
  if (runtime !== 'browser' && runtime !== 'server') return undefined
  if (row.error_type === null || !ERROR_TYPE.test(row.error_type)) return undefined
  if (row.release === null || !RELEASE.test(row.release)) return undefined
  if (!Number.isSafeInteger(row.observed_at)) return undefined
  return {
    orgId: target.orgId,
    service: target.service,
    environment: target.environment,
    observedAt: new Date(row.observed_at).toISOString(),
    fingerprint,
    errorType: row.error_type,
    runtime: runtime as Runtime,
    release: row.release,
  }
}
