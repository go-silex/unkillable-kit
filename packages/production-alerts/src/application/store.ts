import type { IncidentScope } from '../incident-groups'
import type { IncidentBook } from '../incident-types'
import { EMPTY_INCIDENT_BOOK } from '../incidents'
import { postSlackMessage, type SlackDestination, type SlackOutcome } from '../slack'
import type { AlertsD1Database } from './telemetry'

export type DeliveryKind =
  'incidents' | 'regression' | 'monitoring-degraded' | 'monitoring-restored'

/** Per-scope state kept beside the incident book; it never uses an incident slot. */
export type ScopeState = {
  /** Degraded monitoring episode: open while incident capacity refuses alerts. */
  degraded: boolean
  episode: number
  since: string | null
  /** Latest release change compared; `settled` once it has a final verdict. */
  regression: { from: string; to: string; settled: boolean } | null
}

/** Everything one evaluation needs from the previous ones: plain, JSON-serializable data. */
export type ApplicationAlertsCheckpoint = {
  /** Latest clock used, in epoch milliseconds; it never decreases. */
  nowMs: number
  /** End of the last evaluated window, in epoch milliseconds; `0` before the first one. */
  evaluatedUntil: number
  book: IncidentBook
  /** By `orgId|service|environment`. */
  scopes: Record<string, ScopeState>
}

export type StoredState = ApplicationAlertsCheckpoint & { version: number }

export function emptyCheckpoint(): ApplicationAlertsCheckpoint {
  return { nowMs: 0, evaluatedUntil: 0, book: EMPTY_INCIDENT_BOOK, scopes: {} }
}

/** What identifies one decision, from planning to its receipt. */
export type DecisionBase = {
  /** Stable for one evaluator: its incident transitions, monitoring episode or release pair. */
  id: string
  scope: IncidentScope
  /** Ids of the grouped `opened`, `reopened` and `recovered` transitions, oldest first. */
  transitionIds: string[]
}

/** One message to send, keyed by its transitions or its monitoring or regression episode. */
export type Planned = DecisionBase & { kind: DeliveryKind; text: string }

export type DeliveryResult = Pick<Planned, 'id' | 'kind' | 'scope'> & {
  /** `planned` in a dry run; `duplicate` when a receipt with that id already existed. */
  outcome: SlackOutcome | 'planned' | 'duplicate'
  /** Rendered text, returned in a dry run only. */
  text?: string
}

/**
 * Longer than a Cron invocation may run, so a `sending` receipt reserved this long ago (wall
 * clock, not the scheduled slot) has no live sender.
 */
const STRANDED_MS = 20 * 60_000
const MAX_BOOK_BYTES = 1_400_000
const RETENTION_BATCH = 200

const STATE_SQL = `SELECT version, now_ms, evaluated_until, book_json, scopes_json
  FROM application_alert_state WHERE evaluator = ?`
const INIT_SQL = `INSERT OR IGNORE INTO application_alert_state
  (evaluator, version, writer, now_ms, evaluated_until, book_json, scopes_json, updated_at)
  VALUES (?, 0, 'init', 0, 0, ?, '{}', ?)`
const COMMIT_SQL = `UPDATE application_alert_state
  SET version = version + 1, writer = ?, now_ms = ?, evaluated_until = ?, book_json = ?,
    scopes_json = ?, updated_at = ?
  WHERE evaluator = ? AND version = ?`
// Stranding and retention cover every evaluator, so a retired evaluator's receipts still age out.
const STRANDED_SQL = `UPDATE application_alert_deliveries SET status = 'ambiguous', updated_at = ?
  WHERE status = 'sending' AND created_at < ?
    AND EXISTS (SELECT 1 FROM application_alert_state WHERE evaluator = ? AND writer = ?)`
const RETENTION_SQL = `DELETE FROM application_alert_deliveries WHERE rowid IN (
    SELECT rowid FROM application_alert_deliveries
    WHERE created_at < ? AND status <> 'sending' LIMIT ?)
  AND EXISTS (SELECT 1 FROM application_alert_state WHERE evaluator = ? AND writer = ?)`
// Only an existing receipt id is skipped: a CHECK failure aborts the whole batch.
const RECEIPT_SQL = `INSERT INTO application_alert_deliveries
  (evaluator, id, kind, org_id, service, environment, transitions, text, status, writer,
    created_at, updated_at)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'sending', ?, ?, ?
  WHERE EXISTS (SELECT 1 FROM application_alert_state WHERE evaluator = ? AND writer = ?)
  ON CONFLICT (evaluator, id) DO NOTHING`
