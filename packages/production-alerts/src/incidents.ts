import {
  type CollectedGroup,
  collectOccurrences,
  compare,
  type IncidentScope,
  type Interval,
  instant,
  iso,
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
import { apply, fromRanges, open, toRanges, transition } from './incident-transitions'
import type {
  Candidate,
  Incident,
  IncidentBook,
  IncidentOverflow,
  IncidentReport,
  IncidentSignal,
  IncidentStep,
  IncidentTransition,
  MeasuredWindow,
  Work,
} from './incident-types'

/**
 * Pure incident policy: previous book + one measured window → next book + transitions.
 * Persisting the book and delivering notifications belong to the caller.
 */

export const EMPTY_INCIDENT_BOOK: Readonly<IncidentBook> = Object.freeze({
  version: 1,
  latestEnd: null,
  incidents: [],
})

/** Valid measurements by scope; duplicated scopes prove nothing and are dropped entirely. */
function readMeasurements(
  scopes: readonly ScopeMeasurement[],
  report: IncidentReport,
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
  incidents: readonly Incident[],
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

/** Opens incidents round-robin across scopes, most frequent first, within both limits. */
function admit(
  openings: readonly Candidate[],
  incidents: Map<string, Work>,
  window: Interval,
  horizon: number,
  policy: IncidentPolicy,
): { opened: IncidentTransition[]; overflow: IncidentOverflow[] } {
  const perScope = new Map<string, number>()
  for (const incident of incidents.values()) {
    const scope = scopeKey(incident.scope)
    perScope.set(scope, (perScope.get(scope) ?? 0) + 1)
  }
  const queues = new Map<string, Candidate[]>()
  for (const candidate of openings) {
    const scope = scopeKey(candidate.scope)
    queues.set(scope, [...(queues.get(scope) ?? []), candidate])
  }
  for (const list of queues.values())
    list.sort((a, b) => (b.evidence.count ?? 0) - (a.evidence.count ?? 0) || compare(a.key, b.key))
  const ordered = [...queues.entries()].sort(([a], [b]) => compare(a, b))
  const ranked = ordered.flatMap(([, list]) => list.map((candidate, rank) => ({ candidate, rank })))
  ranked.sort((a, b) => a.rank - b.rank)

  const opened: IncidentTransition[] = []
  const dropped = new Map<string, IncidentOverflow>()
  for (const { candidate } of ranked) {
    const scope = scopeKey(candidate.scope)
    const used = perScope.get(scope) ?? 0
    if (incidents.size < policy.maxIncidents && used < policy.maxIncidentsPerScope) {
      const incident = open(candidate, window, horizon, policy)
      incidents.set(candidate.key, incident)
      perScope.set(scope, used + 1)
      opened.push(transition(incident, 'opened', window, candidate.evidence))
      continue
    }
    const overflow = dropped.get(scope) ?? {
      scope: candidate.scope,
      droppedIncidents: 0,
      droppedOccurrences: 0,
    }
    overflow.droppedIncidents++
    overflow.droppedOccurrences += candidate.group?.items.length ?? 0
    dropped.set(scope, overflow)
  }
  const overflow = ordered.flatMap(([scope]) => dropped.get(scope) ?? [])
  return { opened, overflow }
}

/**
 * Applies one measured window to the book. The input book is not modified. Applying the same
 * window again, or a window already covered by earlier ones, returns no transition and counts
 * nothing twice. Silence, missing coverage and windows without traffic never resolve an incident.
 */
export function advanceIncidents(
  previous: IncidentBook,
  window: MeasuredWindow,
  policy: IncidentPolicy,
  now: string,
): IncidentStep {
  const bounds = windowBounds(window, now, policy)
  const latest = instant(previous.latestEnd)
  const report: IncidentReport = {
    stale: false,
    evidence: [],
    overflow: [],
    rejectedScopes: 0,
    rejectedOccurrences: 0,
  }
  // Everything before the horizon reads as already applied.
  const horizon = (latest ?? Number.NEGATIVE_INFINITY) - policy.maxLatenessMs
  if (bounds.end <= horizon) {
    report.stale = true
    return { book: previous, transitions: [], report }
  }
  const measurements = readMeasurements(window.scopes, report)
  const { groups, rejected } = collectOccurrences(window.exceptions, bounds)
  report.rejectedOccurrences = rejected

  const incidents = new Map<string, Work>(
    previous.incidents.map((incident) => [
      incident.key,
      {
        ...incident,
        breaches: toRanges(incident.breaches),
        healthy: toRanges(incident.healthy),
        counted: toRanges(incident.counted),
      },
    ]),
  )
  const transitions: IncidentTransition[] = []
  const openings: Candidate[] = []
  for (const candidate of collectCandidates(measurements, groups, previous.incidents, policy)) {
    const { key, scope, signal, fingerprint, evidence } = candidate
    report.evidence.push({ ...evidence, key, scope, signal, fingerprint })
    const incident = incidents.get(key)
    const measurement = measurements.get(scopeKey(scope))
    const step = incident && apply(incident, candidate, measurement, bounds, horizon, policy)
    if (step) transitions.push(step)
    else if (!incident && evidence.status === 'breach') openings.push(candidate)
  }

  const nextLatest = Math.max(latest ?? bounds.end, bounds.end)
  const nextHorizon = nextLatest - policy.maxLatenessMs
  for (const [key, incident] of incidents)
    if (incident.status === 'resolved' && Date.parse(incident.resolvedAt ?? '') <= nextHorizon)
      incidents.delete(key)
  const { opened, overflow } = admit(openings, incidents, bounds, horizon, policy)
  report.overflow = overflow
  return {
    book: toBook(incidents, nextLatest, nextHorizon),
    transitions: [...transitions, ...opened].sort((a, b) => compare(a.key, b.key)),
    report,
  }
}

/** Serializes the book; everything before the horizon reads as applied, so it is dropped. */
function toBook(incidents: Map<string, Work>, latest: number, horizon: number): IncidentBook {
  return {
    version: 1,
    latestEnd: iso(latest),
    incidents: [...incidents.values()]
      .sort((a, b) => compare(a.key, b.key))
      .map((incident) => ({
        ...incident,
        breaches: fromRanges(incident.breaches.filter((range) => range.end > horizon)),
        healthy: fromRanges(incident.healthy),
        counted: fromRanges(incident.counted.filter((range) => range.end > horizon)),
      })),
  }
}
