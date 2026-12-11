import { and, isNull, type SQL, sql } from 'drizzle-orm'
import { impersonationSessions } from '../impersonation-schema'
import {
  organizationRepresentationApps as apps,
  organizationRepresentationJournal as journal,
  organizationRepresentationSessions as sessions,
} from '../organization-representation-schema'
import { auditEvents } from '../tenancy-schema'
import type { KitRepoDb } from './db-type'

export type OrganizationRepresentation = typeof sessions.$inferSelect

type StartBinding = Pick<
  OrganizationRepresentation,
  'appId' | 'sessionId' | 'actorUserId' | 'subjectUserId' | 'organizationId'
>
type AttachedKey = Pick<OrganizationRepresentation, 'appId' | 'sessionId'> & { expectedId: string }

const now = sql`cast(round(unixepoch('subsec') * 1000) as integer)`

// Keep the indexable comparison without allowing affinity or a column collation to identify a row.
function same(left: SQL, right: SQL): SQL {
  return sql`(${left} collate binary = ${right}
    and typeof(${left}) = 'text' and typeof(${right}) = 'text'
    and +${left} collate binary = +${right})`
}

const validSession = sql`typeof(s.expires_at) = 'integer' and s.expires_at > ${now}
  and typeof(s.credential_generation) = 'integer'
  and s.credential_generation >= 0
  and s.credential_generation = actor.credential_generation
  and actor.disabled = 0`

/** Server configuration, never a request flag. A missing row is disabled. */
export async function setOrganizationRepresentationApp(
  db: KitRepoDb,
  appId: string,
  { enabled, inactivityMs }: { enabled: boolean; inactivityMs?: number },
): Promise<void> {
  await db.insert(apps).values({ id: appId, enabled, inactivityMs }).onConflictDoUpdate({
    target: apps.id,
    set: { enabled, inactivityMs },
  })
}

/** The trusted caller verifies the personal session and its matching actor confirmation first. */
export async function startOrganizationRepresentation(
  db: KitRepoDb,
  { appId, sessionId, actorUserId, subjectUserId, organizationId }: StartBinding,
  audit: { requestId?: string; ip?: string } = {},
): Promise<OrganizationRepresentation | null> {
  const id = crypto.randomUUID()
  const start = db
    .insert(sessions)
    .select(sql`
      select ${id}, s.id, app.id, actor.id, subject.id, org.id,
        am.id, sm.id, ${now}, ${now} + app.inactivity_ms, app.inactivity_ms, null
      from organization_representation_apps as app
      join session as s on ${same(sql`s.id`, sql`${sessionId}`)}
      join user as actor on ${same(sql`actor.id`, sql`s.user_id`)}
      join user as subject on ${same(sql`subject.id`, sql`${subjectUserId}`)}
      join organization as org on ${same(sql`org.id`, sql`${organizationId}`)}
      join member as am on ${same(sql`am.organization_id`, sql`org.id`)}
        and ${same(sql`am.user_id`, sql`actor.id`)}
      join member as sm on ${same(sql`sm.organization_id`, sql`org.id`)}
        and ${same(sql`sm.user_id`, sql`subject.id`)}
      where ${same(sql`app.id`, sql`${appId}`)} and app.enabled = 1
        and ${same(sql`actor.id`, sql`${actorUserId}`)} and actor.id collate binary <> subject.id
        and ${validSession} and subject.disabled = 0 and org.status collate binary = 'active'
        and am.role collate binary in ('owner', 'admin')
        and sm.role collate binary not in ('owner', 'admin')
        and not exists (
          select 1 from user_platform_roles as role where ${same(sql`role.user_id`, sql`subject.id`)}
        )
        and not exists (
          select 1 from ${sessions} where ${same(sql`${sessions.sessionId}`, sql`s.id`)}
        )
        and not exists (
          select 1 from ${impersonationSessions}
          where ${same(sql`${impersonationSessions.sessionId}`, sql`s.id`)}
        )
    `)
    .returning()

  // The new ID is server-generated. Neither dependent insert selects an already attached row.
  const trace = db.insert(auditEvents).select(sql`
    select ${crypto.randomUUID()}, created_at, actor_user_id, 'organization_representation.started',
      'user', subject_user_id, organization_id, ${audit.ip ?? null},
      ${JSON.stringify({ delegationId: id, appId, mode: 'read', requestId: audit.requestId })}
    from ${sessions} where id = ${id}
  `)
  const notice = db.insert(journal).select(sql`
    select r.id, r.subject_user_id, r.actor_user_id, actor.name, r.created_at
    from ${sessions} as r join user as actor on ${same(sql`actor.id`, sql`r.actor_user_id`)}
    where r.id = ${id}
  `)
  const [started] = await db.batch([start, trace, notice])
  return started[0] ?? null
}

function attachment({ appId, sessionId, expectedId }: AttachedKey) {
  return and(
    same(sql`${sessions.appId}`, sql`${appId}`),
    same(sql`${sessions.sessionId}`, sql`${sessionId}`),
    same(sql`${sessions.id}`, sql`${expectedId}`),
  )
}

const timedOut = sql`${sessions.expiresAt} <= ${now}`
const live = sql`exists (
  select 1 from session as s join user as actor on ${same(sql`actor.id`, sql`s.user_id`)}
  where ${same(sql`s.id`, sql`${sessions.sessionId}`)}
    and ${same(sql`actor.id`, sql`${sessions.actorUserId}`)} and ${validSession}
  ) and exists (
    select 1 from ${apps} where ${same(sql`${apps.id}`, sql`${sessions.appId}`)} and ${apps.enabled} = 1
  )`
const ended = sql`${timedOut} or not (${live})`
const terminalReason = sql`case when ${timedOut} then 'expired' else 'revoked' end`

/** Persist a time-based end without clearing the attachment needed for explicit return. */
export async function expireOrganizationRepresentation(
  db: KitRepoDb,
  key: AttachedKey,
): Promise<boolean> {
  const rows = await db
    .update(sessions)
    .set({ endedReason: terminalReason })
    .where(and(attachment(key), isNull(sessions.endedReason), sql`(${ended})`))
    .returning({ id: sessions.id })
  return rows.length === 1
}

/** Call only after admitting a read directly triggered by an intentional actor interaction. */
export async function renewOrganizationRepresentation(
  db: KitRepoDb,
  key: AttachedKey,
): Promise<boolean> {
  const [row] = await db
    .update(sessions)
    .set({
      endedReason: sql`case when ${ended} then ${terminalReason} end`,
      expiresAt: sql`case when ${ended} then ${sessions.expiresAt}
        else max(${sessions.expiresAt}, ${now} + ${sessions.inactivityMs}) end`,
    })
    .where(and(attachment(key), isNull(sessions.endedReason)))
    .returning({ endedReason: sessions.endedReason })
  return row?.endedReason === null
}

/** Return is compare-and-delete, including for ended rows, without a dependency on audit. */
export async function stopOrganizationRepresentation(
  db: KitRepoDb,
  key: AttachedKey,
): Promise<boolean> {
  const rows = await db.delete(sessions).where(attachment(key)).returning({ id: sessions.id })
  return rows.length === 1
}
