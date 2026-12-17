import { loadBook, type Memory, replayFloor, retire, toBook } from './incident-book'
import {
  type CollectedGroup,
  collectOccurrences,
  compare,
  type IncidentScope,
  type Interval,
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
import { apply, open, transition } from './incident-transitions'
import type {
  Candidate,
  IncidentBook,
  IncidentOverflow,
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
  tombstones: [],
  scopeFloors: [],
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

function recordOverflow(
  dropped: Map<string, IncidentOverflow>,
  candidate: Candidate,
  refused: boolean,
): void {
  const scope = scopeKey(candidate.scope)
  const overflow = dropped.get(scope) ?? {
    scope: candidate.scope,
    droppedIncidents: 0,
    droppedOccurrences: 0,
    refusedReplays: 0,
  }
  if (refused) overflow.refusedReplays++
  else {
    overflow.droppedIncidents++
    overflow.droppedOccurrences += candidate.group?.items.length ?? 0
  }
  dropped.set(scope, overflow)
}

/**
 * Opens incidents round-robin across scopes, most frequent first. Only open incidents take a
 * slot; a breach starting before an evicted incident's floor is refused and reported instead.
 */
function admit(
  openings: readonly Candidate[],
  memory: Memory,
  window: Interval,
  policy: IncidentPolicy,
): { opened: IncidentTransition[]; overflow: IncidentOverflow[] } {
  const { incidents } = memory
  const perScope = new Map<string, number>()
  let total = 0
  for (const incident of incidents.values())
    if (incident.status === 'open') {
      const scope = scopeKey(incident.scope)
      perScope.set(scope, (perScope.get(scope) ?? 0) + 1)
      total++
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
    const floor = replayFloor(memory, candidate.key, candidate.scope)
    const refused = window.start < floor
    if (!refused && total < policy.maxIncidents && used < policy.maxIncidentsPerScope) {
      const incident = open(candidate, window, floor, policy)
      incidents.set(candidate.key, incident)
      perScope.set(scope, used + 1)
      total++
      opened.push(transition(incident, 'opened', window, candidate.evidence))
    } else recordOverflow(dropped, candidate, refused)
  }
  const overflow = ordered.flatMap(([scope]) => dropped.get(scope) ?? [])
  return { opened, overflow }
}

/** Rows for measured counters and incidents; other exception groups are summed per scope. */
function summarizeEvidence(
  candidates: readonly Candidate[],
  measurements: Map<string, ScopeMeasurement>,
  incidents: Map<string, Work>,
  report: IncidentReport,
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
 * The lateness horizon comes from `now`, so one scope's windows never age out another's.
 */
export function advanceIncidents(
  previous: IncidentBook,
  window: MeasuredWindow,
  policy: IncidentPolicy,
  now: string,
): IncidentStep {
  const bounds = windowBounds(window, now, policy)
  const report: IncidentReport = {
    stale: false,
    evidence: [],
    overflow: [],
    untracked: [],
    rejectedScopes: 0,
    rejectedOccurrences: 0,
  }
  // Windows starting before the horizon may overlap evidence already dropped: never apply them.
  const horizon = Date.parse(now) - policy.maxLatenessMs
  if (bounds.start < horizon) {
    report.stale = true
    return { book: previous, transitions: [], report }
  }
  const measurements = readMeasurements(window.scopes, report)
  const { groups, rejected } = collectOccurrences(window.exceptions, bounds)
  report.rejectedOccurrences = rejected

  const memory = loadBook(previous, horizon)
  const { incidents } = memory
  const candidates = collectCandidates(measurements, groups, incidents.values(), policy)
  const transitions: IncidentTransition[] = []
  const openings: Candidate[] = []
  for (const candidate of candidates) {
    const incident = incidents.get(candidate.key)
    const measurement = measurements.get(scopeKey(candidate.scope))
    const step = incident && apply(incident, candidate, measurement, bounds, policy)
    if (step) transitions.push(step)
    else if (!incident && candidate.evidence.status === 'breach') openings.push(candidate)
  }
  const { opened, overflow } = admit(openings, memory, bounds, policy)
  report.overflow = overflow
  retire(memory, policy)
  summarizeEvidence(candidates, measurements, incidents, report)
  return {
    book: toBook(memory),
    transitions: [...transitions, ...opened].sort((a, b) => compare(a.key, b.key)),
    report,
  }
}
