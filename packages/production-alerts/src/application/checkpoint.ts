import { instant, validScope } from '../incident-groups'
import type { EvidenceStatus } from '../incident-policy'
import type { IncidentSignal } from '../incident-types'
import { record } from '../types'
import { WINDOW_MS } from './config'
import type { ApplicationAlertsCheckpoint } from './store'

const SIGNALS: Record<IncidentSignal, true> = { http5xx: true, failures: true, exception: true }
const STATUSES: Record<EvidenceStatus, true> = {
  breach: true,
  healthy: true,
  'no-traffic': true,
  'low-traffic': true,
  partial: true,
  missing: true,
}

const isText = (value: unknown) => typeof value === 'string' && value !== ''
const isTime = (value: unknown) => instant(value) !== undefined
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
const isList = (value: unknown, valid: (item: unknown) => boolean) =>
  Array.isArray(value) && value.every(valid)

function isRange(value: unknown): boolean {
  const range = record(value)
  return isTime(range?.start) && isTime(range?.end)
}

function isEvidence(value: unknown): boolean {
  const evidence = record(value)
  return (
    evidence !== undefined &&
    isCount(evidence.count) &&
    isTime(evidence.firstObservedAt) &&
    isTime(evidence.lastObservedAt) &&
    isList(evidence.errorTypes, isText) &&
    isList(evidence.runtimes, isText) &&
    typeof evidence.truncated === 'boolean' &&
    isList(evidence.releases, (item) => {
      const release = record(item)
      return (
        isText(release?.release) &&
        isCount(release?.count) &&
        isTime(release?.firstObservedAt) &&
        isTime(release?.lastObservedAt)
      )
    })
  )
}

function isIncident(value: unknown): boolean {
  const incident = record(value)
  const peak = record(incident?.peak)
  return (
    incident !== undefined &&
    peak !== undefined &&
    isText(incident.id) &&
    isText(incident.key) &&
    validScope(incident.scope) !== undefined &&
    Object.hasOwn(SIGNALS, String(incident.signal)) &&
    (incident.signal === 'exception'
      ? isText(incident.fingerprint)
      : incident.fingerprint === null) &&
    (incident.status === 'open' || incident.status === 'resolved') &&
    isCount(incident.episode) &&
    isCount(incident.breachWindows) &&
    ['openedAt', 'firstBreachAt', 'lastBreachAt', 'lastEvidenceAt', 'replayUntil'].every((key) =>
      isTime(incident[key]),
    ) &&
    ['recoveryStartedAt', 'resolvedAt', 'floor'].every(
      (key) => incident[key] === null || isTime(incident[key]),
    ) &&
    isCount(peak.count) &&
    (peak.invocations === null || isCount(peak.invocations)) &&
    isRange(peak.window) &&
    (incident.exceptions === null || isEvidence(incident.exceptions)) &&
    isList(incident.windows, (item) => {
      const window = record(item)
      return (
        isRange(window) &&
        Object.hasOwn(STATUSES, String(window?.status)) &&
        typeof window?.counted === 'boolean'
      )
    })
  )
}

function isScopeState(value: unknown): boolean {
  const state = record(value)
  const regression = record(state?.regression)
  return (
    state !== undefined &&
    typeof state.degraded === 'boolean' &&
    isCount(state.episode) &&
    // A degraded episode is identified by its start.
    (state.degraded ? isTime(state.since) : state.since === null) &&
    (state.regression === null ||
      (isText(regression?.from) &&
        isText(regression?.to) &&
        typeof regression?.settled === 'boolean'))
  )
}

/**
 * Refuses a checkpoint that this version did not write or that was altered since. Resuming one
 * would evaluate shifted windows or none, or give decisions unstable ids, without an error.
 */
export function readCheckpoint(value: ApplicationAlertsCheckpoint): ApplicationAlertsCheckpoint {
  const { nowMs, evaluatedUntil, book, scopes } = value
  const valid =
    isCount(nowMs) &&
    isCount(evaluatedUntil) &&
    evaluatedUntil <= nowMs &&
    evaluatedUntil % WINDOW_MS === 0 &&
    book?.version === 1 &&
    isList(book.incidents, isIncident) &&
    record(scopes) !== undefined &&
    Object.values(scopes).every(isScopeState)
  if (!valid) throw new TypeError('The application alerts checkpoint is not valid')
  return value
}
