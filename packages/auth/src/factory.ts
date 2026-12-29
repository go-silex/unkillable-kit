/**
 * Worker BA factory — import `@kit/auth/factory`, not `@kit/auth`.
 * Root barrel stays free of `better-auth` / `drizzle-orm/d1` / `@kit/email` (SPA + MCP).
 * `drizzle-orm` and `@kit/email` are optional peers: declare them on the Worker that imports this entry.
 * SPA password forms: `@kit/auth/react` (never from this Worker entry).
 */
export {
  type AuthEmailConfig,
  type AuthEmailPort,
  MAGIC_LINK_EXPIRES_IN_SEC,
  RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC,
  resolveRecipientEmailLocale,
  sendMagicLinkMail,
  sendResetPasswordMail,
} from './auth-email'
export {
  type BetterAuthDatabase,
  type CreateBetterAuthOpts,
  createBetterAuth,
  type KitBetterAuth,
} from './better-auth-factory'
export {
  createFirstSessionAfterHook,
  type FirstSessionHandler,
} from './first-session-hook'
export type { GoogleAdmissionHook } from './google/admission'
export type { GoogleSignInOptions } from './google/sign-in'
export type { LoginAddressesOption } from './login-addresses/composition'
export type { AddressProofRenderer } from './login-addresses/proof-mail'
export type { PasskeysConfig } from './passkeys/passkeys-config'
export { hashVerificationIdentifier, resetPasswordIdentifier } from './verification-identifier'
