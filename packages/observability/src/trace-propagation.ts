/**
 * Where trace context may go. The tracers never wrap `fetch`: trace context is added only by
 * Kit-owned call sites that build the request themselves (`trace.fetch` on the server, the
 * `@kit/api-client` `trace` option in the browser), and only to an approved origin.
 */
import { isSecureUrl } from './otlp-export'

export function approvedOrigins(origins: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>()
  for (const origin of origins) {
    const url = URL.canParse(origin) ? new URL(origin) : null
    if (!url || url.origin !== origin || !isSecureUrl(url)) {
      throw new TypeError('Invalid propagation origin')
    }
    set.add(origin)
  }
  return set
}

/** Whether `url`, resolved against `base`, belongs to an approved origin. */
export function isApprovedDestination(
  url: string,
  origins: ReadonlySet<string>,
  base?: string,
): boolean {
  return URL.canParse(url, base) && origins.has(new URL(url, base).origin)
}
