/**
 * Drizzle mirror of the opt-in `oidc_subjects` set (`0044_oidc_subjects.sql`, ADR-0036).
 * Internal: Apps go through `@kit/auth/repos/oidc-bindings`.
 */
import { integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
import { baUser } from '../schema/better-auth-tables'

export const oidcSubject = sqliteTable(
  'oidc_subject',
  {
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => baUser.id, { onDelete: 'cascade' }),
    /** Epoch milliseconds. */
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.issuer, table.subject] }),
    unique().on(table.userId, table.issuer),
  ],
)
