import { ConfigError } from '../config'
import { type IncidentScope, iso, scopeKey } from '../incident-groups'
import type { Incident, IncidentBook, IncidentTransition } from '../incident-types'
import { record } from '../types'
import { type ApplicationAlertsConfig, readApplicationAlertsConfig, WINDOW_MS } from './config'
import {
  type ApplicationAlertDecision,
  type ApplicationAlertsCoverage,
  evaluateWindows,
  planTargets,
  scopeOf,
} from './plan'
import { type ApplicationAlertsCheckpoint, emptyCheckpoint } from './store'
import { type AlertsD1Database, readTargetTelemetry } from './telemetry'

export type ApplicationAlertsDecisions = {
  /** `idle`: no closed window to evaluate (for example a duplicate tick); nothing decided. */
  status: 'idle' | 'evaluated'
  /**
   * State to persist and pass to the next call: plain JSON, unchanged when `idle`. Its book holds
   * every retained incident, with the exception evidence of a transition's `incidentId`.
   */
  checkpoint: ApplicationAlertsCheckpoint
  /** Evaluated windows, oldest first. */
  windows: { start: string; end: string }[]
  /** Closed windows that the catch-up limit or the lateness horizon left unevaluated. */
  skippedWindows: number
  /**
   * Every incident transition with its evidence, by window then incident key. `continued` ones
   * have `notify: false` and belong to no decision.
   */
  transitions: IncidentTransition[]
  /**
   * What the scheduled evaluator would post, one entry per message, with the same ids. Deliver an
   * id once: a regression id comes back when the same release change happens again.
   */
  decisions: ApplicationAlertDecision[]
  /** One entry per configured target, in configuration order, with each evaluated window. */
  coverage: ApplicationAlertsCoverage[]
  /** Scopes whose monitoring is degraded after this evaluation. */
  degraded: IncidentScope[]
}

export type ApplicationAlertsDecideOptions = {
  now: Date
  /** The `checkpoint` of the previous call; `null` starts empty. */
  checkpoint: ApplicationAlertsCheckpoint | null
}

/**
 * The decisions of `runApplicationAlerts` as data, for a caller that applies its own delivery
 * policy. Only reads telemetry from `db`: it never writes, sends, or reads the evaluator's stored
 * state. The caller persists the returned checkpoint and is its single writer.
 */
export async function decideApplicationAlerts(
  db: AlertsD1Database,
  configText: string,
  options: ApplicationAlertsDecideOptions,
): Promise<ApplicationAlertsDecisions> {
  const config = readApplicationAlertsConfig(configText)
  const checkpoint = options.checkpoint ? readCheckpoint(options.checkpoint) : emptyCheckpoint()
  return decide(db, config, checkpoint, options.now.getTime())
}

/** The single decision path, shared by the scheduled, dry-run and structured callers. */
export async function decide(
  db: AlertsD1Database,
  config: ApplicationAlertsConfig,
  checkpoint: ApplicationAlertsCheckpoint,
  clock: number,
): Promise<ApplicationAlertsDecisions> {
  const { nowMs, now, closedEnd, from, skipped } = tickRange(config, checkpoint, clock)
  if (closedEnd <= from)
    return {
      status: 'idle',
      checkpoint,
      windows: [],
      skippedWindows: skipped,
      transitions: [],
      decisions: [],
      coverage: config.targets.map((target) => ({ scope: scopeOf(target), windows: [] })),
      degraded: [],
    }

  const metricsFrom = config.regression
    ? Math.min(from, closedEnd - 2 * config.regressionWindowMs)
    : from
  const windowCount = (closedEnd - from) / WINDOW_MS
  const telemetry = await Promise.all(
    config.targets.map((target) =>
      readTargetTelemetry(
        db,
        target,
        { metricsFrom, from, to: closedEnd },
        config.maxOccurrencesPerWindow * windowCount,
      ),
    ),
  )
  const book = admitBook(config, checkpoint.book)
  const evaluation = evaluateWindows(config, telemetry, book, { from, to: closedEnd, now })
  if (skipped) for (const target of config.targets) evaluation.incomplete.add(scopeKey(target))

  const { scopes, decisions } = planTargets(config, checkpoint, telemetry, evaluation, {
    from: metricsFrom,
    to: closedEnd,
    now,
  })
  return {
    status: 'evaluated',
    checkpoint: { nowMs, evaluatedUntil: closedEnd, book: evaluation.book, scopes },
    windows: evaluation.windows,
    skippedWindows: skipped + evaluation.stale,
    transitions: evaluation.transitions,
    decisions,
    coverage: evaluation.coverage,
    degraded: config.targets.filter((target) => scopes[scopeKey(target)]!.degraded).map(scopeOf),
  }
}

