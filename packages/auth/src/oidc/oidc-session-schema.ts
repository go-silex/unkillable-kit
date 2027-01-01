/**
 * Drizzle mirrors of the opt-in `oidc_sessions` and `oidc_session_auth_time` sets
 * (`0045_oidc_sessions.sql`, `0047_oidc_session_auth_time.sql`, ADR-0037).
 * Internal: Apps go through `@kit/auth/oidc-session`.
 */
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { baSession } from '../schema/better-auth-tables'

const columns = () => ({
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
})

export const oidcSession = sqliteTable('oidc_session', columns(), (table) => [
  index('idx_oidc_session_sid').on(table.issuer, table.sid),
  index('idx_oidc_session_subject').on(table.issuer, table.subject),
])

/**
 * The same table once the second set is applied. Separate because an insert names every mirrored
 * column, and an App without that set does not have this one.
 */
export const oidcSessionWithAuthTime = sqliteTable('oidc_session', {
  ...columns(),
  /** `auth_time` of the sign-in, in epoch seconds on the issuer's clock. Never updated. */
  authTime: integer('auth_time'),
})
