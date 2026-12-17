/** Server-side helpers shared by the exception reporter and the tracer. */

export interface ServiceAttribution {
  serviceName: string
  serviceVersion: string
}

const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const LABEL_RE = /^[\x21-\x7e]{1,128}$/
export const CREDENTIAL_RE = /^[\x21-\x7e]{16,256}$/
const LOOPBACK_HOSTS: Record<string, true> = { localhost: true, '127.0.0.1': true, '[::1]': true }
const WINDOW_MS = 60_000

export function assertAttribution(value: ServiceAttribution): void {
  if (!(SERVICE_NAME_RE.test(value.serviceName) && LABEL_RE.test(value.serviceVersion))) {
    throw new TypeError('Invalid service attribution')
  }
}

/** HTTPS, or HTTP on a loopback host; never credentials in the URL. */
export function isSecureUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS[url.hostname] === true)
  )
}

/** An OTLP/HTTP endpoint URL whose path ends in `signalPath`, e.g. `/v1/logs`. */
export function validEndpoint(raw: string, signalPath: string): boolean {
  if (!URL.canParse(raw)) return false
  const url = new URL(raw)
  if (url.username || url.password || url.hash || !url.pathname.endsWith(signalPath)) return false
  return isSecureUrl(url)
}

/** Fixed one-minute window shared by the isolate. */
export function minuteBudget(limit: number, now: () => number): (count: number) => boolean {
  let start = Number.NEGATIVE_INFINITY
  let used = 0
  return (count) => {
    const t = now()
    if (t - start >= WINDOW_MS) {
      start = t
      used = 0
    }
    if (used + count > limit) return false
    used += count
    return true
  }
}

export function stringAttribute(key: string, value: string) {
  return { key, value: { stringValue: value } }
}

export function resourceAttributes(resource: ServiceAttribution, environment: string) {
  return [
    stringAttribute('service.name', resource.serviceName),
    stringAttribute('service.version', resource.serviceVersion),
    stringAttribute('deployment.environment.name', environment),
  ]
}
