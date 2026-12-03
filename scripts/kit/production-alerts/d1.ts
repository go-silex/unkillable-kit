import { AnalyticsError, sqlRows } from './sql'
import { type Cloudflare, type DatabaseTarget, record, type Window } from './types'

const TOP_ROWS_READ = `
SELECT AVG(rowsRead) AS avgRowsRead
FROM events.d1Queries
WHERE databaseId = $databaseId AND error = ''
GROUP BY query
ORDER BY avgRowsRead DESC
LIMIT 1`

const TOP_DURATION = `
SELECT AVG(queryDurationMs) AS avgDurationMs
FROM events.d1Queries
WHERE databaseId = $databaseId AND error = ''
GROUP BY query
ORDER BY avgDurationMs DESC
LIMIT 1`

export async function readD1Metric(
  cloudflare: Cloudflare,
  window: Window,
  target: DatabaseTarget,
  metric: 'rows' | 'duration',
): Promise<number> {
  const rows = await sqlRows(cloudflare, window, metric === 'rows' ? TOP_ROWS_READ : TOP_DURATION, {
    databaseId: target.id,
  })
  if (rows.length === 0) return 0
  const value = record(rows[0])?.[metric === 'rows' ? 'avgRowsRead' : 'avgDurationMs']
  if (rows.length === 1 && typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return value
  throw new AnalyticsError('Invalid D1 Query Insights result')
}
