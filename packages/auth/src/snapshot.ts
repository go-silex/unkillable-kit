import type { KitD1Database } from '@kit/db'
import type { BetterAuthLike } from './better-auth-port'
import { parseBearer } from './keys'
import { requestSessionCookie } from './request/effective-session-cookie'
import { loadCore } from './snapshot/core-load'
import type { AttestedSessionIdentity, Identity, SessionIdentity } from './snapshot/core-rows'
import {
  type HostedKeyPrincipal,
  type HostedPrincipal,
  type HostedPrincipalInput,
  readHostedPrincipal,
  sealHostedKeyPrincipal,
  sealHostedPrincipal,
} from './snapshot/hosted-principal'

export { isCredentialGeneration } from './snapshot/hosted-principal'
export type { AttestedSessionIdentity, HostedKeyPrincipal, HostedPrincipal, HostedPrincipalInput }
export type HostedAdmission =
  | Readonly<{ status: 'allowed'; principal: HostedPrincipal }>
  | Readonly<{ status: 'denied' }>
  | Readonly<{ status: 'unavailable' }>
/** `denied`: no valid key; `forbidden`: a valid key that does not allow the `mcp` surface. */
export type HostedKeyAdmission =
  | Readonly<{
      status: 'allowed'
      principal: HostedKeyPrincipal
      identity: Readonly<{ userId: string; organizationId: string }>
    }>
  | Readonly<{ status: 'denied' | 'forbidden' | 'unavailable' }>

/** Probe the actual issuer's read-only session path without a refresh or cookie write. */
export async function resolveRequestSession(input: {
  db: KitD1Database
  headers: Headers
  auth: BetterAuthLike
}): Promise<SessionIdentity | null> {
  const { identity } = await loadCore({
    db: () => input.db,
    cookie: requestSessionCookie(input.auth, input.headers.get('cookie')),
  })
  return identity?.method === 'session' ? identity : null
}

function isAttested(identity: Identity | null): identity is AttestedSessionIdentity {
  return identity?.method === 'session' && 'credentialGeneration' in identity
}

/**
 * `resolveRequestSession` plus the session's credential generation, verified against the User
 * generation in the same statement. Hosted MCP credentials minted for this session carry that stamp.
 */
export async function attestRequestSession(input: {
  db: KitD1Database
  headers: Headers
  auth: BetterAuthLike
}): Promise<AttestedSessionIdentity | null> {
  const { identity } = await loadCore({
    db: () => input.db,
    cookie: requestSessionCookie(input.auth, input.headers.get('cookie')),
    generation: true,
  })
  return isAttested(identity) ? identity : null
}

/** Read the live User generation, or verify and seal a provider-verified grant tuple. */
export async function authorizeHostedPrincipal(input: {
  db: KitD1Database
  principal: HostedPrincipalInput
}): Promise<HostedAdmission> {
  try {
    const hosted = readHostedPrincipal(input.principal)
    if (!hosted) return { status: 'denied' }
    const { identity } = await loadCore({ db: () => input.db, hosted })
    if (identity?.method !== 'mcp') return { status: 'denied' }
    return Object.freeze({
      status: 'allowed',
      principal: sealHostedPrincipal({
        ...hosted,
        credentialGeneration: identity.credentialGeneration,
      }),
    })
  } catch {
    return { status: 'unavailable' }
  }
}

/**
 * A Bearer the hosted key lane owns: any in the Kit's key namespace, valid or malformed, except one
 * in the OAuth provider's issued-token shape (`userId:grantId:secret`, exactly three parts). An
 * OAuth token whose User ID begins `sk_` therefore stays with the provider.
 */
export function isHostedKeyBearer(authorization: string | null | undefined): boolean {
  const token = parseBearer(authorization)
  return token?.startsWith('sk_') === true && token.split(':').length !== 3
}

/**
 * Authenticate a hosted `/mcp` request's `Authorization` header as an Organization-bound key, on
 * the read the REST path uses (unrevoked, unexpired, active User, Organization and membership),
 * and seal it only when the key allows the `mcp` surface. Never a fallback to another credential.
 */
export async function authorizeHostedKey(input: {
  db: KitD1Database
  authorization: string | null
}): Promise<HostedKeyAdmission> {
  try {
    const key = parseBearer(input.authorization)
    if (!key?.startsWith('sk_')) return { status: 'denied' }
    const { identity } = await loadCore({ db: () => input.db, authorization: `Bearer ${key}` })
    if (identity?.method !== 'api_key') return { status: 'denied' }
    if (!identity.surfaces.includes('mcp')) return { status: 'forbidden' }
    const admitted = Object.freeze({
      userId: identity.subject,
      organizationId: identity.organizationId,
    })
    return Object.freeze({
      status: 'allowed',
      principal: sealHostedKeyPrincipal(admitted, key),
      identity: admitted,
    })
  } catch {
    return { status: 'unavailable' }
  }
}
