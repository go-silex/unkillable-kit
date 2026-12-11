import { AppError } from '@kit/core'
import type { KitD1Database } from '@kit/db'
import type {
  OtelDailyPoint,
  OtelSkillStat,
  OtelSummary,
  OtelSummaryQuery,
  OtelUserStat,
} from '../types'

interface TotalsRow {
  events: number | null
  sessions: number | null
  users: number | null
  errors: number | null
  cost_usd: number | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
}

interface SkillRow {
  name: string
  kind: 'skill' | 'command'
  count: number
  error_count: number
  avg_duration_ms: number | null
}

interface UserRow {
  user_email: string
  event_count: number
  session_count: number
  cost_usd: number | null
  input_tokens: number | null
  output_tokens: number | null
}

interface DailyRow {
  day: string
  event_count: number
  error_count: number
  cost_usd: number | null
  input_tokens: number | null
  output_tokens: number | null
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (result && typeof result === 'object' && 'results' in result) {
    const rows = result.results
    if (Array.isArray(rows)) return rows as T[]
  }
  return []
}

/** Aggregate org-scoped telemetry summary (totals, top skills/commands, top users, daily series). */
export async function getOtelSummary(
  d1: KitD1Database,
  query: OtelSummaryQuery,
): Promise<OtelSummary> {
  const orgId = query.orgId.trim()
  if (!orgId) throw AppError.validation('Invalid organization id')
  const fromMs = Math.trunc(query.fromMs)
  const toMs = Math.trunc(query.toMs)
  if (!(Number.isFinite(fromMs) && Number.isFinite(toMs)) || fromMs > toMs) {
    throw AppError.validation('Invalid time range')
  }
  const topLimit = Math.min(50, Math.max(1, Math.trunc(query.topLimit ?? 15)))

  const totalsRow = await d1
    .prepare(
      `SELECT
        COUNT(*) AS events,
        COUNT(DISTINCT session_id) AS sessions,
        COUNT(DISTINCT user_email) AS users,
        SUM(CASE WHEN success = 0 OR error_type IS NOT NULL THEN 1 ELSE 0 END) AS errors,
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens
      FROM otel_events
      WHERE org_id = ? AND observed_at >= ? AND observed_at <= ?`,
    )
    .bind(orgId, fromMs, toMs)
    .first<TotalsRow>()

  const skillsRes = await d1
    .prepare(
      `SELECT name, kind, COUNT(*) AS count,
        SUM(CASE WHEN success = 0 OR error_type IS NOT NULL THEN 1 ELSE 0 END) AS error_count,
        AVG(duration_ms) AS avg_duration_ms
      FROM (
        SELECT skill_name AS name, 'skill' AS kind, success, error_type, duration_ms
        FROM otel_events
        WHERE org_id = ? AND observed_at >= ? AND observed_at <= ? AND skill_name IS NOT NULL
        UNION ALL
        SELECT command_name AS name, 'command' AS kind, success, error_type, duration_ms
        FROM otel_events
        WHERE org_id = ? AND observed_at >= ? AND observed_at <= ? AND command_name IS NOT NULL
      )
      GROUP BY name, kind
      ORDER BY count DESC, name ASC
      LIMIT ?`,
    )
    .bind(orgId, fromMs, toMs, orgId, fromMs, toMs, topLimit)
    .all()

  const usersRes = await d1
    .prepare(
      `SELECT
        user_email,
        COUNT(*) AS event_count,
        COUNT(DISTINCT session_id) AS session_count,
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens
      FROM otel_events
      WHERE org_id = ? AND observed_at >= ? AND observed_at <= ? AND user_email IS NOT NULL
      GROUP BY user_email
      ORDER BY event_count DESC, user_email ASC
      LIMIT ?`,
    )
    .bind(orgId, fromMs, toMs, topLimit)
    .all()

  const dailyRes = await d1
    .prepare(
      `SELECT
        strftime('%Y-%m-%d', observed_at / 1000, 'unixepoch') AS day,
        COUNT(*) AS event_count,
        SUM(CASE WHEN success = 0 OR error_type IS NOT NULL THEN 1 ELSE 0 END) AS error_count,
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens
      FROM otel_events
      WHERE org_id = ? AND observed_at >= ? AND observed_at <= ?
      GROUP BY day
      ORDER BY day ASC`,
    )
    .bind(orgId, fromMs, toMs)
    .all()

  const topSkills: OtelSkillStat[] = rowsOf<SkillRow>(skillsRes).map((r) => ({
    name: r.name,
    kind: r.kind,
    count: Number(r.count ?? 0),
    errorCount: Number(r.error_count ?? 0),
    avgDurationMs: r.avg_duration_ms === null ? null : Math.round(Number(r.avg_duration_ms)),
  }))

  const topUsers: OtelUserStat[] = rowsOf<UserRow>(usersRes).map((r) => ({
    userEmail: r.user_email,
    eventCount: Number(r.event_count ?? 0),
    sessionCount: Number(r.session_count ?? 0),
    costUsd: Number(r.cost_usd ?? 0),
    inputTokens: Number(r.input_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
  }))

  const daily: OtelDailyPoint[] = rowsOf<DailyRow>(dailyRes).map((r) => ({
    day: r.day,
    eventCount: Number(r.event_count ?? 0),
    errorCount: Number(r.error_count ?? 0),
    costUsd: Number(r.cost_usd ?? 0),
    inputTokens: Number(r.input_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
  }))

  return {
    orgId,
    fromMs,
    toMs,
    totals: {
      events: Number(totalsRow?.events ?? 0),
      sessions: Number(totalsRow?.sessions ?? 0),
      users: Number(totalsRow?.users ?? 0),
      errors: Number(totalsRow?.errors ?? 0),
      costUsd: Number(totalsRow?.cost_usd ?? 0),
      inputTokens: Number(totalsRow?.input_tokens ?? 0),
      outputTokens: Number(totalsRow?.output_tokens ?? 0),
      cacheReadTokens: Number(totalsRow?.cache_read_tokens ?? 0),
    },
    topSkills,
    topUsers,
    daily,
  }
}
