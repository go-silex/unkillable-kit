import { AppError } from '@kit/core'
import type { KitD1Database } from '@kit/db'
import type {
  OtelDailyPoint,
  OtelSkillStat,
  OtelSummary,
  OtelSummaryQuery,
  OtelToolStat,
  OtelUserStat,
} from '../types'
import { assertOrgId } from './keys'

interface TotalsRow {
  events: number
  sessions: number
  users: number
  errors: number
  cost_usd: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
}

interface SkillRow {
  name: string
  kind: 'skill' | 'command'
  count: number
  error_count: number
  avg_duration_ms: number | null
}

interface ToolRow {
  tool_name: string
  count: number
  error_count: number
  avg_duration_ms: number | null
}

interface UserRow {
  user_email: string
  event_count: number
  session_count: number
  cost_usd: number
  input_tokens: number
  output_tokens: number
}

interface DailyRow {
  day: string
  event_count: number
  error_count: number
  cost_usd: number
  input_tokens: number
  output_tokens: number
}

/** An event failed when it says so, or carries an error type or message (e.g. `api_error`). */
const IS_ERROR = '(success = 0 OR error_type IS NOT NULL OR error_message IS NOT NULL)'
const IN_WINDOW = 'org_id = ? AND observed_at >= ? AND observed_at <= ?'
/** `TOTAL()` returns a float and never overflows, unlike integer `SUM()`. */
const USAGE_TOTALS = `TOTAL(cost_usd) AS cost_usd,
  TOTAL(input_tokens) AS input_tokens,
  TOTAL(output_tokens) AS output_tokens`

function rowsOf<T>(result: unknown): T[] {
  if (result && typeof result === 'object' && 'results' in result) {
    const rows = result.results
    if (Array.isArray(rows)) return rows as T[]
  }
  return []
}

function averageMs(value: number | null): number | null {
  return value === null ? null : Math.round(value)
}

/** Aggregate org-scoped telemetry: totals, top skills/commands, tools and users, daily series. */
export async function getOtelSummary(
  d1: KitD1Database,
  query: OtelSummaryQuery,
): Promise<OtelSummary> {
  const orgId = assertOrgId(query.orgId)
  const fromMs = Math.trunc(query.fromMs)
  const toMs = Math.trunc(query.toMs)
  if (!(Number.isFinite(fromMs) && Number.isFinite(toMs)) || fromMs > toMs) {
    throw AppError.validation('Invalid time range')
  }
  const topLimit = Math.min(50, Math.max(1, Math.trunc(query.topLimit ?? 15)))
  const window = [orgId, fromMs, toMs]

  const [totalsRow, skillsRes, toolsRes, usersRes, dailyRes] = await Promise.all([
    d1
      .prepare(
        `SELECT COUNT(*) AS events,
          COUNT(DISTINCT session_id) AS sessions,
          COUNT(DISTINCT COALESCE(user_email, user_id)) AS users,
          TOTAL(${IS_ERROR}) AS errors,
          ${USAGE_TOTALS},
          TOTAL(cache_read_tokens) AS cache_read_tokens
        FROM otel_events WHERE ${IN_WINDOW}`,
      )
      .bind(...window)
      .first<TotalsRow>(),
    d1
      .prepare(
        `SELECT name, kind, COUNT(*) AS count, TOTAL(${IS_ERROR}) AS error_count,
          AVG(duration_ms) AS avg_duration_ms
        FROM (
          SELECT skill_name AS name, 'skill' AS kind, success, error_type, error_message, duration_ms
          FROM otel_events WHERE ${IN_WINDOW} AND skill_name IS NOT NULL
          UNION ALL
          SELECT command_name AS name, 'command' AS kind, success, error_type, error_message, duration_ms
          FROM otel_events WHERE ${IN_WINDOW} AND command_name IS NOT NULL
        )
        GROUP BY name, kind ORDER BY count DESC, name ASC LIMIT ?`,
      )
      .bind(...window, ...window, topLimit)
      .all(),
    d1
      .prepare(
        `SELECT tool_name, COUNT(*) AS count, TOTAL(${IS_ERROR}) AS error_count,
          AVG(duration_ms) AS avg_duration_ms
        FROM otel_events WHERE ${IN_WINDOW} AND tool_name IS NOT NULL
        GROUP BY tool_name ORDER BY count DESC, tool_name ASC LIMIT ?`,
      )
      .bind(...window, topLimit)
      .all(),
    d1
      .prepare(
        `SELECT user_email, COUNT(*) AS event_count,
          COUNT(DISTINCT session_id) AS session_count, ${USAGE_TOTALS}
        FROM otel_events WHERE ${IN_WINDOW} AND user_email IS NOT NULL
        GROUP BY user_email ORDER BY event_count DESC, user_email ASC LIMIT ?`,
      )
      .bind(...window, topLimit)
      .all(),
    d1
      .prepare(
        `SELECT strftime('%Y-%m-%d', observed_at / 1000, 'unixepoch') AS day,
          COUNT(*) AS event_count, TOTAL(${IS_ERROR}) AS error_count, ${USAGE_TOTALS}
        FROM otel_events WHERE ${IN_WINDOW}
        GROUP BY day ORDER BY day ASC`,
      )
      .bind(...window)
      .all(),
  ])

  const topSkills: OtelSkillStat[] = rowsOf<SkillRow>(skillsRes).map((r) => ({
    name: r.name,
    kind: r.kind,
    count: r.count,
    errorCount: r.error_count,
    avgDurationMs: averageMs(r.avg_duration_ms),
  }))
  const topTools: OtelToolStat[] = rowsOf<ToolRow>(toolsRes).map((r) => ({
    toolName: r.tool_name,
    count: r.count,
    errorCount: r.error_count,
    avgDurationMs: averageMs(r.avg_duration_ms),
  }))
  const topUsers: OtelUserStat[] = rowsOf<UserRow>(usersRes).map((r) => ({
    userEmail: r.user_email,
    eventCount: r.event_count,
    sessionCount: r.session_count,
    costUsd: r.cost_usd,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
  }))
  const daily: OtelDailyPoint[] = rowsOf<DailyRow>(dailyRes).map((r) => ({
    day: r.day,
    eventCount: r.event_count,
    errorCount: r.error_count,
    costUsd: r.cost_usd,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
  }))

  return {
    orgId,
    fromMs,
    toMs,
    totals: {
      events: totalsRow?.events ?? 0,
      sessions: totalsRow?.sessions ?? 0,
      users: totalsRow?.users ?? 0,
      errors: totalsRow?.errors ?? 0,
      costUsd: totalsRow?.cost_usd ?? 0,
      inputTokens: totalsRow?.input_tokens ?? 0,
      outputTokens: totalsRow?.output_tokens ?? 0,
      cacheReadTokens: totalsRow?.cache_read_tokens ?? 0,
    },
    topSkills,
    topTools,
    topUsers,
    daily,
  }
}
