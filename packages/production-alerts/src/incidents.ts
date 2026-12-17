import { admit, capacity, loadBook, type Opening, toBook } from './incident-book'
import {
  type CollectedGroup,
  collectOccurrences,
  compare,
  type IncidentScope,
  scopeKey,
} from './incident-groups'
import {
  evaluateRecurrence,
  evaluateSeries,
  type IncidentPolicy,
  type ScopeMeasurement,
  validMeasurement,
  windowBounds,
} from './incident-policy'
import { apply } from './incident-transitions'
import type {
  Candidate,
  IncidentBook,
  IncidentReport,
  IncidentSignal,
  IncidentStep,
  IncidentTransition,
  MeasuredWindow,
  UntrackedExceptions,
  Work,
} from './incident-types'

/**
 * Pure incident policy: previous book + one measured window → next book + transitions.
 * Persisting the book and delivering notifications belong to the caller.
 */

export const EMPTY_INCIDENT_BOOK: Readonly<IncidentBook> = Object.freeze({
  version: 1,
  incidents: [],
})

/** Valid measurements by scope; duplicated scopes prove nothing and are dropped entirely. */
function readMeasurements(
  scopes: readonly ScopeMeasurement[],
  report: Pick<IncidentReport, 'rejectedScopes'>,
): Map<string, ScopeMeasurement> {
  const measurements = new Map<string, ScopeMeasurement>()
  const duplicated = new Set<string>()
  for (const value of scopes) {
    const measurement = validMeasurement(value)
    const key = measurement && scopeKey(measurement)
    if (!(measurement && key)) report.rejectedScopes++
    else if (duplicated.has(key)) report.rejectedScopes++
    else if (measurements.delete(key)) {
      duplicated.add(key)
      report.rejectedScopes += 2
    } else measurements.set(key, measurement)
  }
  return measurements
}

/** Evidence for every measured scope, every exception group and every known incident. */
function collectCandidates(
  measurements: Map<string, ScopeMeasurement>,
  groups: Map<string, CollectedGroup>,
  incidents: Iterable<Work>,
  policy: IncidentPolicy,
): Candidate[] {
  const candidates = new Map<string, Candidate>()
  const add = (scope: IncidentScope, signal: IncidentSignal, fingerprint: string | null) => {
    const key = `${scopeKey(scope)}|${fingerprint ? `exception:${fingerprint}` : signal}`
    if (candidates.has(key)) return
    const measurement = measurements.get(scopeKey(scope))
    const group = groups.get(key)
    const evidence =
      signal === 'exception'
        ? evaluateRecurrence(group?.items.length ?? 0, measurement, policy)
        : evaluateSeries(measurement?.series, signal, policy[signal])
    candidates.set(key, { key, scope, signal, fingerprint, evidence, group })
  }
  for (const { orgId, service, environment } of measurements.values()) {
    add({ orgId, service, environment }, 'http5xx', null)
    add({ orgId, service, environment }, 'failures', null)
  }
  for (const group of groups.values()) add(group.scope, 'exception', group.fingerprint)
  for (const incident of incidents) add(incident.scope, incident.signal, incident.fingerprint)
  return [...candidates.values()].sort((a, b) => compare(a.key, b.key))
}

/** Rows for measured counters and incidents; other exception groups are summed per scope. */
function summarizeEvidence(
  candidates: readonly Candidate[],
  measurements: Map<string, ScopeMeasurement>,
  incidents: Map<string, Work>,
  report: Pick<IncidentReport, 'evidence' | 'untracked'>,
): void {
  const untracked = new Map<string, UntrackedExceptions>()
  for (const candidate of candidates) {
    const { key, scope, signal, fingerprint, evidence, group } = candidate
    const scoped = scopeKey(scope)
    if (incidents.has(key) || (signal !== 'exception' && measurements.has(scoped)))
      report.evidence.push({ ...evidence, key, scope, signal, fingerprint })
    else if (signal === 'exception' && evidence.status !== 'breach') {
      const entry = untracked.get(scoped) ?? { scope, groups: 0, occurrences: 0 }
      entry.groups++
      entry.occurrences += group?.items.length ?? 0
      untracked.set(scoped, entry)
    }
  }
  report.untracked = [...untracked.values()]
}

/**
 * Applies one measured window to the book. The input book is not modified. Applying the same
 * window again, or a window already covered by earlier ones, returns no transition and counts
 * nothing twice. Silence, missing coverage and windows without traffic never resolve an incident.
 * The lateness horizon comes from `now`, so one scope's windows never age out another's. `now`
 * must not decrease between steps on the same book: forgotten evidence is protected only by
 * the horizon.
 */
export function advanceIncidents(
  previous: IncidentBook,
  window: MeasuredWindow,
  policy: IncidentPolicy,
  now: string,
): IncidentStep {
  const bounds = windowBounds(window, now, policy)
  const horizon = Date.parse(now) - policy.maxLatenessMs
  const incidents = loadBook(previous, horizon)
  const report: Omit<IncidentReport, 'capacity'> = {
    stale: false,
    evidence: [],
    overflow: [],
    untracked: [],
    rejectedScopes: 0,
    rejectedOccurrences: 0,
  }
  // Windows starting before the horizon may overlap evidence already dropped: never apply them.
  if (bounds.start < horizon) {
    const usage = capacity(incidents, policy)
    return { book: previous, transitions: [], report: { ...report, stale: true, capacity: usage } }
  }
  const measurements = readMeasurements(window.scopes, report)
  const { groups, rejected } = collectOccurrences(window.exceptions, bounds)
  report.rejectedOccurrences = rejected

  const candidates = collectCandidates(measurements, groups, incidents.values(), policy)
  const transitions: IncidentTransition[] = []
  const openings: Opening[] = []
  for (const candidate of candidates) {
    const incident = incidents.get(candidate.key)
    if (!incident) {
      if (candidate.evidence.status === 'breach') openings.push({ candidate })
      continue
    }
    const outcome = apply(incident, candidate, bounds, policy)
    if (outcome === 'recurred') openings.push({ candidate, incident })
    else if (outcome) transitions.push(outcome)
  }
  const { opened, overflow } = admit(openings, incidents, bounds, horizon, policy)
  report.overflow = overflow
  summarizeEvidence(candidates, measurements, incidents, report)
  return {
    book: toBook(incidents, horizon),
    transitions: [...transitions, ...opened].sort((a, b) => compare(a.key, b.key)),
    report: { ...report, capacity: capacity(incidents, policy) },
  }
}
