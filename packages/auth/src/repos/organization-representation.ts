import { and, isNull, type SQL, sql } from 'drizzle-orm'
import {
  organizationRepresentationApps as apps,
  organizationRepresentationConfirmations as confirmations,
  impersonationSessions,
  organizationRepresentationJournal as journal,
  organizationRepresentationSessions as sessions,
} from '../impersonation-schema'
import { auditEvents } from '../tenancy-schema'
import type { KitRepoDb } from './db-type'
import type { ImpersonationRequestContext, ImpersonationSession } from './impersonation'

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

// Both discovery and start use the same live membership and session predicate.
function eligibleSubject(appId: string, actorUserId: string): SQL {
  return sql`${same(sql`app.id`, sql`${appId}`)} and app.enabled = 1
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
    )`
}

/** Discover eligible subjects without granting authority to start a representation. */
export async function listOrganizationRepresentationSubjects(
  db: KitRepoDb,
  { appId, sessionId, actorUserId, organizationId }: Omit<StartBinding, 'subjectUserId'>,
): Promise<{ id: string; name: string }[]> {
  return db.all<{ id: string; name: string }>(sql`
    select subject.id, subject.name
    from organization_representation_apps as app
    join session as s on ${same(sql`s.id`, sql`${sessionId}`)}
    join user as actor on ${same(sql`actor.id`, sql`s.user_id`)}
    join organization as org on ${same(sql`org.id`, sql`${organizationId}`)}
    join member as am on ${same(sql`am.organization_id`, sql`org.id`)}
      and ${same(sql`am.user_id`, sql`actor.id`)}
    join member as sm on ${same(sql`sm.organization_id`, sql`org.id`)}
    join user as subject on ${same(sql`subject.id`, sql`sm.user_id`)}
    where ${eligibleSubject(appId, actorUserId)}
    order by subject.name collate binary, subject.id collate binary
  `)
}

/** Server configuration, never a request flag. A missing row is disabled. */
export async function setOrganizationRepresentationApp(
  db: KitRepoDb,
  appId: string,
  { enabled, inactivityMs }: { enabled: boolean; inactivityMs?: number },
): Promise<void> {
  await db
    .insert(apps)
    .values({ id: appId, enabled, inactivityMs })
    .onConflictDoUpdate({
      target: apps.id,
      set: { enabled, inactivityMs },
    })
    .run()
}

/** Issue a single pending confirmation for a live personal session, without exposing profiles. */
export async function confirmOrganizationRepresentation(
  db: KitRepoDb,
  { appId, sessionId, actorUserId, subjectUserId, organizationId }: StartBinding,
): Promise<string | null> {
  const id = crypto.randomUUID()
  const rows = await db
    .insert(confirmations)
    .select(sql`
    select ${id}, app.id, s.id, actor.id, ${subjectUserId}, ${organizationId}, ${now} + 300000
    from organization_representation_apps as app
    join session as s on ${same(sql`s.id`, sql`${sessionId}`)}
    join user as actor on ${same(sql`actor.id`, sql`s.user_id`)}
    where ${same(sql`app.id`, sql`${appId}`)} and app.enabled = 1
      and ${same(sql`actor.id`, sql`${actorUserId}`)} and ${validSession}
      and not exists (select 1 from ${sessions} where ${same(sql`${sessions.sessionId}`, sql`s.id`)})
      and not exists (select 1 from ${impersonationSessions}
        where ${same(sql`${impersonationSessions.sessionId}`, sql`s.id`)})
  `)
    .onConflictDoUpdate({
      target: [confirmations.appId, confirmations.sessionId],
      set: { id, actorUserId, subjectUserId, organizationId, expiresAt: sql`${now} + 300000` },
    })
    .returning({ id: confirmations.id })
  return rows[0]?.id ?? null
}

/** Start only from a matching, unexpired confirmation and live eligibility. */
export async function startOrganizationRepresentation(
  db: KitRepoDb,
  {
    appId,
    sessionId,
    actorUserId,
    subjectUserId,
    organizationId,
    confirmationId,
  }: StartBinding & { confirmationId: string },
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
      join organization_representation_confirmations as confirmation
        on ${same(sql`confirmation.id`, sql`${confirmationId}`)}
        and ${same(sql`confirmation.app_id`, sql`app.id`)}
        and ${same(sql`confirmation.session_id`, sql`s.id`)}
        and ${same(sql`confirmation.actor_user_id`, sql`${actorUserId}`)}
        and ${same(sql`confirmation.subject_user_id`, sql`${subjectUserId}`)}
        and ${same(sql`confirmation.organization_id`, sql`${organizationId}`)}
        and typeof(confirmation.expires_at) = 'integer' and confirmation.expires_at > ${now}
      join user as actor on ${same(sql`actor.id`, sql`s.user_id`)}
      join user as subject on ${same(sql`subject.id`, sql`${subjectUserId}`)}
      join organization as org on ${same(sql`org.id`, sql`${organizationId}`)}
      join member as am on ${same(sql`am.organization_id`, sql`org.id`)}
        and ${same(sql`am.user_id`, sql`actor.id`)}
      join member as sm on ${same(sql`sm.organization_id`, sql`org.id`)}
        and ${same(sql`sm.user_id`, sql`subject.id`)}
      where ${eligibleSubject(appId, actorUserId)}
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
  const consume = db
    .delete(confirmations)
    .where(
      and(
        same(sql`${confirmations.id}`, sql`${confirmationId}`),
        sql`exists (select 1 from ${sessions} where ${same(sql`${sessions.id}`, sql`${id}`)})`,
      ),
    )
  const [started] = await db.batch([start, trace, notice, consume])
  return started[0] ?? null
}