/**
 * Refuses a checkpoint this version cannot resume. A malformed cursor would otherwise evaluate no
 * window, or shifted ones, without an error.
 */
function readCheckpoint(checkpoint: ApplicationAlertsCheckpoint): ApplicationAlertsCheckpoint {
  const { nowMs, evaluatedUntil, book, scopes } = checkpoint
  const valid =
    Number.isSafeInteger(nowMs) &&
    Number.isSafeInteger(evaluatedUntil) &&
    evaluatedUntil >= 0 &&
    evaluatedUntil <= nowMs &&
    evaluatedUntil % WINDOW_MS === 0 &&
    book?.version === 1 &&
    Array.isArray(book.incidents) &&
    record(scopes) !== undefined
  if (!valid) throw new TypeError('The application alerts checkpoint is not valid')
  return checkpoint
}

/**
 * The stored book under the current configuration. A removed target is no longer measured: its
 * incidents could never recover and would keep their slots, so they leave the book with it. The
 * rest must fit the current limits, per scope and in total; otherwise lowered limits would let one
 * scope keep another's capacity and the book outgrow its row. Nothing is truncated: the tick fails.
 */
function admitBook(config: ApplicationAlertsConfig, stored: IncidentBook): IncidentBook {
  const configured = new Set(config.targets.map(scopeKey))
  const incidents = stored.incidents.filter((incident) => configured.has(scopeKey(incident.scope)))
  const { policy } = config
  const open = incidents.filter((incident) => incident.status === 'open')
  const perScope = (list: readonly Incident[], key: string) =>
    list.filter((incident) => scopeKey(incident.scope) === key).length
  const fits =
    open.length <= policy.maxIncidents &&
    incidents.length <= policy.maxRetainedIncidents &&
    [...configured].every(
      (key) =>
        perScope(open, key) <= policy.maxIncidentsPerScope &&
        perScope(incidents, key) <= policy.maxRetainedPerScope,
    )
  if (!fits)
    throw new ConfigError(
      'The stored incident book exceeds the configured incident limits: restore the previous limits or use a new evaluator name',
    )
  return { ...stored, incidents }
}

/**
 * Closed windows to evaluate: after the last evaluated one, at most `maxCatchUpWindows`, none
 * past the lateness horizon. `now` never decreases between ticks, even for a delayed one.
 */
function tickRange(
  config: ApplicationAlertsConfig,
  checkpoint: ApplicationAlertsCheckpoint,
  clock: number,
) {
  const nowMs = Math.max(clock, checkpoint.nowMs)
  const closedEnd = Math.floor((nowMs - config.ingestionDelayMs) / WINDOW_MS) * WINDOW_MS
  const horizon = Math.ceil((nowMs - config.policy.maxLatenessMs) / WINDOW_MS) * WINDOW_MS
  const { evaluatedUntil } = checkpoint
  const from = Math.max(evaluatedUntil, closedEnd - config.maxCatchUpWindows * WINDOW_MS, horizon)
  const skipped = evaluatedUntil > 0 ? Math.max(0, (from - evaluatedUntil) / WINDOW_MS) : 0
  return { nowMs, now: iso(nowMs), closedEnd, from, skipped }
}
