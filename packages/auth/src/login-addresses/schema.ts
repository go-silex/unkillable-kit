/**
 * Drizzle mirror of the opt-in `login_addresses` set (`0036_login_addresses.sql`, ADR-0031).
 * Internal: only Kit writers change these rows. Apps read through `@kit/auth/repos/login-addresses`.
 */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { baUser } from '../better-auth-schema'

const loginAddressKinds = ['primary', 'secondary'] as const

export type LoginAddressKind = (typeof loginAddressKinds)[number]

export const loginAddress = sqliteTable('login_address', {
  /** Normalized (ADR-0031 D3), printable ASCII only. */
  address: text('address').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => baUser.id, { onDelete: 'cascade' }),
  /** A primary mirrors `user.email`; a secondary is always verified. */
  kind: text('kind', { enum: loginAddressKinds }).notNull(),
  createdAt: integer('created_at').notNull(),
})

/**
 * Drizzle mirror of `0037_login_address_requests.sql`: at most one pending request per User,
 * bound to its normalized address and to the digest of its proof token. Internal, like
 * {@link loginAddress}; a pending request holds nothing.
 */
export const loginAddressRequest = sqliteTable('login_address_request', {
  userId: text('user_id')
    .primaryKey()
    .references(() => baUser.id, { onDelete: 'cascade' }),
  address: text('address').notNull(),
  /** `primary`: proof of the User's own unverified primary; `secondary`: a new verified secondary. */
  kind: text('kind', { enum: loginAddressKinds }).notNull(),
  /** Verification identifier digest of the proof token (ADR-0002 D8), never the token. */
  proof: text('proof').notNull().unique(),
  /** Epoch milliseconds. */
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
})

/**
 * The stored form of an address (ADR-0031 D3): `normalizeEmail`, restricted to printable ASCII.
 * ASCII is checked after trimming and before lower-casing, so no other character folds into ASCII.
 * `null` for an address the store refuses; it can never be held.
 */
export function loginAddressKey(address: string): string | null {
  const trimmed = address.trim()
  return /^[\x20-\x7E]*$/.test(trimmed) ? trimmed.toLowerCase() : null
}
