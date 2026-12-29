import type { BetterAuthPlugin, DBAdapter } from 'better-auth'
import type { KitRepoDb } from '../repos/db-type'
import type { passkeysDrizzleSchema } from './schema'

/** Factory-facing composition contract; it never imports the optional passkey peer. */
export type PasskeysConfig = {
  schema: typeof passkeysDrizzleSchema
  /** Checks the relying party at the factory call; `db` is opened later, on first use. */
  compose: (trustedOrigins: readonly string[], db: () => KitRepoDb) => PasskeysComposition
}

type PasskeysComposition = {
  plugins: BetterAuthPlugin[]
  protect: (adapter: DBAdapter) => void
}

export function passkeysComposition(
  passkeys: PasskeysConfig | undefined,
  trustedOrigins: readonly string[],
  db: () => KitRepoDb,
): PasskeysComposition {
  return passkeys?.compose(trustedOrigins, db) ?? { plugins: [], protect: () => {} }
}
