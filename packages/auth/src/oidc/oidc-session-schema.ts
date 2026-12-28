/**
 * Drizzle mirror of the opt-in `oidc_sessions` set (`0045_oidc_sessions.sql`, ADR-0037).
 * Internal: Apps go through `@kit/auth/oidc-session`.
 */
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { baSession } from '../schema/better-auth-tables'

export const oidcSession = sqliteTable(
  'oidc_session',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references(() => baSession.id, { onDelete: 'cascade' }),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    /** The issuer's session, which one browser holds. */
    sid: text('sid').notNull(),
    /** Epoch seconds on the issuer's clock. */
    issuedAt: integer('issued_at').notNull(),
    /** Epoch milliseconds on the App's clock. */
    validatedAt: integer('validated_at').notNull(),
  },
  (table) => [
    index('idx_oidc_session_sid').on(table.issuer, table.sid),
    index('idx_oidc_session_subject').on(table.issuer, table.subject),
  ],
)
