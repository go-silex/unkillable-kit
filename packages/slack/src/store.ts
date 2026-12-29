import { isUniqueConstraintError } from '@kit/db'
import { and, eq, exists, getTableColumns, ne, type SQL, sql, type Table } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type { JWTVerifyGetKey } from 'jose'
import {
  type SlackInstallationRow,
  type slackDrizzleSchema,
  slackEmailMatches,
  slackInstallations,
  slackOAuthTransactions,
  slackUserLinks,
} from './drizzle-schema'
import type {
  SlackAuditEvent,
  SlackInstallationRef,
  SlackInstallationStatus,
  SlackInstallationStatusReason,
  SlackInstallationView,
  SlackOptions,
} from './types'
import type { Vault } from './vault'

/** The Drizzle handle `createDb` returns for this schema. */
export type SlackDb = DrizzleD1Database<typeof slackDrizzleSchema>

export type SlackContext = Readonly<{
  options: SlackOptions
  db: SlackDb
  vault: Vault
  jwks: JWTVerifyGetKey
  /** Best effort after the local transition; a failure never repeats a Slack effect. */
  emit(event: SlackAuditEvent): Promise<void>
}>

const t = slackInstallations

export function toView(row: SlackInstallationRow): SlackInstallationView {
  const scopes: unknown = JSON.parse(row.grantedScopesJson)
  return {
    installationId: row.id,
    orgId: row.orgId,
    teamId: row.teamId,
    teamName: row.teamName,
    generation: row.generation,
    status: row.status,
    statusReason: row.statusReason ?? null,
    grantedScopes: Array.isArray(scopes) ? scopes.filter((s) => typeof s === 'string') : [],
    updatedAt: row.updatedAt,
  }
}

/** Every column, in table order, bound as a constant of an `INSERT … SELECT`. */
export function constantRow<T extends Table>(
  table: T,
  values: T['$inferInsert'],
): Record<keyof T['$inferInsert'], SQL.Aliased> {
  const bound = values as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([key, column]) => [
      key,
      sql`${bound[key] ?? null}`.as(column.name),
    ]),
  ) as Record<keyof T['$inferInsert'], SQL.Aliased>
}

export async function installationByOrg(
  db: SlackDb,
  orgId: string,
): Promise<SlackInstallationRow | null> {
  const [row] = await db.select().from(t).where(eq(t.orgId, orgId)).limit(1)
  return row ?? null
}

/** The row only when Organization, ID and generation all match: an ID alone grants nothing. */
export async function installationAt(
  db: SlackDb,
  ref: SlackInstallationRef,
): Promise<SlackInstallationRow | null> {
  const wellFormed =
    typeof ref?.orgId === 'string' &&
    typeof ref.installationId === 'string' &&
    Number.isSafeInteger(ref.generation)
  if (!wellFormed) return null
  const [row] = await db
    .select()
    .from(t)
    .where(
      and(eq(t.id, ref.installationId), eq(t.orgId, ref.orgId), eq(t.generation, ref.generation)),
    )
    .limit(1)
  return row ?? null
}

export type Transition = Readonly<{
  from: SlackInstallationStatus
  fromReason?: SlackInstallationStatusReason
  status: Exclude<SlackInstallationStatus, 'active'>
  statusReason: SlackInstallationStatusReason
}>

/**
 * CAS on `(orgId, id, generation, status)`. `true` only when this call changed the row, so an
 * answer about an older generation never touches a newer one. `revoked` drops the credential;
 * `disconnecting` keeps it, encrypted, for revocation only.
 */
export async function moveInstallation(
  ctx: SlackContext,
  ref: SlackInstallationRef,
  move: Transition,
): Promise<boolean> {
  const changed = await ctx.db
    .update(t)
    .set({
      status: move.status,
      statusReason: move.statusReason,
      ...(move.status === 'revoked' ? { tokenCiphertextJson: null } : {}),
      updatedAt: ctx.options.now(),
    })
    .where(
      and(
        eq(t.id, ref.installationId),
        eq(t.orgId, ref.orgId),
        eq(t.generation, ref.generation),
        eq(t.status, move.from),
        move.fromReason === undefined ? undefined : eq(t.statusReason, move.fromReason),
      ),
    )
    .returning({ id: t.id })
  return changed.length === 1
}

/**
 * Terminates a non-active connection of this generation: its links, email hints and every
 * pending transaction of the Organization go with it in one batch, and the workspace becomes free.
 */
export async function purgeInstallation(
  ctx: SlackContext,
  ref: SlackInstallationRef,
): Promise<boolean> {
  const { db } = ctx
  const owned = (table: typeof slackUserLinks | typeof slackEmailMatches) =>
    and(eq(table.installationId, ref.installationId), eq(table.orgId, ref.orgId))
  const dead = and(
    eq(t.id, ref.installationId),
    eq(t.orgId, ref.orgId),
    eq(t.generation, ref.generation),
    ne(t.status, 'active'),
  )
  const fence = exists(db.select({ one: sql`1` }).from(t).where(dead))
  const tx = slackOAuthTransactions
  const [, , , removed] = await db.batch([
    db.delete(tx).where(and(eq(tx.orgId, ref.orgId), fence)),
    db.delete(slackEmailMatches).where(and(owned(slackEmailMatches), fence)),
    db.delete(slackUserLinks).where(and(owned(slackUserLinks), fence)),
    db.delete(t).where(dead).returning({ id: t.id }),
  ])
  return removed.length === 1
}

/**
 * A write that binds a credential envelope. Driver errors quote bound parameters, so the
 * original error never leaves: a unique violation is reported, anything else is rethrown scrubbed.
 */
export async function sealedWrite<T>(write: () => Promise<T>): Promise<T | 'unique'> {
  try {
    return await write()
  } catch (error) {
    if (isUniqueConstraintError(error)) return 'unique'
    throw new Error('@kit/slack: installation write failed')
  }
}
