/**
 * Browser-safe core shared by `@kit/observability/browser` and `@kit/observability/server`:
 * the closed error taxonomy, approved code location identifiers, the stable fingerprint and the
 * browser relay's wire limits. Nothing here reads an error's message, stack or properties.
 */

/** OTLP log `eventName` of every captured exception. */
export const EXCEPTION_EVENT_NAME = 'kit.exception'

/**
 * Closed error taxonomy. Built-in constructors are matched with `instanceof`, never by `name`,
 * which code and libraries can set to arbitrary text. Any other `Error` is `Error`; a thrown or
 * rejected non-error value is `NonError`; a browser error whose details the browser withheld
 * (cross-origin script) is `Opaque`.
 */
export const ERROR_TYPES = [
  'AggregateError',
  'DOMException',
  'Error',
  'EvalError',
  'NonError',
  'Opaque',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
] as const

export type ErrorType = (typeof ERROR_TYPES)[number]

export const RUNTIMES = ['browser', 'server'] as const

export type Runtime = (typeof RUNTIMES)[number]

const BUILTIN_ERRORS: ReadonlyArray<readonly [ErrorConstructor, ErrorType]> = [
  [TypeError, 'TypeError'],
  [RangeError, 'RangeError'],
  [ReferenceError, 'ReferenceError'],
  [SyntaxError, 'SyntaxError'],
  [EvalError, 'EvalError'],
  [URIError, 'URIError'],
]

export function isErrorType(value: unknown): value is ErrorType {
  return typeof value === 'string' && (ERROR_TYPES as readonly string[]).includes(value)
}

/** Classify a thrown or rejected value without reading its message, stack or properties. */
export function classifyError(value: unknown): ErrorType {
  if (typeof DOMException === 'function' && value instanceof DOMException) return 'DOMException'
  if (!(value instanceof Error)) return 'NonError'
  if (typeof AggregateError === 'function' && value instanceof AggregateError) {
    return 'AggregateError'
  }
  for (const [ctor, type] of BUILTIN_ERRORS) if (value instanceof ctor) return type
  return 'Error'
}

/** Longest accepted code location identifier. */
export const MAX_LOCATION_CHARS = 64

/**
 * A code location is an identifier chosen by code, such as `web.route-error`: lowercase ASCII
 * segments joined by `.`, `-` or `_`. Paths, URLs, spaces and free text do not match. The server
 * keeps a location only when its configuration approves that exact identifier.
 */
const LOCATION_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+){0,7}$/

export function isLocationId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_LOCATION_CHARS && LOCATION_RE.test(value)
}

export interface FingerprintInput {
  serviceName: string
  runtime: Runtime
  errorType: ErrorType
  /** Approved code location, or null. */
  location: string | null
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))

/**
 * Stable signature: 32 lowercase hex characters (the first 128 bits of SHA-256) over the service,
 * runtime, error type and approved location. Version, environment, time and request data are
 * excluded, so one fault keeps its signature across requests and deployments.
 */
export async function exceptionFingerprint(input: FingerprintInput): Promise<string> {
  const material = JSON.stringify([
    'kit.exception/v1',
    input.serviceName,
    input.runtime,
    input.errorType,
    input.location,
  ])
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material)),
  )
  let hex = ''
  for (let i = 0; i < 16; i += 1) hex += HEX[digest[i]!]
  return hex
}

/** Most reports the browser relay accepts in one request. */
export const BROWSER_INTAKE_MAX_REPORTS = 10

/** Largest browser relay request body, in bytes. */
export const BROWSER_INTAKE_MAX_BYTES = 2048

/** One browser report on the wire: the only two fields the relay accepts. */
export interface BrowserReport {
  errorType: ErrorType
  location?: string
}

export interface BrowserIntakeBody {
  reports: BrowserReport[]
}
