import { errorBodySchema } from './schemas'

/** `409` codes the Directory Sync API documents. */
export const forgeConflictCodes = [
  'last_admin_protected',
  'affiliation_immutable',
  'affiliation_mismatch',
  'group_archived',
  'identity_retired',
  'admin_not_allowed',
  'admin_cannot_be_external',
] as const

export type ForgeConflictCode = (typeof forgeConflictCodes)[number]

/**
 * Base class of every failure the client reports. `operation` names the route template
 * (`PUT /members/:subject`), never the concrete path, the origin or the bearer token.
 * `status` is the HTTP status, or `null` when no usable response arrived.
 */
export class ForgeError extends Error {
  readonly operation: string
  readonly status: number | null
  readonly code: string
  /** The `error.message` Forge returned, when it returned one. */
  readonly detail: string | null

  constructor(
    operation: string,
    status: number | null,
    code: string,
    detail: string | null,
    options?: ErrorOptions,
  ) {
    super(
      `Forge directory ${operation} failed: ${status === null ? 'no response' : status} ${code}`,
      options,
    )
    this.name = new.target.name
    this.operation = operation
    this.status = status
    this.code = code
    this.detail = detail
  }
}

/** `401`: the directory token is missing, malformed or not configured for this source. */
export class ForgeAuthError extends ForgeError {}

/** `404`: unknown or disabled source, unknown route, or missing member or group. */
export class ForgeNotFoundError extends ForgeError {}

/** `409`: Forge refused the requested state. The set or record is unchanged. */
export class ForgeConflictError extends ForgeError {
  declare readonly code: ForgeConflictCode
}

/** `422`: unknown, inactive or other-source subjects or bindings in a replacement set. */
export class ForgeUnprocessableError extends ForgeError {}

/**
 * Any other `4xx` (`400 invalid_input`, `413`, `415`…), and a key or argument the client refuses
 * before sending (`status: null`, `code: 'invalid_input'`). Never retried.
 */
export class ForgeRequestError extends ForgeError {}

/**
 * The exchange failed: network error or `5xx` after the bounded retries, an unexpected status,
 * a response that does not match the documented contract, or a looping or unbounded cursor.
 */
export class ForgeTransportError extends ForgeError {}

/** Maps a non-2xx response to the typed error its status and documented code select. */
export function failure(operation: string, status: number, json: unknown): ForgeError {
  const body = errorBodySchema.safeParse(json)
  const code = body.success ? body.data.error.code : `http_${status}`
  const detail = body.success ? body.data.error.message : null
  if (status === 401) return new ForgeAuthError(operation, status, code, detail)
  if (status === 404) return new ForgeNotFoundError(operation, status, code, detail)
  if (status === 409)
    return (forgeConflictCodes as readonly string[]).includes(code)
      ? new ForgeConflictError(operation, status, code as ForgeConflictCode, detail)
      : new ForgeTransportError(operation, status, 'invalid_response', detail)
  if (status === 422) return new ForgeUnprocessableError(operation, status, code, detail)
  if (status >= 400 && status <= 499) return new ForgeRequestError(operation, status, code, detail)
  if (status >= 500 && status <= 599)
    return new ForgeTransportError(operation, status, code, detail)
  return new ForgeTransportError(operation, status, 'unexpected_status', null)
}
