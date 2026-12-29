/**
 * Better Auth Drizzle SQLite/D1 tables (ADR-0008 D6).
 *
 * SQL identity is catalog `id` + `kitSha256` (`config/kit/kit-schema-modules.json`).
 * Kit SQL source: `packages/db/kit-schema/*` (ADR-0027 D9), not a clone template.
 * This module is the Drizzle companion — products import `@kit/auth/schema`.
 */
import { relations } from 'drizzle-orm'
import { type BetterAuthTables, betterAuthTables } from './schema/better-auth-tables'

export type { BetterAuthTables } from './schema/better-auth-tables'
export {
  baAccount,
  baInvitation,
  baMember,
  baOrganization,
  baSession,
  baUser,
  baVerification,
} from './schema/better-auth-tables'

/** Build relation metadata against the exact tables passed to Drizzle and the adapter. */
export function withBetterAuthRelations<T extends BetterAuthTables>(tables: T) {
  return {
    ...tables,
    userRelations: relations(tables.user, ({ many }) => ({
      accounts: many(tables.account),
      sessions: many(tables.session),
      members: many(tables.member),
      invitations: many(tables.invitation),
    })),
    sessionRelations: relations(tables.session, ({ one }) => ({
      user: one(tables.user, { fields: [tables.session.userId], references: [tables.user.id] }),
    })),
    accountRelations: relations(tables.account, ({ one }) => ({
      user: one(tables.user, { fields: [tables.account.userId], references: [tables.user.id] }),
    })),
    organizationRelations: relations(tables.organization, ({ many }) => ({
      members: many(tables.member),
      invitations: many(tables.invitation),
    })),
    memberRelations: relations(tables.member, ({ one }) => ({
      user: one(tables.user, { fields: [tables.member.userId], references: [tables.user.id] }),
      organization: one(tables.organization, {
        fields: [tables.member.organizationId],
        references: [tables.organization.id],
      }),
    })),
    invitationRelations: relations(tables.invitation, ({ one }) => ({
      user: one(tables.user, {
        fields: [tables.invitation.inviterId],
        references: [tables.user.id],
      }),
      organization: one(tables.organization, {
        fields: [tables.invitation.organizationId],
        references: [tables.organization.id],
      }),
    })),
  }
}

export const betterAuthDrizzleSchema = withBetterAuthRelations(betterAuthTables)

export {
  impersonationDrizzleSchema,
  impersonationRolePermissions,
  impersonationSessions,
  organizationRepresentationApps,
  organizationRepresentationDrizzleSchema,
  organizationRepresentationJournal,
  organizationRepresentationSessions,
} from './impersonation-schema'
export { oidcProviderDrizzleSchema } from './oidc/oidc-provider-schema'
export { passkeysDrizzleSchema } from './passkeys/schema'
export {
  apiKeys,
  auditEvents,
  kitModules,
  organizationModules,
  organizationRoleModuleGrants,
  organizationRoles,
  platformModules,
  rateLimitBuckets,
  tenancyDrizzleSchema,
  userPlatformRoles,
} from './tenancy-schema'

import {
  impersonationDrizzleSchema,
  organizationRepresentationDrizzleSchema,
} from './impersonation-schema'

import { tenancyDrizzleSchema } from './tenancy-schema'

/** Better Auth + kit tenancy/RBAC tables for Drizzle compose. */
export const kitAuthSchema = {
  ...betterAuthDrizzleSchema,
  ...tenancyDrizzleSchema,
  ...impersonationDrizzleSchema,
  ...organizationRepresentationDrizzleSchema,
}
