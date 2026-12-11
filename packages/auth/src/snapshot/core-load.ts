import { AppError } from '@kit/core'
import { createDb, type KitD1Database, type KitD1Statement } from '@kit/db'
import { apiKeyPrefix, hasApiKeyFormat, parseBearer, verifyApiKey } from '../keys'
import type { PlatformRole } from '../org-roles'
import { expireOrganizationRepresentation } from '../repos/organization-representation'
import { parseApiKeyScopes, parseApiKeySurfaces } from '../require-auth'
import { type SessionCookieInput, verifySessionCookie } from './cookie'
import { decodeRepresentation } from './core-representation'
import {
  type Delegation,
  decodeImpersonation,
  decodeModules,
  flag,
  type Identity,
  type ImpersonationPermissions,
  identifier,
  integer,
  type Modules,
  type Organization,
  organization,
  resultRows,
  role,
  sessionIdentity,
  singleResult,
  text,
  unavailable,
} from './core-rows'
import { type Candidate, coreQueries, delegationQuery, representationQuery } from './core-sql'
import { type HostedPrincipalInput, isCredentialGeneration } from './hosted-principal'

export type CoreSnapshot = Readonly<{
  identity: Identity | null
  platformRole: PlatformRole | null
  organization: Organization | null
  modules: Modules
  delegation: Delegation | null
  impersonationPermissions: ImpersonationPermissions | null
  organizationRepresentationEnabled?: boolean
}>

type Load = {
  db: () => KitD1Database
  authorization?: string
  cookie?: SessionCookieInput
  hosted?: HostedPrincipalInput
  organizationId?: string
  impersonation?: boolean
  organizationRepresentationAppId?: string
  modules?: true
  /** Include the verified session stamp in the result. */
  generation?: true
}

type Credentials = {
  candidate: Candidate | null
  delegationToken: string | null
  bearer: string | null
}
type Row = Record<string, unknown>
const EMPTY: CoreSnapshot = Object.freeze({
  identity: null,
  platformRole: null,
  organization: null,
  delegation: null,
  impersonationPermissions: null,
  modules: 'disabled',
})

async function credentials(input: Load): Promise<Credentials> {
  if (input.hosted)
    return {
      candidate: { kind: 'mcp', userId: input.hosted.userId },
      delegationToken: null,
      bearer: null,
    }
  const bearer = parseBearer(input.authorization)
  const token =
    input.cookie && (!bearer || input.impersonation)
      ? await verifySessionCookie(input.cookie)
      : null
  const delegationToken = input.impersonation ? token : null
  if (bearer)
    return {
      candidate: hasApiKeyFormat(bearer) ? { kind: 'api_key', prefix: apiKeyPrefix(bearer) } : null,
      delegationToken,
      bearer,
    }
  const session = token
    ? {
        kind: 'session' as const,
        token,
        ...(input.generation ? { generation: true as const } : {}),
      }
    : null
  return { candidate: session, delegationToken, bearer }
}

async function readCore(input: Load, { candidate, delegationToken }: Credentials) {
  const db = input.db()
  if (!db.batch) throw unavailable()
  const statements: KitD1Statement[] = []
  function add(query: { sql: string; values: (string | null)[] }) {
    return statements.push(db.prepare(query.sql).bind(...query.values)) - 1
  }
  const queries =
    candidate &&
    coreQueries(
      candidate,
      input.organizationId,
      Boolean(delegationToken),
      input.modules === true,
      input.organizationRepresentationAppId,
    )
  const coreIndex = queries ? add(queries.core) : -1
  const orgModuleIndex = queries?.modules ? add(queries.modules) : -1
  const delegationIndex = delegationToken ? add(delegationQuery(delegationToken)) : -1
  const representationToken = candidate?.kind === 'session' ? candidate.token : delegationToken
  const representationIndex =
    input.organizationRepresentationAppId !== undefined && representationToken
      ? add(representationQuery(representationToken, input.organizationRepresentationAppId))
      : -1
  const batch = await db.batch(statements)
  if (!Array.isArray(batch) || batch.length !== statements.length) throw unavailable()
  return {
    row: coreIndex >= 0 ? singleResult(batch[coreIndex]) : null,
    delegationRow: delegationIndex >= 0 ? singleResult(batch[delegationIndex]) : null,
    representationRow: representationIndex >= 0 ? singleResult(batch[representationIndex]) : null,
    representationRead: representationIndex >= 0,
    moduleRows: orgModuleIndex >= 0 ? resultRows(batch[orgModuleIndex]) : [],
  }
}

