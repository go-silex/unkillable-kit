import { sqlRows } from './sql'
import { type Cloudflare, MAX_TARGETS, type Window, type WorkerTarget } from './types'

// The SQL API binds scalar parameters, not arrays. Pad unused slots with a
// configured name so the query stays fixed and can only return target groups.
const WORKER_PARAMETERS = Array.from({ length: MAX_TARGETS }, (_, index) => `worker${index}`)
const BY_WORKER = `
SELECT scriptName, COUNT(*) AS count
FROM logs.workersLogs
WHERE scriptName IN (${WORKER_PARAMETERS.map((key) => `$${key}`).join(', ')})`

const HTTP_5XX_MIN_STATUS = 500
const HTTP_5XX_MAX_STATUS = 599

// Query Builder documents the status key and Workers Logs documents the
// invocation marker. Check their mapping to SQL attributes/logType on opt-in.
// Live qualification found that bound numeric comparisons return no rows.
// Inline only Kit constants; keep Worker names and the invocation marker bound.
const HTTP_5XX = `${BY_WORKER}
  AND logType = $invocationType
  AND attributes['$workers.event.response.status'] >= ${HTTP_5XX_MIN_STATUS}
  AND attributes['$workers.event.response.status'] <= ${HTTP_5XX_MAX_STATUS}
GROUP BY scriptName`

const D1_ERRORS = `${BY_WORKER}
  AND (message LIKE $overload OR message LIKE $cpuReset OR message LIKE $memoryReset
    OR message LIKE $storageStartupReset OR message LIKE $storageReset OR message LIKE $storageTimeoutReset)
GROUP BY scriptName`

type Params = Readonly<Record<string, string>>

async function readCounts(
  cloudflare: Cloudflare,
  window: Window,
  targets: readonly WorkerTarget[],
  query: string,
  filters: Params,
): Promise<number[]> {
  const first = targets[0]
  if (!first) return []
  if (targets.length > WORKER_PARAMETERS.length) throw new Error('Too many Worker targets')

  const params = { ...filters }
  for (const [index, key] of WORKER_PARAMETERS.entries())
    params[key] = (targets[index] ?? first).name

  const counts = new Map<string, number | undefined>()
  for (const target of targets) counts.set(target.name, undefined)
  const rows = await sqlRows(cloudflare, window, query, params)
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('scriptName' in row) || !('count' in row)) {
      throw new Error('Invalid Workers Logs result')
    }
    const { scriptName, count: value } = row
    const count = typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value
    if (
      typeof scriptName !== 'string' ||
      !counts.has(scriptName) ||
      counts.get(scriptName) !== undefined ||
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      throw new Error('Invalid Workers Logs result')
    }
    counts.set(scriptName, count)
  }
  return targets.map(({ name }) => counts.get(name) ?? 0)
}

export function readWorker5xx(
  cloudflare: Cloudflare,
  window: Window,
  targets: readonly WorkerTarget[],
): Promise<number[]> {
  return readCounts(cloudflare, window, targets, HTTP_5XX, {
    invocationType: 'cf-worker-event',
  })
}

export function readWorkerD1Errors(
  cloudflare: Cloudflare,
  window: Window,
  targets: readonly WorkerTarget[],
): Promise<number[]> {
  // Match inside a string to retain the D1_ERROR / D1_EXEC_ERROR prefixes in logs.
  return readCounts(cloudflare, window, targets, D1_ERRORS, {
    overload: '%D1 DB is overloaded.%',
    cpuReset: '%D1 DB exceeded its CPU time limit and was reset.%',
    memoryReset: "%D1 DB's isolate exceeded its memory limit and was reset.%",
    storageStartupReset:
      '%Internal error while starting up D1 DB storage caused object to be reset.%',
    storageReset: '%Internal error in D1 DB storage caused object to be reset.%',
    storageTimeoutReset:
      '%D1 DB storage operation exceeded timeout which caused object to be reset.%',
  })
}
