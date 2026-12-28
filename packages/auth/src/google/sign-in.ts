import type { BetterAuthOptions } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import type { GoogleProfile } from 'better-auth/social-providers'
import { eq, exists, or } from 'drizzle-orm'
import type { BetterAuthTables } from '../better-auth-schema'
import { oidcSubject } from '../oidc/oidc-subject-schema'
import { isAccountActive } from '../repos/account-state'
import type { KitRepoDb } from '../repos/db-type'
import { GOOGLE_ISSUER, type GoogleAdmission, type GoogleAdmissionHook } from './admission'
import { linkedGoogleEmailMatches } from './login-addresses'

export type GoogleSignInOptions = {
  clientId: string
  clientSecret: string
  /** Read-only product policy for creating a new User on the verified Google callback. */
  admit?: GoogleAdmissionHook
} & (
  | { allowedDomains: string[]; anyAuthoritativeAccount?: never }
  | { allowedDomains?: never; anyAuthoritativeAccount: true }
)

function normalizeDomain(domain: string): string | undefined {
  if (
    !/^[\x20-\x7e]+$/.test(domain) ||
    domain.length > 253 ||
    !domain.includes('.') ||
    !domain.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
    return undefined
  return domain.toLowerCase()
}

function isAllowedGoogleEmail(
  email: string,
  hd: unknown,
  domains: Set<string>,
  anyAuthoritativeAccount: boolean,
) {
  const parts = email.split('@')
  const domain = parts[1] && normalizeDomain(parts[1])
  if (parts.length !== 2 || !parts[0] || !domain) return false
  if (anyAuthoritativeAccount)
    return domain === 'gmail.com' || (typeof hd === 'string' && hd.trim().length > 0)
  return typeof hd === 'string' && normalizeDomain(hd) === domain && domains.has(domain)
}

export function googleRedirectOnlyPlugin() {
  return {
    id: 'kit-google-redirect-only',
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string; body?: { provider?: string; idToken?: unknown } }) =>
            ctx.body?.provider === 'google' &&
            (ctx.path === '/link-social' || (ctx.path === '/sign-in/social' && !!ctx.body.idToken)),
          handler: createAuthMiddleware(async () => {
            throw new APIError('BAD_REQUEST', {
              code: 'GOOGLE_REDIRECT_ONLY',
              message: 'Google sign-in requires the redirect flow',
            })
          }),
        },
      ],
    },
  }
}

function createGoogleSignIn(options: GoogleSignInOptions, admitNewUser: boolean) {
  if (
    !options ||
    typeof options.clientId !== 'string' ||
    !options.clientId.trim() ||
    typeof options.clientSecret !== 'string' ||
    !options.clientSecret.trim() ||
    (options.anyAuthoritativeAccount !== undefined && options.anyAuthoritativeAccount !== true) ||
    (options.anyAuthoritativeAccount === true
      ? options.allowedDomains !== undefined
      : !Array.isArray(options.allowedDomains) || options.allowedDomains.length === 0)
  )
    throw new Error('Invalid Google sign-in configuration')

  const domains = new Set(
    (options.allowedDomains ?? []).map((domain) => {
      if (typeof domain !== 'string') throw new Error('Invalid Google sign-in domain')
      const normalized = normalizeDomain(domain.trim())
      if (!normalized) throw new Error('Invalid Google sign-in domain')
      return normalized
    }),
  )
  const { clientId, clientSecret } = options
  const anyAuthoritativeAccount = options.anyAuthoritativeAccount === true
  return {
    clientId,
    clientSecret,
    disableSignUp: !admitNewUser,
    async getUserInfo(tokens: { idToken?: string; expectedIdTokenNonce?: string }) {
      if (!tokens.idToken) return null
      // Older supported Better Auth peers do not export this; load it only for opt-in Google.
      const idToken = tokens.idToken
      const claims = await import('better-auth/social-providers')
        .then(({ verifyGoogleIdToken }) =>
          verifyGoogleIdToken({
            token: idToken,
            audience: clientId,
            nonce: tokens.expectedIdTokenNonce,
          }),
        )
        .catch(() => null)
      if (
        claims?.email_verified !== true ||
        typeof claims.email !== 'string' ||
        typeof claims.sub !== 'string' ||
        !claims.sub
      )
        return null
      if (!isAllowedGoogleEmail(claims.email, claims.hd, domains, anyAuthoritativeAccount))
        return null
      return {
        user: {
          email: claims.email,
          emailVerified: true,
          name: typeof claims.name === 'string' ? claims.name : '',
          image: typeof claims.picture === 'string' ? claims.picture : undefined,
        },
        data: claims as unknown as GoogleProfile,
      }
    },
  }
}

