import { type BrowserCapture, installBrowserCapture } from '@kit/observability/browser'
import { API_BASE } from './api'

/** Session-guarded relay on the Example API; it answers 404 unless export is configured. */
export const EXCEPTION_RELAY_PATH = '/api/observability/exceptions'

let capture: BrowserCapture | null = null

async function sendReports(body: string): Promise<number> {
  const response = await fetch(`${API_BASE}${EXCEPTION_RELAY_PATH}`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: { 'content-type': 'application/json' },
    body,
  })
  return response.status
}

/**
 * Opt-in: installs capture only when `VITE_OBSERVABILITY_CAPTURE` is `true`. Reports carry an
 * error type and an optional approved location; the server adds every other attribute.
 */
export function installExceptionCapture(
  enabled = import.meta.env.VITE_OBSERVABILITY_CAPTURE === 'true',
): BrowserCapture | null {
  if (!enabled) return null
  capture = installBrowserCapture({ send: sendReports })
  return capture
}

/** Explicitly report a handled error; a no-op while capture is not installed. */
export function reportException(error: unknown, location: 'web.route-error'): void {
  capture?.report(error, { location })
}

/** Remove the listeners (tests and hot reload). */
export function teardownExceptionCapture(): void {
  capture?.teardown()
  capture = null
}
