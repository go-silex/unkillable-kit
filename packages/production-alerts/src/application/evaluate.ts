import { ConfigError, requiredEnv } from '../config'
import { type IncidentScope, iso, scopeKey } from '../incident-groups'
import type { Incident, IncidentBook } from '../incident-types'
import type { SlackDestination } from '../slack'
import { type ApplicationAlertsConfig, readApplicationAlertsConfig, WINDOW_MS } from './config'
import { evaluateWindows, planTargets, scopeOf } from './plan'
import { commit, type DeliveryResult, deliver, loadState, type StoredState } from './store'
import { type AlertsD1Database, readTargetTelemetry } from './telemetry'

export type { DeliveryKind, DeliveryResult } from './store'

export type ApplicationAlertsResult = {
  /**
   * - `idle`: no closed window to evaluate (for example a duplicate tick); nothing written.
   * - `committed`: the state and receipts were written, then each message sent once.
   * - `concurrent`: another evaluation committed first; nothing written or sent.
   * - `dry-run`: evaluated and rendered; nothing written or sent.
   */
  status: 'idle' | 'committed' | 'concurrent' | 'dry-run'
  windows: { start: string; end: string }[]
  /** Closed windows that the catch-up limit or the lateness horizon left unevaluated. */
  skippedWindows: number
  deliveries: DeliveryResult[]
  /** Receipts of earlier evaluations still `sending` after the Cron limit, now `ambiguous`. */
  strandedDeliveries: number
  degraded: IncidentScope[]
  errors: string[]
}

export type ApplicationAlertsOptions = { now: Date; fetch: typeof fetch; dryRun: boolean }

const API_TOKEN = /^[\x21-\x7e]+$/
const CHANNEL = /^[CG][A-Z0-9]{8,}$/

/**
 * One scheduled evaluation: reads the closed windows since the last one from the OTLP store,
 * advances the incident book, decides degraded monitoring and release regressions, commits the
 * state and one `sending` receipt per message atomically, then sends each message once. A send
 * is never retried: a refused or ambiguous outcome stays on its receipt for an operator.
 */
export async function runApplicationAlerts(
  db: AlertsD1Database,
  configText: string,
  env: Readonly<Record<string, string | undefined>>,
  options: ApplicationAlertsOptions,
): Promise<ApplicationAlertsResult> {
  const config = readApplicationAlertsConfig(configText)
  const destination: SlackDestination | undefined = options.dryRun
    ? undefined
    : {
        token: requiredEnv(env, 'APPLICATION_ALERTS_SLACK_TOKEN', API_TOKEN),
        channel: requiredEnv(env, 'APPLICATION_ALERTS_SLACK_CHANNEL', CHANNEL),
      }
  const clock = options.now.getTime()
  const state = await loadState(db, config.evaluator, clock, !options.dryRun)
  const { nowMs, now, closedEnd, from, skipped } = tickRange(config, state, clock)
  const result: ApplicationAlertsResult = {
    status: 'idle',
    windows: [],
    skippedWindows: skipped,
    deliveries: [],
    strandedDeliveries: 0,
    degraded: [],
    errors: [],
  }
  if (closedEnd <= from) return result

  const metricsFrom = config.regression
    ? Math.min(from, closedEnd - 2 * config.regressionWindowMs)
    : from
  const windowCount = (closedEnd - from) / WINDOW_MS
  const telemetry = await Promise.all(
    config.targets.map((target) =>
      readTargetTelemetry(
        db,
        target,
        { metricsFrom, exceptionsFrom: from, to: closedEnd },
        config.maxOccurrencesPerWindow * windowCount,
      ),
    ),
  )
  const book = admitBook(config, state.book)
  const evaluation = evaluateWindows(config, telemetry, book, { from, to: closedEnd, now })
  result.windows = evaluation.windows
  result.skippedWindows += evaluation.stale
  if (skipped) for (const target of config.targets) evaluation.incomplete.add(scopeKey(target))

  const { scopes, planned } = planTargets(config, state, telemetry, evaluation, {
    from: metricsFrom,
    to: closedEnd,
    now,
  })
  result.degraded = config.targets
    .filter((target) => scopes[scopeKey(target)]!.degraded)
    .map(scopeOf)

  if (!destination) {
    result.status = 'dry-run'
    result.deliveries = planned.map((item) => ({
      id: item.id,
      kind: item.kind,
      scope: item.scope,
      outcome: 'planned',
      text: item.text,
    }))
    return result
  }

  const committed = await commit(db, {
    evaluator: config.evaluator,
    version: state.version,
    clock,
    next: { nowMs, evaluatedUntil: closedEnd, book: evaluation.book, scopes },
    retentionMs: config.deliveryRetentionMs,
    planned,
  })
  if (!committed.committed) {
    result.status = 'concurrent'
    return result
  }
  result.status = 'committed'
  result.strandedDeliveries = committed.stranded
  result.deliveries = await deliver(
    db,
    { destination, fetch: options.fetch },
    config.evaluator,
    committed,
    planned,
  )
  result.errors = result.deliveries.flatMap((item) =>
    item.outcome === 'refused'
      ? [`Slack refused ${item.kind}`]
      : item.outcome === 'ambiguous'
        ? [`Slack did not confirm ${item.kind}`]
        : [],
  )
  if (committed.stranded)
    result.errors.push(`${committed.stranded} earlier deliveries are ambiguous`)
  return result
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
function tickRange(config: ApplicationAlertsConfig, state: StoredState, clock: number) {
  const nowMs = Math.max(clock, state.nowMs)
  const closedEnd = Math.floor((nowMs - config.ingestionDelayMs) / WINDOW_MS) * WINDOW_MS
  const horizon = Math.ceil((nowMs - config.policy.maxLatenessMs) / WINDOW_MS) * WINDOW_MS
  const from = Math.max(
    state.evaluatedUntil,
    closedEnd - config.maxCatchUpWindows * WINDOW_MS,
    horizon,
  )
  const skipped =
    state.evaluatedUntil > 0 ? Math.max(0, (from - state.evaluatedUntil) / WINDOW_MS) : 0
  return { nowMs, now: iso(nowMs), closedEnd, from, skipped }
}
