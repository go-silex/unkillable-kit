import { type IncidentScope, iso, scopeKey } from '../incident-groups'
import type { ScopeMeasurement } from '../incident-policy'
import type { IncidentBook, IncidentReport, IncidentTransition } from '../incident-types'
import { advanceIncidents } from '../incidents'
import { compareReleases } from '../regression'
import type { RegressionThresholds, ReleaseComparison } from '../regression-types'
import { type ApplicationAlertsConfig, type ApplicationTarget, WINDOW_MS } from './config'
import { measureWindow, type ObservedWindow, releaseSample } from './measure'
import { releaseWindows } from './regression-windows'
import type { ApplicationAlertsCheckpoint, ScopeState } from './store'
import type { TargetTelemetry } from './telemetry'

type DecisionBase = {
  /** Stable for one evaluator: its incident transitions, monitoring episode or release pair. */
  id: string
  scope: IncidentScope
  /** Ids of the grouped `opened`, `reopened` and `recovered` transitions, oldest first. */
  transitionIds: string[]
}

/** One thing to report about one scope; the scheduled evaluator posts each as one message. */
export type ApplicationAlertDecision = DecisionBase &
  (
    | { kind: 'incidents' | 'monitoring-degraded' | 'monitoring-restored' }
    | {
        kind: 'regression'
        /** The comparison, with status `regression`. */
        comparison: Exclude<ReleaseComparison, { status: 'invalid' }>
      }
  )

/** What one target's telemetry proved in each evaluated window, oldest first. */
export type ApplicationAlertsCoverage = {
  scope: IncidentScope
  windows: ({ start: string; end: string } & Pick<ScopeMeasurement, 'series' | 'exceptions'>)[]
}

/** What the closed windows of one tick changed. */
export type Evaluation = {
  book: IncidentBook
  /** Report of the last applied window: capacity after the tick. */
  report: IncidentReport | undefined
  transitions: IncidentTransition[]
  coverage: ApplicationAlertsCoverage[]
  overflowed: Set<string>
  /** Scopes that lacked complete evidence in this tick: no monitoring recovery for them. */
  incomplete: Set<string>
  windows: { start: string; end: string }[]
  stale: number
}

export function scopeOf(target: ApplicationTarget): IncidentScope {
  return { orgId: target.orgId, service: target.service, environment: target.environment }
}

/** Applies each closed window `(from, to]`, oldest first, with a non-decreasing `now`. */
export function evaluateWindows(
  config: ApplicationAlertsConfig,
  telemetry: readonly TargetTelemetry[],
  book: IncidentBook,
  range: { from: number; to: number; now: string },
): Evaluation {
  const result: Evaluation = {
    book,
    report: undefined,
    transitions: [],
    coverage: config.targets.map((target) => ({ scope: scopeOf(target), windows: [] })),
    overflowed: new Set(),
    incomplete: new Set(),
    windows: [],
    stale: 0,
  }
  for (let end = range.from + WINDOW_MS; end <= range.to; end += WINDOW_MS) {
    const start = end - WINDOW_MS
    const scopes = config.targets.map((target, index) => {
      const measurement = measureWindow(target, telemetry[index]!, end)
      const until = telemetry[index]!.occurrencesUntil
      // Partial or truncated exceptions can hide refused groups: no evidence of normal capacity.
      const complete =
        measurement.series.coverage === 'complete' &&
        measurement.exceptions === 'complete' &&
        (until === null || end <= until)
      if (!complete) result.incomplete.add(scopeKey(target))
      return measurement
    })
    const exceptions = telemetry.flatMap((item) =>
      item.occurrences.filter((occurrence) => {
        const time = Date.parse(occurrence.observedAt)
        return time >= start && time < end
      }),
    )
    const window = { start: iso(start), end: iso(end), scopes, exceptions }
    const step = advanceIncidents(result.book, window, config.policy, range.now)
    if (step.report.stale) {
      result.stale++
      for (const target of config.targets) result.incomplete.add(scopeKey(target))
      continue
    }
    result.book = step.book
    result.report = step.report
    result.windows.push({ start: window.start, end: window.end })
    result.transitions.push(...step.transitions)
    for (const [index, { series, exceptions }] of scopes.entries())
      result.coverage[index]!.windows.push({
        start: window.start,
        end: window.end,
        series,
        exceptions,
      })
    for (const overflow of step.report.overflow) result.overflowed.add(scopeKey(overflow.scope))
  }
  return result
}

