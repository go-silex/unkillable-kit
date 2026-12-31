import { ConfigError, requiredEnv } from '../config'
import { type IncidentScope, scopeKey, type TimeRange } from '../incident-groups'
import type { SlackDestination } from '../slack'
import { type ApplicationAlertsConfig, readApplicationAlertsConfig } from './config'
import { type ApplicationAlertsDecisions, decide } from './decide'
import { renderDegraded, renderIncidents, renderRegression, renderRestored } from './messages'
import { type ApplicationAlertDecision, scopeOf } from './plan'
import {
  type ApplicationAlertsCheckpoint,
  commit,
  type DeliveryResult,
  deliver,
  loadState,
  type Planned,
} from './store'
import type { AlertsD1Database } from './telemetry'

export type { DeliveryKind, DeliveryResult } from './store'

export type ApplicationAlertsResult = {
  /**
   * - `idle`: no closed window to evaluate (for example a duplicate tick); nothing written.
   * - `committed`: the state and receipts were written, then each message sent once.
   * - `concurrent`: another evaluation committed first; nothing written or sent.
   * - `dry-run`: evaluated and rendered; nothing written or sent.
   */
  status: 'idle' | 'committed' | 'concurrent' | 'dry-run'
  windows: TimeRange[]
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
 *
 * Throws before that commit when the targets changed since the last one and windows would be
 * skipped: no later tick could evaluate them, nor recover the incidents of a removed target.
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
  const evaluated = await decide(db, config, state, clock)
  const result: ApplicationAlertsResult = {
    status: 'idle',
    windows: evaluated.windows,
    skippedWindows: evaluated.skippedWindows,
    deliveries: [],
    strandedDeliveries: 0,
    degraded: [],
    errors: [],
  }
  if (evaluated.status === 'idle') return result
  result.degraded = config.targets
    .filter((target) => evaluated.checkpoint.scopes[scopeKey(target)]!.degraded)
    .map(scopeOf)

  const planned = renderDecisions(config, evaluated)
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

  if (evaluated.skippedWindows > 0 && targetsChanged(config, state))
    throw new ConfigError(
      'The application alert targets changed after the catch-up limit, so windows would be skipped: operator intervention required',
    )
  const committed = await commit(db, {
    evaluator: config.evaluator,
    version: state.version,
    clock,
    next: evaluated.checkpoint,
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
 * Whether the configured scopes differ from those of the last commit, which records every target.
 * Order and display labels do not count; nothing has changed before the first commit.
 */
function targetsChanged(
  { targets }: ApplicationAlertsConfig,
  { evaluatedUntil, scopes }: ApplicationAlertsCheckpoint,
): boolean {
  if (evaluatedUntil === 0) return false
  return (
    targets.length !== Object.keys(scopes).length ||
    targets.some((target) => !Object.hasOwn(scopes, scopeKey(target)))
  )
}

/** One Slack message per decision, in decision order. */
function renderDecisions(
  config: ApplicationAlertsConfig,
  { decisions, transitions, checkpoint }: ApplicationAlertsDecisions,
): Planned[] {
  const targets = new Map(config.targets.map((target) => [scopeKey(target), target]))
  const byId = new Map(transitions.map((transition) => [transition.id, transition]))
  const incidents = new Map(checkpoint.book.incidents.map((item) => [item.id, item]))
  const render = (decision: ApplicationAlertDecision): string => {
    const target = targets.get(scopeKey(decision.scope))!
    switch (decision.kind) {
      case 'incidents':
        return renderIncidents(
          target,
          decision.transitionIds.map((id) => byId.get(id)!),
          incidents,
        )
      case 'regression':
        return renderRegression(target, decision.comparison)
      case 'monitoring-degraded':
        return renderDegraded(target)
      case 'monitoring-restored':
        return renderRestored(target)
    }
  }
  return decisions.map((decision) => ({
    id: decision.id,
    kind: decision.kind,
    scope: decision.scope,
    transitionIds: decision.transitionIds,
    text: render(decision),
  }))
}