export const googleAccountHooks: NonNullable<BetterAuthOptions['databaseHooks']>['account'] = {
  create: {
    before: async (account) =>
      account.providerId === 'google'
        ? {
            data: {
              ...account,
              issuer: GOOGLE_ISSUER,
              accessToken: null,
              refreshToken: null,
              idToken: null,
            },
          }
        : undefined,
  },
  update: {
    before: async (account) =>
      account.providerId === 'google' ||
      (!account.providerId &&
        ('accessToken' in account || 'refreshToken' in account || 'idToken' in account))
        ? { data: { ...account, accessToken: null, refreshToken: null, idToken: null } }
        : undefined,
  },
}

async function findExistingGoogleUser(
  db: KitRepoDb,
  tables: BetterAuthTables,
  id: string,
  oidcSignIn: boolean,
) {
  const { user, account, session } = tables
  const [existing] = await db
    .select({
      email: user.email,
      emailVerified: user.emailVerified,
      hasPriorAccess: or(
        exists(db.select({ id: account.id }).from(account).where(eq(account.userId, user.id))),
        exists(db.select({ id: session.id }).from(session).where(eq(session.userId, user.id))),
        oidcSignIn
          ? exists(
              db
                .select({ id: oidcSubject.userId })
                .from(oidcSubject)
                .where(eq(oidcSubject.userId, user.id)),
            )
          : undefined,
      )!,
    })
    .from(user)
    .where(eq(user.id, id))
    .limit(1)
    .catch(() => [])
  const active = await isAccountActive(db, id, user).catch(() => false)
  return existing && { ...existing, hasPriorAccess: Boolean(existing.hasPriorAccess), active }
}

function googleUserPolicy(
  store: () => KitRepoDb,
  tables: BetterAuthTables,
  admission: GoogleAdmission | undefined,
  loginAddresses: boolean,
  oidcSignIn: boolean,
): NonNullable<BetterAuthOptions['user']> {
  /**
   * With the login address opt-in, a linked Account whose verified Google email missed the stored
   * primary reads that primary and the User's secondaries again, together (ADR-0031 D7): the
   * primary keeps its rule, and a secondary of that User keeps the link. Linking matches the
   * primary only, and another User's address never matches.
   */
  async function matchesAfterMiss(id: string, email: string, linking: boolean) {
    return loginAddresses && !linking && (await linkedGoogleEmailMatches(store(), id, email))
  }

  async function checkExisting(
    id: string | undefined,
    email: string | undefined,
    linking: boolean,
  ) {
    const existing = id ? await findExistingGoogleUser(store(), tables, id, oidcSignIn) : undefined
    if (!(id && existing?.active)) return { error: 'account_inactive' }
    if (
      existing.email.toLowerCase() !== email?.toLowerCase() &&
      !(email && (await matchesAfterMiss(id, email, linking)))
    ) {
      return { error: 'google_email_mismatch' }
    }
    if (linking && !existing.emailVerified && existing.hasPriorAccess) {
      return { error: 'account_not_linked' }
    }
  }

  return {
    validateUserInfo: async ({ user, source }, context) => {
      if (source.oauth?.providerId !== 'google') return
      if (source.action !== 'create-user') {
        return checkExisting(user.id, user.email, source.action === 'link-account')
      }
      if (!(await admission?.authorize(source.oauth.profile, context))) {
        return { error: 'signup_disabled' }
      }
    },
  }
}

export function googleConfiguration(
  options: GoogleSignInOptions | undefined,
  store: () => KitRepoDb,
  tables: BetterAuthTables,
  publicSignup: boolean,
  admission: GoogleAdmission | undefined,
  loginAddresses: boolean,
  oidcSignIn: boolean,
) {
  if (options === undefined) return {}
  return {
    socialProviders: { google: createGoogleSignIn(options, admission !== undefined) },
    user: googleUserPolicy(store, tables, admission, loginAddresses, oidcSignIn),
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ['google'],
        allowDifferentEmails: false,
        disableImplicitLinking: false,
        requireLocalEmailVerified: publicSignup,
      },
      additionalFields: {
        issuer: {
          type: 'string' as const,
          required: true,
          defaultValue: 'local:credential',
          input: false,
        },
      },
      updateAccountOnSignIn: false,
    },
  }
}