/** Whether the scope and the whole book are below every incident limit after the last step. */
function capacityNormal(report: IncidentReport, key: string): boolean {
  const { capacity } = report
  const usage = capacity.scopes.find((row) => scopeKey(row.scope) === key)
  return (
    capacity.open < capacity.limits.maxIncidents &&
    capacity.retained < capacity.limits.maxRetainedIncidents &&
    (usage?.open ?? 0) < capacity.limits.maxIncidentsPerScope &&
    (usage?.retained ?? 0) < capacity.limits.maxRetainedPerScope
  )
}

/**
 * Degraded monitoring: one warning when a refusal starts an episode, one recovery only after a
 * tick with complete evidence, no refusal and capacity below every limit.
 */
function planMonitoring(
  target: ApplicationTarget,
  state: ScopeState,
  evaluation: Evaluation,
  now: string,
): ApplicationAlertDecision | undefined {
  const scope = scopeOf(target)
  const key = scopeKey(scope)
  const base = { scope, transitionIds: [] }
  if (evaluation.overflowed.has(key)) {
    if (state.degraded) return undefined
    state.degraded = true
    state.episode++
    state.since = now
    // `now` never decreases for an evaluator, so a scope removed and re-added gets a new id.
    const id = `monitoring:${key}:${now}:${state.episode}:degraded`
    return { ...base, id, kind: 'monitoring-degraded' }
  }
  const { report } = evaluation
  if (!(state.degraded && report) || evaluation.incomplete.has(key)) return undefined
  if (!capacityNormal(report, key)) return undefined
  const id = `monitoring:${key}:${state.since}:${state.episode}:restored`
  state.degraded = false
  state.since = null
  return { ...base, id, kind: 'monitoring-restored' }
}

function planIncidents(
  target: ApplicationTarget,
  evaluation: Evaluation,
): ApplicationAlertDecision | undefined {
  const scope = scopeOf(target)
  const key = scopeKey(scope)
  const own = evaluation.transitions.filter(
    (transition) => transition.notify && scopeKey(transition.scope) === key,
  )
  if (!own.length) return undefined
  return {
    id: `incidents:${own[0]!.id}`,
    kind: 'incidents',
    scope,
    transitionIds: own.map((transition) => transition.id),
  }
}

/** Compares the latest release change once it has a final verdict; reports a regression once. */
function planRegression(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  state: ScopeState,
  range: { from: number; to: number; lengthMs: number; thresholds: RegressionThresholds },
): ApplicationAlertDecision | undefined {
  const samples: ObservedWindow[] = []
  for (let end = range.from + WINDOW_MS; end <= range.to; end += WINDOW_MS) {
    samples.push(releaseSample(target, telemetry, end))
  }
  const windows = releaseWindows(samples, range.lengthMs)
  if (!windows) return undefined
  const known = state.regression
  if (known?.from === windows.from && known.to === windows.to && known.settled) return undefined
  const scope = scopeOf(target)
  const comparison = compareReleases({
    scope,
    baseline: {
      start: windows.baseline[0]!.start,
      end: windows.baseline.at(-1)!.end,
      release: windows.from,
    },
    candidate: {
      start: windows.candidate[0]!.start,
      end: windows.candidate.at(-1)!.end,
      release: windows.to,
    },
    samples: [...windows.baseline, ...windows.candidate],
    thresholds: range.thresholds,
  })
  // An early clean verdict is provisional: the candidate is compared again until full length.
  state.regression = {
    from: windows.from,
    to: windows.to,
    settled: comparison.status === 'regression' || windows.full,
  }
  if (comparison.status !== 'regression') return undefined
  return {
    id: `regression:${scopeKey(scope)}:${windows.from}:${windows.to}`,
    kind: 'regression',
    scope,
    transitionIds: [],
    comparison,
  }
}

/** Next per-scope state and the decisions of every configured target, in target order. */
export function planTargets(
  config: ApplicationAlertsConfig,
  state: ApplicationAlertsCheckpoint,
  telemetry: readonly TargetTelemetry[],
  evaluation: Evaluation,
  range: { from: number; to: number; now: string },
) {
  const scopes: Record<string, ScopeState> = {}
  const decisions: ApplicationAlertDecision[] = []
  for (const [index, target] of config.targets.entries()) {
    const key = scopeKey(target)
    const next: ScopeState = state.scopes[key]
      ? { ...state.scopes[key] }
      : { degraded: false, episode: 0, since: null, regression: null }
    scopes[key] = next
    const regression = config.regression
      ? planRegression(target, telemetry[index]!, next, {
          from: range.from,
          to: range.to,
          lengthMs: config.regressionWindowMs,
          thresholds: config.regression,
        })
      : undefined
    const items = [
      planIncidents(target, evaluation),
      planMonitoring(target, next, evaluation, range.now),
      regression,
    ]
    for (const item of items) if (item) decisions.push(item)
  }
  return { scopes, decisions }
}
