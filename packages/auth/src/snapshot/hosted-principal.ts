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
const admitted = new WeakSet<HostedPrincipal>()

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

export function isHostedPrincipal(value: HostedPrincipal): boolean {
  return admitted.has(value)
}

export function isCredentialGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
