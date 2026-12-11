import assert from 'node:assert/strict'
import type { Page, Request } from 'playwright-core'

export function matchesApiRequest(
  request: Request,
  origins: readonly string[],
  path: string,
  method: string,
): boolean {
  if (request.method() !== method) return false
  const { origin, pathname } = new URL(request.url())
  return origins.includes(origin) && pathname === path
}

/** Allow only Chromium's resource diagnostics backed by an intentional anonymous profile read. */
export function observeBrowserErrors(page: Page, name: string, origins: readonly string[]) {
  let authenticated = false
  const anonymousProfileRequests = new WeakSet<Request>()
  const anonymousFailures = new Map<string, number>()
  const resourceDiagnostics: string[] = []
  const errors: string[] = []
  const profileUrls = origins.map((origin) => `${origin}/api/me`)

  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('request', (request) => {
    if (!authenticated && matchesApiRequest(request, origins, '/api/me', 'GET'))
      anonymousProfileRequests.add(request)
  })
  page.on('response', (response) => {
    const request = response.request()
    const status = response.status()
    if (status === 200) {
      if (matchesApiRequest(request, origins, '/api/auth/sign-in/email', 'POST'))
        authenticated = true
      if (matchesApiRequest(request, origins, '/api/auth/sign-out', 'POST')) authenticated = false
      return
    }
    if (status !== 401 || !matchesApiRequest(request, origins, '/api/me', 'GET')) return
    const url = response.url()
    if (!anonymousProfileRequests.has(request)) {
      errors.push(`unexpected authenticated profile 401 (${url})`)
      return
    }
    anonymousFailures.set(url, (anonymousFailures.get(url) ?? 0) + 1)
  })
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const { url } = message.location()
    const text = message.text()
    if (
      text ===
        'Failed to load resource: the server responded with a status of 401 (Unauthorized)' &&
      profileUrls.includes(url)
    ) {
      resourceDiagnostics.push(url)
    } else {
      errors.push(`console: ${text} (${url})`)
    }
  })

  return () => {
    for (const url of resourceDiagnostics) {
      const remaining = anonymousFailures.get(url) ?? 0
      if (remaining > 0) anonymousFailures.set(url, remaining - 1)
      else errors.push(`unexpected console resource error: ${url}:401`)
    }
    assert.deepEqual(errors, [], `${name}: unexpected browser errors`)
  }
}
