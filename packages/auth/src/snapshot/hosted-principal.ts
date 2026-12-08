import { isIdentifier } from './core-rows'

export type HostedPrincipalInput = Readonly<{
  userId: string
  grantId?: string
  clientId?: string
  credentialGeneration?: number
}>
const principalBrand: unique symbol = Symbol()
export type HostedPrincipal = HostedPrincipalInput & {
  readonly credentialGeneration: number
  readonly [principalBrand]: true
}
/** An Organization-bound `sk_` key admitted on the hosted MCP key route, without key material. */
export type HostedKeyPrincipal = Readonly<{
  method: 'api_key'
  userId: string
  organizationId: string
  [principalBrand]: true
}>
const admitted = new WeakSet<HostedPrincipal | HostedKeyPrincipal>()
// Kept off the principal object: each dispatch verifies the presented key again, as REST does.
const presentedKeys = new WeakMap<HostedKeyPrincipal, string>()

export function readHostedPrincipal(input: HostedPrincipalInput): HostedPrincipalInput | null {
  const { userId, grantId, clientId, credentialGeneration } = input
  if (!isIdentifier(userId)) return null
  if (credentialGeneration !== undefined && !isCredentialGeneration(credentialGeneration))
    return null
  if (grantId === undefined && clientId === undefined)
    return credentialGeneration === undefined ? { userId } : { userId, credentialGeneration }
  return isIdentifier(grantId) && isIdentifier(clientId) && credentialGeneration !== undefined
    ? { userId, grantId, clientId, credentialGeneration }
    : null
}

export function sealHostedPrincipal(
  input: HostedPrincipalInput & { credentialGeneration: number },
): HostedPrincipal {
  const principal = Object.freeze({ ...input, [principalBrand]: true as const })
  admitted.add(principal)
  return principal
}

/** Seal a key the core verified with the `mcp` surface; `key` is the presented Bearer token. */
export function sealHostedKeyPrincipal(
  identity: Readonly<{ userId: string; organizationId: string }>,
  key: string,
): HostedKeyPrincipal {
  const principal = Object.freeze({
    method: 'api_key' as const,
    userId: identity.userId,
    organizationId: identity.organizationId,
    [principalBrand]: true as const,
  })
  admitted.add(principal)
  presentedKeys.set(principal, key)
  return principal
}

export function isHostedPrincipal(value: HostedPrincipal | HostedKeyPrincipal): boolean {
  return admitted.has(value)
}

/**
 * The credential the core authenticates. An unclaimed request presents its own header. A claimed
 * dispatch carries none: a grant principal is authenticated by its User, a key principal by its
 * presented key, exactly as a REST request carrying that key.
 */
export function requestCredential(
  claimed: HostedPrincipal | HostedKeyPrincipal | undefined,
  authorization: string | undefined,
): Readonly<{ hosted?: HostedPrincipalInput; authorization?: string }> {
  if (!claimed) return { authorization }
  if (!('method' in claimed)) return { hosted: claimed }
  const key = presentedKeys.get(claimed)
  return key === undefined ? {} : { authorization: `Bearer ${key}` }
}

export function isCredentialGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
