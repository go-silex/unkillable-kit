import type { KitD1Database } from '@kit/db'
import type { BetterAuthLike } from './better-auth-port'
import { requestSessionCookie } from './request/effective-session-cookie'
import { loadCore } from './snapshot/core-load'
import type { AttestedSessionIdentity, Identity, SessionIdentity } from './snapshot/core-rows'
import {
  type HostedPrincipal,
  type HostedPrincipalInput,
  readHostedPrincipal,
  sealHostedPrincipal,
} from './snapshot/hosted-principal'

export { isCredentialGeneration } from './snapshot/hosted-principal'
export type { AttestedSessionIdentity, HostedPrincipal, HostedPrincipalInput }
export type HostedAdmission =
  | Readonly<{ status: 'allowed'; principal: HostedPrincipal }>
  | Readonly<{ status: 'denied' }>
  | Readonly<{ status: 'unavailable' }>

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
 * `resolveRequestSession` plus the User's credential generation, read in the statement that finds
 * the session live. Hosted MCP credentials minted for this session carry that generation, never one
 * read afterwards. Better Auth deletes the User's sessions before it writes a reset or revoking
 * password change, and a disable bumps the generation in the same write, so a revoked session never
 * attests a later generation.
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
