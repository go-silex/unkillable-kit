/**
 * Drizzle mirror of the opt-in `passkeys` set (`0046_passkeys.sql`, ADR-0038). Property names are
 * the fields `@better-auth/passkey` reads.
 */
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { baUser } from '../schema/better-auth-tables'

const passkey = sqliteTable(
  'passkey',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => baUser.id, { onDelete: 'cascade' }),
    credentialID: text('credential_id').notNull(),
    counter: integer('counter').notNull(),
    deviceType: text('device_type').notNull(),
    backedUp: integer('backed_up', { mode: 'boolean' }).notNull(),
    transports: text('transports'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }),
    aaguid: text('aaguid'),
  },
  (table) => [
    uniqueIndex('uq_passkey_credential_id').on(table.credentialID),
    index('idx_passkey_user_id').on(table.userId),
  ],
)

/** For the App's recovery policy; sign-in and holder operations use the mounted routes. */
export const passkeysDrizzleSchema = { passkey }
