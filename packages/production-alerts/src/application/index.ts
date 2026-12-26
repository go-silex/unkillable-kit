import { runApplicationAlerts } from './evaluate'
import type { AlertsD1Database } from './telemetry'

export {
  type ApplicationAlertsConfig,
  type ApplicationTarget,
  MAX_APPLICATION_TARGETS,
  readApplicationAlertsConfig,
} from './config'
export {
  type ApplicationAlertsDecideOptions,
  type ApplicationAlertsDecisions,
  decideApplicationAlerts,
} from './decide'
export {
  type ApplicationAlertsOptions,
  type ApplicationAlertsResult,
  type DeliveryKind,
  type DeliveryResult,
  runApplicationAlerts,
} from './evaluate'
export { renderDegraded, renderRestored } from './messages'
export type { ApplicationAlertDecision, ApplicationAlertsCoverage } from './plan'
export type { ApplicationAlertsCheckpoint, ScopeState } from './store'
export { type AlertsD1Database, METRICS } from './telemetry'

export type ApplicationAlertsEnv = {
  /** Server-side JSON configuration; unset disables the evaluation. */
  APPLICATION_ALERTS_CONFIG?: string
  /** `true` evaluates and renders without writing or sending. */
  APPLICATION_ALERTS_DRY_RUN?: string
  APPLICATION_ALERTS_SLACK_TOKEN?: string
  APPLICATION_ALERTS_SLACK_CHANNEL?: string
}

/**
 * Opt-in Cron composition: does nothing until `APPLICATION_ALERTS_CONFIG` is set. Uses the
 * event's scheduled time as the clock and throws a fixed message when a delivery is refused or
 * ambiguous, so the invocation shows as failed.
 */
export async function scheduledApplicationAlerts(
  { scheduledTime }: { scheduledTime: number },
  db: AlertsD1Database,
  env: ApplicationAlertsEnv,
): Promise<void> {
  if (!env.APPLICATION_ALERTS_CONFIG) return
  const result = await runApplicationAlerts(db, env.APPLICATION_ALERTS_CONFIG, env, {
    now: new Date(scheduledTime),
    fetch: fetch.bind(globalThis),
    dryRun: env.APPLICATION_ALERTS_DRY_RUN === 'true',
  })
  if (result.errors.length)
    throw new Error(`Application alerts delivery failed: ${result.errors.join('; ')}`)
}
