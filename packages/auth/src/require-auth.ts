export type ApiKeyScope = 'read' | 'write' | 'admin'

/** Where a key may authenticate: the App's routes (`rest`) or the hosted MCP key route (`mcp`). */
export type ApiKeySurface = 'rest' | 'mcp'

const SURFACE_ENTRY = 'surface:'

function isScope(entry: string): entry is ApiKeyScope {
  return entry === 'read' || entry === 'write' || entry === 'admin'
}

function surfaceOf(entry: string): ApiKeySurface | undefined {
  if (entry === 'surface:rest') return 'rest'
  if (entry === 'surface:mcp') return 'mcp'
  return undefined
}

/** The stored entries, or `null` when any is neither a scope nor a known surface. */
function knownEntries(value: unknown): string[] | null {
  const entries = typeof value === 'string' && value ? value.split(',') : []
  return entries.every((entry) => isScope(entry) || surfaceOf(entry) !== undefined) ? entries : null
}

/** Unknown or malformed stored values grant no scopes. Surface entries are not scopes. */
export function parseApiKeyScopes(value: string): ApiKeyScope[] {
  return knownEntries(value)?.filter(isScope) ?? []
}

/**
 * The surfaces a stored `scopes` value allows. A value without any `surface:` entry predates
 * surfaces and allows `rest` only; a value with one allows exactly the surfaces it names, and
 * none when any entry is unknown.
 */
export function parseApiKeySurfaces(value: string): ApiKeySurface[] {
  if (typeof value !== 'string' || !value.split(',').some((e) => e.startsWith(SURFACE_ENTRY)))
    return ['rest']
  const entries = knownEntries(value)
  if (!entries) return []
  return [...new Set(entries.map(surfaceOf).filter((surface) => surface !== undefined))]
}

/**
 * The stored `scopes` value of a new key: its scopes, then the surfaces it may use. The Product
 * chooses the surfaces, including its default for new keys; at least one of each is required.
 */
export function encodeApiKeyScopes(
  scopes: readonly ApiKeyScope[],
  surfaces: readonly ApiKeySurface[],
): string {
  if (!(Array.isArray(scopes) && scopes.length && scopes.every(isScope))) {
    throw new TypeError('API key scopes must be read, write or admin')
  }
  if (
    !(
      Array.isArray(surfaces) &&
      surfaces.length &&
      surfaces.every((surface) => surface === 'rest' || surface === 'mcp')
    )
  ) {
    throw new TypeError('API key surfaces must be rest or mcp')
  }
  return [
    ...new Set(scopes),
    ...[...new Set(surfaces)].map((surface) => `${SURFACE_ENTRY}${surface}`),
  ].join(',')
}

export type SessionAuthIdentity = {
  subject: string
  method: 'session'
  sessionId: string
}

/** Authenticated Bearer sk_ identity — always org-bound (ADR-0003 D11). */
export type ApiKeyAuthIdentity = {
  subject: string
  method: 'api_key'
  organizationId: string
  scopes: ApiKeyScope[]
}

export type AuthIdentity = SessionAuthIdentity | ApiKeyAuthIdentity
