// Measurement collection and private diagnostic access belong to the caller.
type ReadinessCheck = {
  measurement: unknown
  maxAgeMs: number
  readError?: boolean
}

export type ReadinessInput = {
  version: string | null | undefined
  now: number
  checks: readonly ReadinessCheck[]
}

type ReadinessFailure = {
  check: number | null
  reason:
    | 'invalid-context'
    | 'invalid-checks'
    | 'invalid-max-age'
    | 'read-error'
    | 'missing'
    | 'invalid'
    | 'version'
    | 'future'
    | 'stale'
    | 'failed'
}

type ReadinessResult = {
  ok: boolean
  failures: ReadinessFailure[]
}

// A read never traverses an unbounded number of observations.
const MAX_CHECKS = 64

function checkFailure(
  check: ReadinessCheck | undefined,
  version: string,
  now: number,
): ReadinessFailure['reason'] | null {
  if (!check) return 'invalid-max-age'
  if (!Number.isFinite(check.maxAgeMs) || check.maxAgeMs <= 0) return 'invalid-max-age'
  if (check.readError === true) return 'read-error'
  const measurement = check.measurement
  if (measurement == null) return 'missing'
  if (typeof measurement !== 'object' || Array.isArray(measurement)) return 'invalid'
  const value = measurement as Record<string, unknown>
  if (
    typeof value.version !== 'string' ||
    value.version.trim().length === 0 ||
    typeof value.measuredAt !== 'number' ||
    !Number.isFinite(value.measuredAt) ||
    value.measuredAt < 0 ||
    typeof value.ok !== 'boolean'
  ) {
    return 'invalid'
  }
  if (value.version !== version) return 'version'
  if (value.measuredAt > now) return 'future'
  if (now - value.measuredAt >= check.maxAgeMs) return 'stale'
  if (!value.ok) return 'failed'
  return null
}

export function evaluateReadiness({ version, now, checks }: ReadinessInput): ReadinessResult {
  const failures: ReadinessFailure[] = []
  if (
    typeof version !== 'string' ||
    version.trim().length === 0 ||
    !Number.isFinite(now) ||
    now < 0
  ) {
    return { ok: false, failures: [{ check: null, reason: 'invalid-context' }] }
  }
  if (!Array.isArray(checks) || checks.length === 0 || checks.length > MAX_CHECKS) {
    return { ok: false, failures: [{ check: null, reason: 'invalid-checks' }] }
  }

  for (let index = 0; index < checks.length; index++) {
    const reason = checkFailure(checks[index], version, now)
    if (reason) failures.push({ check: index, reason })
  }
  return { ok: failures.length === 0, failures }
}

export function readinessResponse(result: ReadinessResult): Response {
  return Response.json(
    { ok: result.ok },
    {
      status: result.ok ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    },
  )
}

export function privateHealthResponse(
  request: Request,
  service: string,
  environment: string | undefined,
): Response {
  const url = new URL(request.url)
  const headers = { 'Cache-Control': 'no-store' }
  if (
    request.method !== 'GET' ||
    url.pathname !== '/health' ||
    url.href.includes('?') ||
    url.href.includes('#') ||
    request.body !== null ||
    request.headers.has('Upgrade')
  ) {
    return new Response(null, { status: 404, headers })
  }

  if (
    typeof service !== 'string' ||
    service.length === 0 ||
    service.trim() !== service ||
    (environment !== 'development' &&
      environment !== 'test' &&
      environment !== 'staging' &&
      environment !== 'production')
  ) {
    return Response.json({ ok: false }, { status: 503, headers })
  }

  return Response.json({ ok: true, service, environment }, { status: 200, headers })
}
