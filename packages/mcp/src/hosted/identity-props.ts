import { isCredentialGeneration } from '@kit/auth/snapshot'
import type { AttestedMcpIdentity, McpIdentity } from '../identity'

/**
 * The only fields the shell accepts from its identity port, its stored consent and the
 * provider-authenticated grant props: a non-empty `userId` exactly as attested (no surrounding
 * whitespace), an optional email and the credential generation attested with the session,
 * nothing else (not organization, grants, or spend).
 * `userId` must not contain `:` — the provider prefixes grant and token keys with it
 * (`grant:<userId>:…`), so a colon would let one user's prefix cover another's.
 */
export function normalizeIdentity(raw: unknown): AttestedMcpIdentity | null {
  if (!raw || typeof raw !== 'object') return null
  if (!('userId' in raw) || typeof raw.userId !== 'string') return null
  if (!('credentialGeneration' in raw)) return null
  const { credentialGeneration, userId } = raw
  if (!isCredentialGeneration(credentialGeneration)) return null
  if (!userId || userId !== userId.trim() || userId.includes(':')) return null
  const email = 'email' in raw && typeof raw.email === 'string' ? raw.email.trim() : ''
  return email ? { userId, email, credentialGeneration } : { userId, credentialGeneration }
}

/** Grant metadata is the email only. */
export function grantMetadata(identity: McpIdentity): { email: string | null } {
  return { email: identity.email ?? null }
}
