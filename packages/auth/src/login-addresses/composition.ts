/**
 * The verified login addresses opt-in of `createBetterAuth` (ADR-0031 D9). One option turns on the
 * whole lifecycle together: the holder operations list, request, prove and promote (D4–D6), the
 * resolution of password sign-in and sign-up, magic links and resets with the `recovery` purpose
 * (D7, D8) and Google sign-in through a verified address (D7). Nothing composes one part alone.
 */
import type { TokenHrefPolicy } from '@kit/email'
import type { AuthEmailConfig, AuthEmailPort } from '../auth-email'
import { googleLoginAddressPlugin } from '../google/login-addresses'
import type { KitRepoDb } from '../repos/db-type'
import { type LoginAddressProofDependencies, loginAddressProofPlugin } from './plugin'
import type { AddressProofRenderer } from './proof-mail'
import { createLoginAddressResolution } from './resolution'

export type LoginAddressesOption = {
  /** Only `true` turns the opt-in on; any other value leaves the mount as without the option. */
  enabled: true
  /** Dedicated proof renderer; the Kit template otherwise. `emailConfig.render` never gets a proof. */
  renderProof?: AddressProofRenderer
}

/** The opt-in as it was at the factory call, with the mail it requires. */
type LoginAddressesOptIn = Omit<LoginAddressProofDependencies, 'db' | 'tokenHref'>

/**
 * Reads the option once, at the factory call, like every factory option: later edits to it change
 * nothing the handle builds. Off unless `enabled` is `true`.
 */
export function pinLoginAddresses(
  option: LoginAddressesOption | undefined,
): LoginAddressesOption | undefined {
  if (option?.enabled !== true) return undefined
  return { enabled: true, renderProof: option.renderProof }
}

/**
 * Checks the pinned opt-in at the call, before any use: it refuses construction without `emailPort`
 * and `emailConfig` (D9) and with a renderer that is not a function.
 */
export function loginAddressesOptIn(
  option: LoginAddressesOption | undefined,
  emailPort: AuthEmailPort | undefined,
  emailConfig: AuthEmailConfig | undefined,
): LoginAddressesOptIn | undefined {
  if (!option) return undefined
  if (!(emailPort && emailConfig))
    throw new Error('loginAddresses requires emailPort and emailConfig')
  const { renderProof } = option
  if (renderProof !== undefined && typeof renderProof !== 'function')
    throw new Error('loginAddresses.renderProof must be a function when configured')
  return { renderProof, emailPort, emailConfig }
}

/** Every part of the opt-in for one Better Auth build, over its database. */
export function composeLoginAddresses(
  optIn: LoginAddressesOptIn,
  { db, tokenHref, google }: { db: KitRepoDb; tokenHref: TokenHrefPolicy; google: boolean },
) {
  const resolution = createLoginAddressResolution(db)
  return {
    addressHolder: resolution.addressHolder,
    resetHandoff: resolution.resetHandoff,
    plugins: [
      resolution.plugin,
      loginAddressProofPlugin({ ...optIn, db, tokenHref }),
      ...(google ? [googleLoginAddressPlugin(resolution.addressHolder)] : []),
    ],
  }
}
