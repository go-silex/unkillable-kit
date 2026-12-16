import { ForgeRequestError } from './errors'

export const tokenPattern = /^[A-Za-z0-9._~+/-]+=*$/
export const externalTypePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const loopbackHosts: Record<string, true> = { localhost: true, '127.0.0.1': true, '[::1]': true }

/** Forge's `validDirectoryString`: 1–`limit` code points, well-formed, no NUL. */
export function validKeyString(value: string, limit: number): boolean {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.includes('\0') ||
    loneSurrogate.test(value)
  )
    return false
  let points = 0
  for (const _ of value) if (++points > limit) return false
  return true
}

/** Dot segments may be normalized by a URL parser before routing, even percent-encoded. */
export function isDotSegment(value: string): boolean {
  return value === '.' || value === '..'
}

function refuse(operation: string, what: string): never {
  throw new ForgeRequestError(operation, null, 'invalid_input', `Invalid ${what}`)
}

export function subjectSegment(operation: string, subject: string): string {
  if (!validKeyString(subject, 255) || isDotSegment(subject)) refuse(operation, 'subject')
  return encodeURIComponent(subject)
}

export function groupSegments(operation: string, externalType: string, externalId: string): string {
  if (typeof externalType !== 'string' || !externalTypePattern.test(externalType))
    refuse(operation, 'external type')
  if (!validKeyString(externalId, 256) || isDotSegment(externalId)) refuse(operation, 'external ID')
  return `${encodeURIComponent(externalType)}/${encodeURIComponent(externalId)}`
}

export function parseOrigin(manageOrigin: string): string {
  let url: URL
  try {
    url = new URL(manageOrigin)
  } catch {
    throw new TypeError('manageOrigin must be an absolute URL')
  }
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && Object.hasOwn(loopbackHosts, url.hostname))
    )
  )
    throw new TypeError('manageOrigin must be an HTTPS origin (HTTP only for loopback)')
  return url.origin
}

export function checkDelays(delays: readonly number[]): readonly number[] {
  if (
    !Array.isArray(delays) ||
    delays.length > 5 ||
    !delays.every((ms) => Number.isFinite(ms) && ms >= 0 && ms <= 60_000)
  )
    throw new TypeError('retryDelaysMs must hold at most 5 delays of 0 to 60000 ms')
  return [...delays]
}
