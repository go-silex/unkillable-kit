import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { onTestFinished, vi } from 'vitest'
import { WINDOW_MS } from './config'
import { runApplicationAlerts } from './evaluate'
import type { AlertsD1Database } from './telemetry'

/** Fictitious scopes and labels only; no real Organization, service or channel. */
export const ORG_A = 'org-fixture-a'
export const ORG_B = 'org-fixture-b'
const SERVICE = 'atelier-api'
const ENV = 'staging'
export const T0 = Date.parse('2026-12-01T10:00:00.000Z')
export const FP = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)]
/** A random value per run: the synthetic Slack never checks it. */
export const SLACK_ENV: Record<string, string> = {
  APPLICATION_ALERTS_SLACK_CHANNEL: 'C0FIXTURE01',
}
SLACK_ENV.APPLICATION_ALERTS_SLACK_TOKEN = crypto.randomUUID()

export function target(orgId: string, application: string, environmentLabel: string) {
  return { orgId, service: SERVICE, environment: ENV, application, environmentLabel }
}

export function config(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    evaluator: 'fixture',
    targets: [
      target(ORG_A, 'Atelier Démo', 'préproduction'),
      target(ORG_B, 'Comptoir Test', 'recette'),
    ],
    ...extra,
  })
}

/** One open incident per scope: a second recurring fingerprint cannot get a slot. */
export const SATURABLE = config({
  incidents: {
    maxIncidents: 2,
    maxIncidentsPerScope: 1,
    maxRetainedIncidents: 4,
    maxRetainedPerScope: 2,
  },
})

/** A migrated database. */
export function createDb(): AlertsD1Database {
  const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished)
  return d1
}

let sequence = 0

export async function metric(
  db: AlertsD1Database,
  orgId: string,
  name: string,
  end: number,
  value: number,
  release: string,
  delta: boolean,
  options: { tracked?: boolean; service?: string; receivedAt?: number } = {},
) {
  await db
    .prepare(
      `INSERT INTO otel_metrics (id, org_id, recorded_at, start_at, received_at, service_name,
         service_version, metric_name, metric_type, temporality, value, attributes_json,
         loss_tracked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      `m${++sequence}`,
      orgId,
      end,
      delta ? end - WINDOW_MS : null,
      options.receivedAt ?? end,
      options.service ?? SERVICE,
      release,
      `cloudflare.worker.${name}`,
      delta ? 'sum' : 'gauge',
      delta ? 'delta' : null,
      value,
      JSON.stringify({ 'deployment.environment.name': ENV }),
      options.tracked === false ? 0 : 1,
    )
    .run()
}

/**
 * Writes a receiver loss marker as `@kit/otel` does when it rejects points recorded from `first`
 * to `last`; `scope` defaults to the fixture service, environment and invocations metric, and
 * `null` writes the marker for every scope of the Organization.
 */
export async function loss(
  db: AlertsD1Database,
  orgId: string,
  first: number,
  last = first,
  scope: { service?: string; environment?: string; metric?: string } | null = {},
) {
  const service = scope ? (scope.service ?? SERVICE) : ''
  const environment = scope ? (scope.environment ?? ENV) : ''
  const metric = scope ? (scope.metric ?? 'cloudflare.worker.invocations') : ''
  await db
    .prepare(
      `INSERT INTO otel_metric_losses (org_id, service_name, environment, metric_name, bucket_start,
         first_at, last_at, rejected_points, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT (org_id, service_name, environment, metric_name, bucket_start) DO UPDATE SET
         first_at = min(first_at, excluded.first_at), last_at = max(last_at, excluded.last_at)`,
    )
    .bind(orgId, service, environment, metric, first - (first % WINDOW_MS), first, last, last)
    .run()
}

export type WindowValues = {
  coverage?: number
  invocations?: number
  http5xx?: number
  failures?: number
  wallMs?: number
  release?: string
  /** False for points stored by a receiver that does not record its losses. */
  tracked?: boolean
  /** Receipt time; defaults to `end`. */
  receivedAt?: number
}

/** Writes the five points of one 5-minute window ending at `end`. */
export async function points(
  db: AlertsD1Database,
  orgId: string,
  end: number,
  values: WindowValues = {},
) {
  const release = values.release ?? '1.0.0'
  const options = { tracked: values.tracked, receivedAt: values.receivedAt }
  await metric(db, orgId, 'coverage', end, values.coverage ?? 1, release, false, options)
  await metric(db, orgId, 'invocations', end, values.invocations ?? 100, release, true, options)
  await metric(db, orgId, 'http_5xx', end, values.http5xx ?? 0, release, true, options)
  await metric(db, orgId, 'failures', end, values.failures ?? 0, release, true, options)
  await metric(db, orgId, 'wall_ms', end, values.wallMs ?? 40, release, false, options)
}

/** Writers of one `ORG_A` window served by `release`, without or with 5xx breaches. */
export const healthy = (release: string) => (db: AlertsD1Database, end: number) =>
  points(db, ORG_A, end, { invocations: 1000, release })
export const failing = (release: string) => (db: AlertsD1Database, end: number) =>
  points(db, ORG_A, end, { invocations: 1000, http5xx: 50, release })

/** Writes one `kit.exception` record as the OTLP ingest stores it. */
export async function exception(
  db: AlertsD1Database,
  orgId: string,
  observedAt: number,
  fingerprint: string,
  release = '1.0.0',
) {
  await db
    .prepare(
      `INSERT INTO otel_events (id, org_id, observed_at, received_at, service_name, service_version,
         event_name, error_type, success, attributes_json)
       VALUES (?, ?, ?, ?, ?, ?, 'kit.exception', 'TypeError', 0, ?)`,
    )
    .bind(
      `e${++sequence}`,
      orgId,
      observedAt,
      observedAt,
      SERVICE,
      release,
      JSON.stringify({
        'deployment.environment.name': ENV,
        'kit.fingerprint': fingerprint,
        'kit.runtime': 'server',
      }),
    )
    .run()
}

/** Records every `FP` fingerprint twice in the window ending at `end`, so each one recurs. */
export async function burst(db: AlertsD1Database, orgId: string, end: number) {
  for (const fingerprint of FP) {
    await exception(db, orgId, end - 4 * 60_000, fingerprint)
    await exception(db, orgId, end - 3 * 60_000, fingerprint)
  }
}

/** Synthetic Slack: records each posted text and answers with `answer`. */
export function slack(answer: () => Promise<Response> = async () => Response.json({ ok: true })) {
  const texts: string[] = []
  const calls = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    texts.push(JSON.parse(String(init?.body)).text)
    return answer()
  })
  return { fetch: calls as unknown as typeof globalThis.fetch, texts, calls }
}

/** One Cron tick evaluating the window that ends at `end` (two minutes of ingestion delay). */
export function tick(
  db: AlertsD1Database,
  end: number,
  fetch: typeof globalThis.fetch,
  options: { config?: string; dryRun?: boolean } = {},
) {
  return runApplicationAlerts(db, options.config ?? config(), SLACK_ENV, {
    now: new Date(end + 2 * 60_000),
    fetch,
    dryRun: options.dryRun ?? false,
  })
}

type Receipt = { id: string; kind: string; org_id: string; status: string; text: string }

export async function receipts(db: AlertsD1Database): Promise<Receipt[]> {
  const result = (await db
    .prepare(
      'SELECT id, kind, org_id, status, text FROM application_alert_deliveries ORDER BY rowid',
    )
    .all()) as { results: Receipt[] }
  return result.results
}

/** End of the `index`-th 5-minute window after `T0`. */
export const at = (index: number) => T0 + index * WINDOW_MS
