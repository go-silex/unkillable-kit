import { isCivilDate } from '@kit/core'
import { maintenancePage } from './page'

type MaintenanceEnv = {
  MAINTENANCE_MODE?: string
  WEB_HOST?: string
  HEALTH_HOST?: string
  PUBLIC_NAME?: string
  PUBLIC_REASON?: string
  ESTIMATED_RETURN?: string
}

// A wall time without an offset is ambiguous. Date.parse also normalizes impossible days.
const instant =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

function estimate(value: string | undefined): string | null {
  return value && instant.test(value) && isCivilDate(value.slice(0, 10))
    ? new Date(value).toISOString()
    : null
}

// This only selects the representation. All paths here are already closed.
const machinePath = /^\/(?:api(?:\/|$)|mcp|\.well-known\/|(?:authorize|register|token)(?:\/|$))/

function unavailable(request: Request, url: URL, env: MaintenanceEnv): Response {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  const init = { status: 503, headers }
  const head = request.method === 'HEAD'
  if (
    url.hostname !== env.WEB_HOST ||
    machinePath.test(url.pathname) ||
    !request.headers.get('accept')?.includes('text/html')
  ) {
    headers.set('Content-Type', 'application/json; charset=utf-8')
    return new Response(head ? null : '{"error":"maintenance"}', init)
  }

  const nonce = crypto.randomUUID()
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
  )
  if (head) return new Response(null, init)
  const page = maintenancePage({
    name: env.PUBLIC_NAME?.trim() || 'Service en ligne',
    reason:
      env.PUBLIC_REASON?.trim() || 'Le service est temporairement indisponible pour maintenance.',
    returnAt: estimate(env.ESTIMATED_RETURN?.trim()),
    nonce,
  })
  return new Response(page, init)
}

export default {
  async fetch(request: Request, env: MaintenanceEnv): Promise<Response> {
    // On a Worker Route, fetch continues to the underlying origin (e.g. a Custom Domain).
    if (env.MAINTENANCE_MODE === undefined || env.MAINTENANCE_MODE === 'off') return fetch(request)

    const url = new URL(request.url)
    if (
      url.hostname === env.HEALTH_HOST &&
      request.url === `${url.origin}/health` &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      !request.headers.has('upgrade')
    ) {
      // The edge may already have normalized the URL. Send only the canonical probe.
      return fetch(`https://${env.HEALTH_HOST}/health`, {
        method: request.method,
        redirect: 'manual',
        cache: 'no-store',
      })
    }
    return unavailable(request, url, env)
  },
} satisfies ExportedHandler<MaintenanceEnv>