// The sender's observed outcome also replaces an `ambiguous` mark set while it was still waiting.
const OUTCOME_SQL = `UPDATE application_alert_deliveries SET status = ?, updated_at = ?
  WHERE evaluator = ? AND id = ? AND status IN ('sending', 'ambiguous') AND writer = ?`

type StateRow = {
  version: number
  now_ms: number
  evaluated_until: number
  book_json: string
  scopes_json: string
}

function changes(result: unknown): number {
  return (result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0
}

/** Reads the evaluator's state; outside a dry run, first creates it when absent. */
export async function loadState(
  db: AlertsD1Database,
  evaluator: string,
  clock: number,
  create: boolean,
): Promise<StoredState> {
  if (create)
    await db.prepare(INIT_SQL).bind(evaluator, JSON.stringify(EMPTY_INCIDENT_BOOK), clock).run()
  const row = await db.prepare(STATE_SQL).bind(evaluator).first<StateRow>()
  if (!row) return { version: 0, ...emptyCheckpoint() }
  return {
    version: row.version,
    nowMs: row.now_ms,
    evaluatedUntil: row.evaluated_until,
    book: JSON.parse(row.book_json) as IncidentBook,
    scopes: JSON.parse(row.scopes_json) as Record<string, ScopeState>,
  }
}

export type Commit = {
  evaluator: string
  /** Version read before evaluating: the compare-and-set fails if another tick committed. */
  version: number
  clock: number
  next: ApplicationAlertsCheckpoint
  retentionMs: number
  planned: readonly Planned[]
}

export type CommitResult =
  { committed: false } | { committed: true; writer: string; inserted: boolean[]; stranded: number }

/**
 * Writes the next state and one `sending` receipt per planned message in one D1 batch. Every
 * statement after the compare-and-set applies only if it succeeded for this writer.
 */
export async function commit(db: AlertsD1Database, input: Commit): Promise<CommitResult> {
  if (!db.batch) throw new Error('Application alerts need a D1 binding with batch')
  const bookJson = JSON.stringify(input.next.book)
  if (bookJson.length > MAX_BOOK_BYTES)
    throw new Error('Application alerts incident book exceeds its storage budget')
  const { evaluator, clock } = input
  const wall = Date.now()
  const writer = crypto.randomUUID()
  const owned = [evaluator, writer]
  const statements = [
    db
      .prepare(COMMIT_SQL)
      .bind(
        writer,
        input.next.nowMs,
        input.next.evaluatedUntil,
        bookJson,
        JSON.stringify(input.next.scopes),
        clock,
        evaluator,
        input.version,
      ),
    db.prepare(STRANDED_SQL).bind(wall, wall - STRANDED_MS, ...owned),
    db.prepare(RETENTION_SQL).bind(wall - input.retentionMs, RETENTION_BATCH, ...owned),
    ...input.planned.map((item) =>
      db
        .prepare(RECEIPT_SQL)
        .bind(
          evaluator,
          item.id,
          item.kind,
          item.scope.orgId,
          item.scope.service,
          item.scope.environment,
          item.transitionIds.length,
          item.text,
          writer,
          wall,
          wall,
          ...owned,
        ),
    ),
  ]
  const results = (await db.batch(statements)) as unknown[]
  if (changes(results[0]) !== 1) return { committed: false }
  return {
    committed: true,
    writer,
    stranded: changes(results[1]),
    inserted: input.planned.map((_, index) => changes(results[3 + index]) === 1),
  }
}

/** Sends each newly committed receipt once and records its outcome; never retries. */
export async function deliver(
  db: AlertsD1Database,
  slack: { destination: SlackDestination; fetch: typeof fetch },
  evaluator: string,
  committed: Extract<CommitResult, { committed: true }>,
  planned: readonly Planned[],
): Promise<DeliveryResult[]> {
  const results: DeliveryResult[] = []
  for (const [index, item] of planned.entries()) {
    const base = { id: item.id, kind: item.kind, scope: item.scope }
    if (!committed.inserted[index]) {
      results.push({ ...base, outcome: 'duplicate' })
      continue
    }
    const outcome = await postSlackMessage(slack.fetch, slack.destination, item.text)
    await db
      .prepare(OUTCOME_SQL)
      .bind(outcome, Date.now(), evaluator, item.id, committed.writer)
      .run()
    results.push({ ...base, outcome })
  }
  return results
}
