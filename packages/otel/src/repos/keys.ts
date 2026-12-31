import { baOrganization } from '@kit/auth/schema'
import { AppError } from '@kit/core'
import { createDb, type KitD1Database } from '@kit/db'
import { and, desc, eq, isNull, lte, or, type SQL, sql } from 'drizzle-orm'
import { otelDrizzleSchema, otelIngestKeys, otelOrgSettings } from '../drizzle-schema'
import {
  generateOtelIngestKey,
  hashOtelIngestKey,
  hasOtelIngestKeyFormat,
  otelIngestKeyPrefix,
  verifyOtelIngestKey,
} from '../keys'
import { cleanBoundedString } from '../privacy/stored-text'
import {
  type AuthenticatedIngestKey,
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  type OtelOrgSettings,
} from '../types'
import { runBatch } from './d1-batch'
import type { CreatedOtelIngestKey, OtelIngestKeyRecord } from './rows'

const LAST_USED_THROTTLE_MS = 60_000

export function assertOrgId(orgId: string): string {
  const cleaned = orgId.trim()
  if (!cleaned || cleaned.includes('\0') || cleaned.length > 256) {
    throw AppError.validation('Invalid organization id')
  }
  return cleaned
}

const keyRecordColumns = {
  id: otelIngestKeys.id,
  orgId: otelIngestKeys.orgId,
  name: otelIngestKeys.name,
  keyPrefix: otelIngestKeys.keyPrefix,
  createdByUserId: otelIngestKeys.createdByUserId,
  createdAt: otelIngestKeys.createdAt,
  lastUsedAt: otelIngestKeys.lastUsedAt,
  revokedAt: otelIngestKeys.revokedAt,
}

export interface CreateOtelIngestKeyInput {
  orgId: string
  name: string
  createdByUserId?: string | null
  nowMs?: number
}

/** Issue a new write-only `otlp_` ingest key for an Organization; plaintext is returned once. */
export async function createOtelIngestKey(
  d1: KitD1Database,
  input: CreateOtelIngestKeyInput,
): Promise<CreatedOtelIngestKey> {
  const orgId = assertOrgId(input.orgId)
  const name = cleanBoundedString(input.name.trim(), 128)
  if (!name) throw AppError.validation('Ingest key name is required')

  const plaintextKey = generateOtelIngestKey()
  const key: OtelIngestKeyRecord = {
    id: `key_${crypto.randomUUID()}`,
    orgId,
    name,
    keyPrefix: otelIngestKeyPrefix(plaintextKey),
    createdByUserId: input.createdByUserId?.trim() || null,
    createdAt: Math.trunc(input.nowMs ?? Date.now()),
    lastUsedAt: null,
    revokedAt: null,
  }
  const keyHash = await hashOtelIngestKey(plaintextKey)
  await createDb(d1, otelDrizzleSchema)
    .insert(otelIngestKeys)
    .values({ ...key, keyHash })
  return { key, plaintextKey }
}

/** List all ingest keys belonging to one Organization (hashes are never selected or returned). */
export async function listOtelIngestKeys(
  d1: KitD1Database,
  orgIdInput: string,
): Promise<OtelIngestKeyRecord[]> {
  const orgId = assertOrgId(orgIdInput)
  return createDb(d1, otelDrizzleSchema)
    .select(keyRecordColumns)
    .from(otelIngestKeys)
    .where(eq(otelIngestKeys.orgId, orgId))
    .orderBy(desc(otelIngestKeys.createdAt))
}

/** Revoke an active ingest key scoped strictly to its Organization. Returns true if revoked. */
export async function revokeOtelIngestKey(
  d1: KitD1Database,
  input: { orgId: string; keyId: string; nowMs?: number },
): Promise<boolean> {
  const orgId = assertOrgId(input.orgId)
  const keyId = input.keyId.trim()
  if (!keyId) throw AppError.validation('Ingest key id is required')
  const updated = await createDb(d1, otelDrizzleSchema)
    .update(otelIngestKeys)
    .set({ revokedAt: Math.trunc(input.nowMs ?? Date.now()) })
    .where(
      and(
        eq(otelIngestKeys.id, keyId),
        eq(otelIngestKeys.orgId, orgId),
        isNull(otelIngestKeys.revokedAt),
      ),
    )
    .returning({ id: otelIngestKeys.id })
  return updated.length > 0
}

export interface MatchedOtelIngestKey extends AuthenticatedIngestKey {
  lastUsedAt: number | null
}

