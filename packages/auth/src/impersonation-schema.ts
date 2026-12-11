import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

// Reference table identities without importing the composing Better Auth module.
const session = sqliteTable('session', { id: text('id').primaryKey() })
const user = sqliteTable('user', { id: text('id').primaryKey() })
const organization = sqliteTable('organization', { id: text('id').primaryKey() })

export const impersonationRolePermissions = sqliteTable(
  'impersonation_role_permissions',
  {
    role: text('role', { enum: ['staff', 'super_admin'] })
      .primaryKey()
      .notNull(),
    read: integer('read', { mode: 'boolean' }).notNull().default(false),
    write: integer('write', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    check('impersonation_role_permissions_role_check', sql`${t.role} in ('staff', 'super_admin')`),
  ],
)

export const impersonationSessions = sqliteTable(
  'impersonation_sessions',
  {
    id: text('id').primaryKey().notNull(),
    sessionId: text('session_id')
      .notNull()
      .unique()
      .references(() => session.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    subjectUserId: text('subject_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    mode: text('mode', { enum: ['read', 'write'] }).notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    check('impersonation_sessions_mode_check', sql`${t.mode} in ('read', 'write')`),
    check(
      'impersonation_sessions_distinct_users_check',
      sql`${t.actorUserId} <> ${t.subjectUserId}`,
    ),
  ],
)

export const impersonationDrizzleSchema = { impersonationRolePermissions, impersonationSessions }

export const organizationRepresentationApps = sqliteTable(
  'organization_representation_apps',
  {
    id: text('id').primaryKey().notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
    inactivityMs: integer('inactivity_ms').notNull().default(3600000),
  },
  (t) => [
    check('organization_representation_apps_enabled_check', sql`${t.enabled} in (0, 1)`),
    check(
      'organization_representation_apps_inactivity_check',
      sql`typeof(${t.inactivityMs}) = 'integer' and ${t.inactivityMs} between 1 and 9007199254740991`,
    ),
  ],
)

export const organizationRepresentationConfirmations = sqliteTable(
  'organization_representation_confirmations',
  {
    id: text('id').primaryKey().notNull(),
    appId: text('app_id').notNull(),
    sessionId: text('session_id')
      .notNull()
      .references(() => session.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').notNull(),
    subjectUserId: text('subject_user_id').notNull(),
    organizationId: text('organization_id').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('organization_representation_confirmations_app_session_idx').on(
      t.appId,
      t.sessionId,
    ),
  ],
)

export const organizationRepresentationSessions = sqliteTable(
  'organization_representation_sessions',
  {
    id: text('id').primaryKey().notNull(),
    sessionId: text('session_id')
      .notNull()
      .unique()
      .references(() => session.id, { onDelete: 'cascade' }),
    appId: text('app_id').notNull(),
    actorUserId: text('actor_user_id').notNull(),
    subjectUserId: text('subject_user_id').notNull(),
    organizationId: text('organization_id').notNull(),
    actorMemberId: text('actor_member_id').notNull(),
    subjectMemberId: text('subject_member_id').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    inactivityMs: integer('inactivity_ms').notNull(),
    endedReason: text('ended_reason', { enum: ['revoked', 'expired'] }),
  },
  (t) => [
    index('organization_representation_sessions_app_idx')
      .on(t.appId)
      .where(sql`${t.endedReason} is null`),
    index('organization_representation_sessions_org_idx')
      .on(t.organizationId)
      .where(sql`${t.endedReason} is null`),
    index('organization_representation_sessions_actor_idx')
      .on(t.actorUserId)
      .where(sql`${t.endedReason} is null`),
    index('organization_representation_sessions_subject_idx')
      .on(t.subjectUserId)
      .where(sql`${t.endedReason} is null`),
    index('organization_representation_sessions_actor_member_idx')
      .on(t.actorMemberId)
      .where(sql`${t.endedReason} is null`),
    index('organization_representation_sessions_subject_member_idx')
      .on(t.subjectMemberId)
      .where(sql`${t.endedReason} is null`),
    check(
      'organization_representation_sessions_inactivity_check',
      sql`typeof(${t.inactivityMs}) = 'integer' and ${t.inactivityMs} between 1 and 9007199254740991`,
    ),
    check(
      'organization_representation_sessions_reason_check',
      sql`${t.endedReason} in ('revoked', 'expired')`,
    ),
    check(
      'organization_representation_sessions_distinct_users_check',
      sql`${t.actorUserId} <> ${t.subjectUserId}`,
    ),
  ],
)

export const organizationRepresentationJournal = sqliteTable(
  'organization_representation_journal',
  {
    delegationId: text('delegation_id').primaryKey().notNull(),
    subjectUserId: text('subject_user_id').notNull(),
    actorUserId: text('actor_user_id').notNull(),
    actorName: text('actor_name').notNull(),
    startedAt: integer('started_at').notNull(),
  },
  (t) => [index('organization_representation_journal_subject_idx').on(t.subjectUserId)],
)

export const organizationRepresentationDrizzleSchema = {
  organizationRepresentationApps,
  organizationRepresentationConfirmations,
  organizationRepresentationSessions,
  organizationRepresentationJournal,
}