async function identifyKey(
  row: Row,
  subject: string,
  bearer: string | null,
  now: number,
): Promise<Identity | null> {
  const hash = text(row.key_hash)
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw unavailable()
  if (!(bearer && (await verifyApiKey(bearer, hash)))) return null
  if (row.key_expiry !== null && integer(row.key_expiry) <= now) return null
  const stored = text(row.key_scopes)
  return Object.freeze({
    method: 'api_key',
    subject,
    organizationId: identifier(row.key_org),
    scopes: Object.freeze(parseApiKeyScopes(stored)),
    surfaces: Object.freeze(parseApiKeySurfaces(stored)),
    keyId: identifier(row.key_id),
  })
}

function generation(row: Row): number {
  const credentialGeneration = row.credential_generation
  if (!isCredentialGeneration(credentialGeneration)) throw unavailable()
  return credentialGeneration
}

function identifySession(
  row: Row,
  candidate: Extract<Candidate, { kind: 'session' }>,
  subject: string,
  now: number,
) {
  if (integer(row.session_expiry) < now) return null
  const session = sessionIdentity(subject, row.session_id, row.email)
  if (!candidate.generation) return session
  return Object.freeze({ ...session, credentialGeneration: generation(row) })
}

function identify(
  row: Row,
  candidate: Candidate,
  bearer: string | null,
  hosted: HostedPrincipalInput | undefined,
  now: number,
) {
  if (flag(row.disabled)) return null
  const subject = identifier(row.subject)
  switch (candidate.kind) {
    case 'session':
      return identifySession(row, candidate, subject, now)
    case 'api_key':
      return identifyKey(row, subject, bearer, now)
    case 'mcp': {
      const credentialGeneration = generation(row)
      const { grantId, clientId, credentialGeneration: expected } = hosted ?? {}
      if (expected !== undefined && expected !== credentialGeneration) return null
      return Object.freeze({
        method: 'mcp' as const,
        subject,
        credentialGeneration,
        ...(grantId !== undefined ? { grantId, clientId } : {}),
      })
    }
  }
}

async function readDelegation(
  input: Load,
  rows: { delegationRow: Row | null; representationRow: Row | null; representationRead: boolean },
  now: number,
) {
  const { delegationRow, representationRow, representationRead } = rows
  const representation = representationRead ? decodeRepresentation(representationRow, now) : null
  if (representation?.needsEnd && representation.delegation?.representation) {
    const ended = await expireOrganizationRepresentation(createDb(input.db(), {}), {
      appId: representation.delegation.representation.appId,
      sessionId: representation.delegation.row.sessionId,
      expectedId: representation.delegation.row.id,
    })
    if (!ended) throw unavailable()
  }
  const { permissions, delegation: v1 } = representation?.delegation
    ? { permissions: null, delegation: null }
    : decodeImpersonation(delegationRow, now)
  const delegation = representation?.delegation ?? v1
  const setting =
    representationRead && representationRow
      ? { organizationRepresentationEnabled: representation?.enabled ?? false }
      : {}
  return { permissions, delegation, setting }
}

function stableDelegation(delegation: Delegation | null) {
  return JSON.stringify(delegation, function (this: unknown, key, value) {
    return this === delegation?.representation && key === 'expiresAt' ? undefined : value
  })
}

export function assertReproduced(first: CoreSnapshot, second: CoreSnapshot) {
  if (!second.identity) throw AppError.unauthorized()
  if (
    first.platformRole !== second.platformRole ||
    first.impersonationPermissions?.read !== second.impersonationPermissions?.read ||
    first.impersonationPermissions?.write !== second.impersonationPermissions?.write ||
    first.organizationRepresentationEnabled !== second.organizationRepresentationEnabled ||
    JSON.stringify(first.identity) !== JSON.stringify(second.identity) ||
    stableDelegation(first.delegation) !== stableDelegation(second.delegation)
  )
    throw unavailable()
}

/** Fixed, bound reads on the primary binding, never on a D1 Sessions handle. */
export async function loadCore(input: Load): Promise<CoreSnapshot> {
  try {
    const verified = await credentials(input)
    const { candidate, delegationToken, bearer } = verified
    if (!(candidate || delegationToken)) return EMPTY
    const rows = await readCore(input, verified)
    const { row, moduleRows } = rows
    const now = Date.now()
    const { permissions, delegation, setting } = await readDelegation(input, rows, now)
    if (!(row && candidate)) return { ...EMPTY, delegation, ...setting }
    const identity = await identify(row, candidate, bearer, input.hosted, now)
    if (!identity) return { ...EMPTY, delegation, ...setting }
    return {
      identity,
      delegation,
      ...setting,
      impersonationPermissions: identity.method === 'session' ? permissions : null,
      platformRole: role(row.platform_role),
      organization:
        input.organizationId === undefined ? null : organization(row, row.membership_role),
      modules: input.modules ? decodeModules(moduleRows) : 'disabled',
    }
  } catch {
    // Driver and shape errors can carry SQL, binding values and raw rows. Never retain a cause.
    throw unavailable()
  }
}