/** Verify an active Organization's `otlp_` credential without writing key usage. */
export async function findOtelIngestKey(
  d1: KitD1Database,
  plaintextKey: string,
): Promise<MatchedOtelIngestKey | null> {
  if (!hasOtelIngestKeyFormat(plaintextKey)) return null
  const candidates = await createDb(d1, otelDrizzleSchema)
    .select({
      id: otelIngestKeys.id,
      orgId: otelIngestKeys.orgId,
      keyHash: otelIngestKeys.keyHash,
      lastUsedAt: otelIngestKeys.lastUsedAt,
    })
    .from(otelIngestKeys)
    .innerJoin(baOrganization, eq(baOrganization.id, otelIngestKeys.orgId))
    .where(
      and(
        eq(otelIngestKeys.keyPrefix, otelIngestKeyPrefix(plaintextKey)),
        isNull(otelIngestKeys.revokedAt),
        eq(baOrganization.status, 'active'),
      ),
    )

  for (const row of candidates) {
    if (await verifyOtelIngestKey(plaintextKey, row.keyHash)) {
      return { keyId: row.id, orgId: row.orgId, lastUsedAt: row.lastUsedAt }
    }
  }
  return null
}

/**
 * The throttled `last_used_at` update for a matched key, or null inside the throttle window.
 * `guard` adds a predicate, such as the write admission a batch shares.
 */
export function otelIngestKeyUsageStatement(
  key: MatchedOtelIngestKey,
  nowMs: number,
  guard?: SQL,
): SQL | null {
  const ts = Math.trunc(nowMs)
  if (key.lastUsedAt !== null && ts - key.lastUsedAt < LAST_USED_THROTTLE_MS) return null
  // The predicate re-checks the throttle so concurrent requests write at most once per window.
  const where = and(
    eq(otelIngestKeys.id, key.keyId),
    eq(otelIngestKeys.orgId, key.orgId),
    isNull(otelIngestKeys.revokedAt),
    or(
      isNull(otelIngestKeys.lastUsedAt),
      lte(otelIngestKeys.lastUsedAt, ts - LAST_USED_THROTTLE_MS),
    ),
    guard,
  )
  return sql`UPDATE ${otelIngestKeys} SET ${sql.identifier(otelIngestKeys.lastUsedAt.name)} = ${ts} WHERE ${where}`
}

export async function recordOtelIngestKeyUsage(
  d1: KitD1Database,
  key: MatchedOtelIngestKey,
  nowMs: number,
): Promise<void> {
  const statement = otelIngestKeyUsageStatement(key, nowMs)
  if (statement) await runBatch(d1, [statement])
}

/** Verify an active Organization's `otlp_` credential and record its use. */
export async function authenticateOtelIngestKey(
  d1: KitD1Database,
  plaintextKey: string,
  nowMs = Date.now(),
): Promise<AuthenticatedIngestKey | null> {
  const key = await findOtelIngestKey(d1, plaintextKey)
  if (!key) return null
  await recordOtelIngestKeyUsage(d1, key, nowMs)
  return { keyId: key.keyId, orgId: key.orgId }
}

function toSettings(row: typeof otelOrgSettings.$inferSelect): OtelOrgSettings {
  return {
    orgId: row.orgId,
    captureContent: row.captureContent === 1,
    retentionDays: row.retentionDays,
    updatedAt: row.updatedAt,
  }
}

/** Read an Organization's telemetry privacy and retention settings (defaults when unconfigured). */
export async function getOtelOrgSettings(
  d1: KitD1Database,
  orgIdInput: string,
): Promise<OtelOrgSettings> {
  const orgId = assertOrgId(orgIdInput)
  const [row] = await createDb(d1, otelDrizzleSchema)
    .select()
    .from(otelOrgSettings)
    .where(eq(otelOrgSettings.orgId, orgId))
    .limit(1)
  return row
    ? toSettings(row)
    : { orgId, captureContent: false, retentionDays: DEFAULT_RETENTION_DAYS, updatedAt: 0 }
}

export interface UpsertOtelOrgSettingsInput {
  orgId: string
  captureContent?: boolean
  retentionDays?: number
  nowMs?: number
}

/**
 * Update privacy or retention settings for one Organization in a single statement. Omitted
 * fields keep their stored value at write time, so concurrent partial updates never undo each other.
 */
export async function upsertOtelOrgSettings(
  d1: KitD1Database,
  input: UpsertOtelOrgSettingsInput,
): Promise<OtelOrgSettings> {
  const orgId = assertOrgId(input.orgId)
  const { captureContent, retentionDays } = input
  if (
    retentionDays !== undefined &&
    !(
      Number.isInteger(retentionDays) &&
      retentionDays >= MIN_RETENTION_DAYS &&
      retentionDays <= MAX_RETENTION_DAYS
    )
  ) {
    throw AppError.validation(
      `retentionDays must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}`,
    )
  }

  const changes = {
    updatedAt: Math.trunc(input.nowMs ?? Date.now()),
    ...(captureContent !== undefined && { captureContent: captureContent ? 1 : 0 }),
    ...(retentionDays !== undefined && { retentionDays }),
  }
  const [row] = await createDb(d1, otelDrizzleSchema)
    .insert(otelOrgSettings)
    .values({ orgId, captureContent: 0, retentionDays: DEFAULT_RETENTION_DAYS, ...changes })
    .onConflictDoUpdate({ target: otelOrgSettings.orgId, set: changes })
    .returning()
  if (!row) throw new Error('Telemetry settings upsert returned no row')
  return toSettings(row)
}
