import {
  type ApiKeyScope,
  type ApiKeySurface,
  apiKeyPrefix,
  encodeApiKeyScopes,
  generateApiKey,
  hashApiKey,
  parseApiKeyScopes,
  parseApiKeySurfaces,
} from '@kit/auth'
import * as keysRepo from '@kit/auth/repos/keys'
import { AppError } from '@kit/core'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type { schema } from '../db/schema'
import { DEMO_EMAIL, DEMO_EMAIL_B, DEMO_PASSWORD, DEMO_PASSWORD_B } from '../seed/demo-data'

type Db = DrizzleD1Database<typeof schema>

// The Example's default for new keys; a Product picks its own. REST-only preserves today's
// behavior and gives no MCP access.
const NEW_KEY_SURFACES: readonly ApiKeySurface[] = ['rest']

export async function mintApiKey(
  db: Db,
  subject: string,
  opts: {
    scopes: ApiKeyScope[]
    surfaces?: readonly ApiKeySurface[]
    name?: string
    expiresAt?: number | null
    ttlMs?: number
    /**
     * ADR-0003 D11 — mandatory. Minting without an organization is refused.
     *
     * This was previously gated behind an opt-in `requireOrganization` flag, which only one
     * call site passed: any new route that forgot it minted a subject-global key, the exact
     * state D11 forbids. Fail-closed instead of opt-in, so the guarantee holds by construction
     * rather than by every caller remembering.
     */
    organizationId?: string | null
  },
): Promise<{
  id: string
  key: string
  keyPrefix: string
  organizationId: string
  surfaces: ApiKeySurface[]
}> {
  if (
    !Array.isArray(opts?.scopes) ||
    opts.scopes.length === 0 ||
    opts.scopes.some((scope) => scope !== 'read' && scope !== 'write' && scope !== 'admin')
  ) {
    throw AppError.fieldErrors('scopes must contain at least one valid scope', {
      scopes: ['At least one valid scope is required'],
    })
  }
  const surfaces = opts.surfaces ?? NEW_KEY_SURFACES
  if (
    !Array.isArray(surfaces) ||
    surfaces.length === 0 ||
    surfaces.some((surface) => surface !== 'rest' && surface !== 'mcp')
  ) {
    throw AppError.fieldErrors('surfaces must contain at least one valid surface', {
      surfaces: ['At least one valid surface is required'],
    })
  }
  const effectiveSurfaces = [...new Set(surfaces)]
  const organizationId = opts?.organizationId
  if (!organizationId) {
    throw AppError.fieldErrors('organizationId is required to mint an API key', {
      organizationId: ['organizationId is required'],
    })
  }
  const { findMembership, findOrgById } = await import('@kit/auth/repos/orgs')
  const org = await findOrgById(db, organizationId)
  if (org?.status !== 'active') throw AppError.notFound('Organization not found')
  const membership = await findMembership(db, organizationId, subject)
  if (!membership) throw AppError.forbidden('Not a member of this organization')
  const key = generateApiKey()
  const keyHash = await hashApiKey(key)
  const keyPrefix = apiKeyPrefix(key)
  const id = crypto.randomUUID()
  const createdAt = Date.now()
  const expiresAt =
    opts?.expiresAt !== undefined ? opts.expiresAt : opts?.ttlMs ? createdAt + opts.ttlMs : null
  await keysRepo.insertApiKey(db, {
    id,
    keyHash,
    keyPrefix,
    subject,
    organizationId,
    scopes: encodeApiKeyScopes(opts.scopes, effectiveSurfaces),
    name: opts?.name ?? null,
    createdAt,
    expiresAt,
  })
  return { id, key, keyPrefix, organizationId, surfaces: effectiveSurfaces }
}

/** Session path: all keys for subject (no org filter). */
export async function listApiKeysForSubject(db: Db, subject: string) {
  const keys = await keysRepo.listApiKeysForSubject(db, subject)
  return keys.map((key) => ({
    ...key,
    scopes: parseApiKeyScopes(key.scopes),
    surfaces: parseApiKeySurfaces(key.scopes),
  }))
}

/**
 * D11 scoped list for api_key auth.
 * Requires the exact `organizationId` (repo throws if blank or whitespace-padded, never trims).
 * HTTP missing-org → `[]` is owned by `GET /api/keys` short-circuit — do not call this when key
 * org is absent.
 */
export async function listApiKeysForOrg(db: Db, subject: string, organizationId: string) {
  const keys = await keysRepo.listApiKeysForOrg(db, subject, organizationId)
  return keys.map((key) => ({
    ...key,
    scopes: parseApiKeyScopes(key.scopes),
    surfaces: parseApiKeySurfaces(key.scopes),
  }))
}

export async function revokeApiKey(db: Db, id: string, subject: string): Promise<void> {
  const ok = await keysRepo.revokeApiKey(db, id, subject)
  if (!ok) throw AppError.notFound('API key not found')
}

export { DEMO_EMAIL, DEMO_EMAIL_B, DEMO_PASSWORD, DEMO_PASSWORD_B }