function attachment({ appId, sessionId, expectedId }: AttachedKey) {
  return and(
    same(sql`${sessions.appId}`, sql`${appId}`),
    same(sql`${sessions.sessionId}`, sql`${sessionId}`),
    same(sql`${sessions.id}`, sql`${expectedId}`),
  )
}

const timedOut = sql`typeof(${sessions.expiresAt}) <> 'integer' or ${sessions.expiresAt} <= ${now}`
const live = sql`exists (
  select 1 from session as s join user as actor on ${same(sql`actor.id`, sql`s.user_id`)}
  where ${same(sql`s.id`, sql`${sessions.sessionId}`)}
    and ${same(sql`actor.id`, sql`${sessions.actorUserId}`)} and ${validSession}
  ) and exists (
    select 1 from ${apps} where ${same(sql`${apps.id}`, sql`${sessions.appId}`)} and ${apps.enabled} = 1
  ) and exists (
    select 1 from user as subject
    join organization as org on ${same(sql`org.id`, sql`${sessions.organizationId}`)}
    join member as am on ${same(sql`am.id`, sql`${sessions.actorMemberId}`)}
      and ${same(sql`am.organization_id`, sql`org.id`)}
      and ${same(sql`am.user_id`, sql`${sessions.actorUserId}`)}
    join member as sm on ${same(sql`sm.id`, sql`${sessions.subjectMemberId}`)}
      and ${same(sql`sm.organization_id`, sql`org.id`)}
      and ${same(sql`sm.user_id`, sql`subject.id`)}
    where ${same(sql`subject.id`, sql`${sessions.subjectUserId}`)}
      and subject.disabled = 0 and org.status collate binary = 'active'
      and am.role collate binary in ('owner', 'admin')
      and sm.role collate binary not in ('owner', 'admin')
      and ${sessions.actorUserId} collate binary <> subject.id
      and not exists (select 1 from user_platform_roles as role
        where ${same(sql`role.user_id`, sql`subject.id`)})
  )`
const ended = sql`${timedOut} or not (${live})`
const terminalReason = sql`case when ${timedOut} then 'expired' else 'revoked' end`

/** Establish that the exact attachment is terminal, preserving any earlier terminal reason. */
export async function expireOrganizationRepresentation(
  db: KitRepoDb,
  key: AttachedKey,
): Promise<boolean> {
  const rows = await db
    .update(sessions)
    .set({ endedReason: sql`coalesce(${sessions.endedReason}, ${terminalReason})` })
    .where(and(attachment(key), sql`(${sessions.endedReason} is not null or ${ended})`))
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

/** Attribute an attempt only while the exact attachment remains eligible and unexpired. */
export async function recordOrganizationRepresentationRequest(
  db: KitRepoDb,
  row: ImpersonationSession & { appId: string },
  context: ImpersonationRequestContext,
): Promise<boolean> {
  const path = context.path.split(/[?#]/, 1)[0] ?? ''
  const metadata = JSON.stringify({
    delegationId: row.id,
    sessionId: row.sessionId,
    appId: row.appId,
    actorUserId: row.actorUserId,
    subjectUserId: row.subjectUserId,
    organizationId: row.organizationId,
    mode: 'read',
    requestId: context.requestId,
    method: context.method,
    path,
  })
  const inserted = await db
    .insert(auditEvents)
    .select(sql`
    select ${crypto.randomUUID()}, ${now}, ${sessions.actorUserId},
      'impersonation.request.attempt', 'impersonation_session', ${sessions.id},
      ${sessions.organizationId}, ${context.ip ?? null}, ${metadata}
    from ${sessions}
    where ${attachment({ appId: row.appId, sessionId: row.sessionId, expectedId: row.id })}
      and ${same(sql`${sessions.actorUserId}`, sql`${row.actorUserId}`)}
      and ${same(sql`${sessions.subjectUserId}`, sql`${row.subjectUserId}`)}
      and ${same(sql`${sessions.organizationId}`, sql`${row.organizationId}`)}
      and ${row.mode} = 'read' and ${sessions.endedReason} is null
      and not (${timedOut}) and (${live})
  `)
    .returning({ id: auditEvents.id })
  return inserted.length === 1
}

/** Return is compare-and-delete, including for ended rows, without a dependency on audit. */
export async function stopOrganizationRepresentation(
  db: KitRepoDb,
  key: AttachedKey,
): Promise<boolean> {
  const rows = await db.delete(sessions).where(attachment(key)).returning({ id: sessions.id })
  return rows.length === 1
}
