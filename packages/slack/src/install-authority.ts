import { baMember, baOrganization, baSession, baUser } from '@kit/auth/schema'
import { and, type Column, eq, exists, gt, gte, inArray, type SQL, sql } from 'drizzle-orm'
import type { SlackDb } from './store'
import type { SlackSessionActor } from './types'

function sameId(column: Column, value: Column | string): SQL {
  // Use the Kit's binary identifier comparison, with an indexable conjunct.
  return sql`(${column} COLLATE BINARY = ${value} AND +${column} COLLATE BINARY = +${value})`
}

/** The database clock when the statement runs, in Unix milliseconds. */
export const databaseNow = sql`cast(unixepoch('subsecond') * 1000 as integer)`

/** Current session of an enabled User who is a member of the active Organization. */
export function memberAuthority(db: SlackDb, actor: SlackSessionActor, role?: SQL): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(baSession)
      .innerJoin(baUser, sameId(baUser.id, baSession.userId))
      .innerJoin(baMember, sameId(baMember.userId, baUser.id))
      .innerJoin(baOrganization, sameId(baOrganization.id, baMember.organizationId))
      .where(
        and(
          sameId(baSession.id, actor.sessionId),
          sameId(baSession.userId, actor.userId),
          eq(baSession.credentialGeneration, baUser.credentialGeneration),
          gte(baSession.credentialGeneration, 0),
          sql`typeof(${baSession.credentialGeneration}) = 'integer'`,
          sql`typeof(${baSession.expiresAt}) = 'integer'`,
          gt(baSession.expiresAt, databaseNow),
          eq(baUser.disabled, false),
          sameId(baMember.organizationId, actor.orgId),
          eq(sql`${baOrganization.status} COLLATE BINARY`, 'active'),
          role,
        ),
      ),
  )
}

/** A write predicate, never a request snapshot or a separate permission check. */
export function installerAuthority(db: SlackDb, actor: SlackSessionActor): SQL {
  return memberAuthority(
    db,
    actor,
    inArray(sql`${baMember.role} COLLATE BINARY`, ['owner', 'admin']),
  )
}

/** Classify a no-op immediately after the guarded write, in the same D1 batch. */
export function authorityRefusal(db: SlackDb, authority: SQL) {
  return db
    .select({ refused: sql`1` })
    .from(sql`(SELECT 1)`)
    .where(sql`changes() = 0 AND NOT ${authority}`)
}
