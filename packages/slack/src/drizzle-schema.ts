import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core'

/** Applied by the catalog module `slack` (`packages/db/kit-schema/0030_slack.sql`). */
export const slackInstallations = sqliteTable(
  'slack_installations',
  {
    id: text('id').notNull().primaryKey(),
    orgId: text('org_id').notNull().unique(),
    teamId: text('team_id').notNull().unique(),
    teamName: text('team_name').notNull(),
    appId: text('app_id').notNull(),
    botUserId: text('bot_user_id').notNull(),
    grantedScopesJson: text('granted_scopes_json').notNull(),
    // Inline unions keep composed App schemas nameable without a deep import of the root types.
    status: text('status').$type<'active' | 'revoked' | 'disconnecting'>().notNull(),
    statusReason: text('status_reason').$type<
      | 'token_revoked'
      | 'account_inactive'
      | 'token_expired'
      | 'auth_indeterminate'
      | 'revocation_requested'
    >(),
    generation: integer('generation').notNull(),
    /** Internal AES-GCM envelope; never a DTO, log or audit field. */
    tokenCiphertextJson: text('token_ciphertext_json'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [unique('slack_installations_id_org_unique').on(t.id, t.orgId)],
)

export const slackUserLinks = sqliteTable(
  'slack_user_links',
  {
    installationId: text('installation_id').notNull(),
    orgId: text('org_id').notNull(),
    userId: text('user_id').notNull(),
    teamId: text('team_id').notNull(),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    slackUserId: text('slack_user_id').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.installationId, t.orgId, t.userId] }),
    foreignKey({
      columns: [t.installationId, t.orgId],
      foreignColumns: [slackInstallations.id, slackInstallations.orgId],
    }).onDelete('cascade'),
  ],
)

export const slackEmailMatches = sqliteTable(
  'slack_email_matches',
  {
    installationId: text('installation_id').notNull(),
    orgId: text('org_id').notNull(),
    userId: text('user_id').notNull(),
    generation: integer('generation').notNull(),
    emailFingerprint: text('email_fingerprint').notNull(),
    slackUserId: text('slack_user_id').notNull(),
    resolvedAt: integer('resolved_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.installationId, t.orgId, t.userId] }),
    foreignKey({
      columns: [t.installationId, t.orgId],
      foreignColumns: [slackInstallations.id, slackInstallations.orgId],
    }).onDelete('cascade'),
  ],
)

export const slackOAuthTransactions = sqliteTable(
  'slack_oauth_transactions',
  {
    stateHash: text('state_hash').notNull().primaryKey(),
    purpose: text('purpose').$type<'installation' | 'user_link'>().notNull(),
    orgId: text('org_id').notNull(),
    userId: text('user_id').notNull(),
    sessionBindingHash: text('session_binding_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    nonceHash: text('nonce_hash'),
    installationId: text('installation_id'),
    generation: integer('generation'),
    expectedTeamId: text('expected_team_id'),
    /** Set by the single consumption; the row then fences its own commit until deleted. */
    consumedAt: integer('consumed_at'),
  },
  (t) => [
    index('slack_oauth_transactions_org_expires').on(t.orgId, t.expiresAt),
    index('slack_oauth_transactions_installation').on(t.installationId, t.orgId),
    foreignKey({
      columns: [t.installationId, t.orgId],
      foreignColumns: [slackInstallations.id, slackInstallations.orgId],
    }).onDelete('cascade'),
  ],
)

export const slackDrizzleSchema = {
  slackInstallations,
  slackUserLinks,
  slackEmailMatches,
  slackOAuthTransactions,
}

export type SlackInstallationRow = typeof slackInstallations.$inferSelect
export type SlackUserLinkRow = typeof slackUserLinks.$inferSelect
export type SlackOAuthTransactionRow = typeof slackOAuthTransactions.$inferSelect
export type SlackEmailMatchRow = typeof slackEmailMatches.$inferSelect
