/** Drizzle declarations of the opt-in `instructions` set (ADR-0032 D9), composed by the App. */
import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core'

/** Module `instruction_history`: immutable revisions per Organization and Automation. */
export const kitInstructionRevisions = sqliteTable(
  'kit_instruction_revisions',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    automationKey: text('automation_key').notNull(),
    sequence: integer('sequence').notNull(),
    parentId: text('parent_id'),
    content: text('content').notNull(),
    origin: text('origin', { enum: ['edit', 'default-copy'] }).notNull(),
    defaultVersion: text('default_version'),
    actorId: text('actor_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    unique().on(table.orgId, table.automationKey, table.sequence),
    unique().on(table.orgId, table.automationKey, table.id),
    foreignKey({
      columns: [table.orgId, table.automationKey, table.parentId],
      foreignColumns: [table.orgId, table.automationKey, table.id],
    }),
  ],
)

const revisionScope = [
  kitInstructionRevisions.orgId,
  kitInstructionRevisions.automationKey,
  kitInstructionRevisions.id,
] as const

/**
 * Module `instruction_trials`: one row per reserved trial, the Organization's daily charge. A row
 * starts unfinished and records its outcome once; it holds no content and is never deleted.
 */
export const kitInstructionTrials = sqliteTable(
  'kit_instruction_trials',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    automationKey: text('automation_key').notNull(),
    revisionId: text('revision_id').notNull(),
    actorId: text('actor_id').notNull(),
    /** `YYYY-MM-DD`, the UTC day of the reservation. */
    day: text('day').notNull(),
    reservedAt: integer('reserved_at').notNull(),
    profile: text('profile').notNull(),
    maxAttempts: integer('max_attempts').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    totalTokens: integer('total_tokens').notNull(),
    outcome: text('outcome', { enum: ['succeeded', 'failed'] }),
    failure: text('failure', {
      enum: [
        'inference-failed',
        'budget-refused',
        'output-invalid',
        'validator-error',
        'ceiling-exceeded',
      ],
    }),
    attempts: integer('attempts'),
    tokens: integer('tokens'),
    finishedAt: integer('finished_at'),
  },
  (table) => [
    index('kit_instruction_trials_org_day').on(table.orgId, table.day),
    index('kit_instruction_trials_scope').on(
      table.orgId,
      table.automationKey,
      table.reservedAt,
      table.id,
    ),
    index('kit_instruction_trials_revision').on(
      table.orgId,
      table.automationKey,
      table.revisionId,
      table.reservedAt,
      table.id,
    ),
    foreignKey({
      columns: [table.orgId, table.automationKey, table.revisionId],
      foreignColumns: [...revisionScope],
    }),
  ],
)

/**
 * Module `instruction_selection`: the Active revision per Organization and Automation, under a
 * version that only grows. A row appears with the first activation and is never deleted.
 */
export const kitInstructionSelections = sqliteTable(
  'kit_instruction_selections',
  {
    orgId: text('org_id').notNull(),
    automationKey: text('automation_key').notNull(),
    revisionId: text('revision_id').notNull(),
    version: integer('version').notNull(),
    actorId: text('actor_id').notNull(),
    activatedAt: integer('activated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.automationKey] }),
    foreignKey({
      columns: [table.orgId, table.automationKey, table.revisionId],
      foreignColumns: [...revisionScope],
    }),
  ],
)

/** Module `instruction_selection`: one immutable row per Product default version a scope pinned. */
export const kitInstructionDefaults = sqliteTable(
  'kit_instruction_defaults',
  {
    orgId: text('org_id').notNull(),
    automationKey: text('automation_key').notNull(),
    version: text('version').notNull(),
    content: text('content').notNull(),
    recordedAt: integer('recorded_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.automationKey, table.version] })],
)

/** Module `instruction_selection`: one immutable pin per admission key in the scope. */
export const kitInstructionPins = sqliteTable(
  'kit_instruction_pins',
  {
    orgId: text('org_id').notNull(),
    automationKey: text('automation_key').notNull(),
    admissionKey: text('admission_key').notNull(),
    source: text('source', { enum: ['revision', 'default'] }).notNull(),
    revisionId: text('revision_id'),
    defaultVersion: text('default_version'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.automationKey, table.admissionKey] }),
    foreignKey({
      columns: [table.orgId, table.automationKey, table.revisionId],
      foreignColumns: [...revisionScope],
    }),
    foreignKey({
      columns: [table.orgId, table.automationKey, table.defaultVersion],
      foreignColumns: [
        kitInstructionDefaults.orgId,
        kitInstructionDefaults.automationKey,
        kitInstructionDefaults.version,
      ],
    }),
  ],
)

export const instructionsDrizzleSchema = {
  kitInstructionRevisions,
  kitInstructionTrials,
  kitInstructionSelections,
  kitInstructionDefaults,
  kitInstructionPins,
}
