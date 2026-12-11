import { AppError } from '@kit/core'
import { createDb, type KitD1Database } from '@kit/db'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { otelDrizzleSchema, otelIngestKeys, otelOrgSettings } from '../drizzle-schema'
import {
  generateOtelIngestKey,
  hashOtelIngestKey,
  hasOtelIngestKeyFormat,
  otelIngestKeyPrefix,
  verifyOtelIngestKey,
} from '../keys'
import { cleanBoundedString } from '../sanitize'
import {
  type AuthenticatedIngestKey,
  type CreatedOtelIngestKey,
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  type OtelIngestKeyRecord,
  type OtelOrgSettings,
} from '../types'

const LAST_USED_THROTTLE_MS = 60_000

function assertOrgId(orgId: string): string {
  const cleaned = orgId.trim()
  if (!cleaned || cleaned.includes('\0') || cleaned.length > 256) {
    throw AppError.validation('Invalid organization id')
  }
  return cleaned
}

function toKeyRecord(row: {
  id: string
  orgId: string
  name: string
  keyPrefix: string
  createdByUserId: string | null
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
}): OtelIngestKeyRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    name: row.name,
    keyPrefix: row.keyPrefix,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
  }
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

  const nowMs = Math.trunc(input.nowMs ?? Date.now())
  const plaintextKey = generateOtelIngestKey()
  const keyPrefix = otelIngestKeyPrefix(plaintextKey)
  const keyHash = await hashOtelIngestKey(plaintextKey)
  const id = `key_${crypto.randomUUID()}`
  const createdByUserId = input.createdByUserId?.trim() || null

  const db = createDb(d1, otelDrizzleSchema)
  await db.insert(otelIngestKeys).values({
    id,
    orgId,
    name,
    keyPrefix,
    keyHash,
    createdByUserId,
    createdAt: nowMs,
    lastUsedAt: null,
    revokedAt: null,
  })

  return {
    key: {
      id,
      orgId,
      name,
      keyPrefix,
      createdByUserId,
      createdAt: nowMs,
      lastUsedAt: null,
      revokedAt: null,
    },
    plaintextKey,
  }
}

/** List all ingest keys belonging to one Organization (hashes are never selected or returned). */
export async function listOtelIngestKeys(
  d1: KitD1Database,
  orgIdInput: string,
): Promise<OtelIngestKeyRecord[]> {
  const orgId = assertOrgId(orgIdInput)
  const db = createDb(d1, otelDrizzleSchema)
  const rows = await db
    .select({
      id: otelIngestKeys.id,
      orgId: otelIngestKeys.orgId,
      name: otelIngestKeys.name,
      keyPrefix: otelIngestKeys.keyPrefix,
      createdByUserId: otelIngestKeys.createdByUserId,
      createdAt: otelIngestKeys.createdAt,
      lastUsedAt: otelIngestKeys.lastUsedAt,
      revokedAt: otelIngestKeys.revokedAt,
    })
    .from(otelIngestKeys)
    .where(eq(otelIngestKeys.orgId, orgId))
    .orderBy(desc(otelIngestKeys.createdAt))
  return rows.map(toKeyRecord)
}

/** Revoke an active ingest key scoped strictly to its Organization. Returns true if revoked. */
export async function revokeOtelIngestKey(
  d1: KitD1Database,
  input: { orgId: string; keyId: string; nowMs?: number },
): Promise<boolean> {
  const orgId = assertOrgId(input.orgId)
  const keyId = input.keyId.trim()
  if (!keyId) throw AppError.validation('Ingest key id is required')
  const nowMs = Math.trunc(input.nowMs ?? Date.now())

  const db = createDb(d1, otelDrizzleSchema)
  const updated = await db
    .update(otelIngestKeys)
    .set({ revokedAt: nowMs })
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

/** Verify a presented `otlp_` credential against active hashes using constant-time equality. */
export async function authenticateOtelIngestKey(
  d1: KitD1Database,
  plaintextKey: string,
  nowMs = Date.now(),
): Promise<AuthenticatedIngestKey | null> {
  if (!hasOtelIngestKeyFormat(plaintextKey)) return null
  const prefix = otelIngestKeyPrefix(plaintextKey)
  const db = createDb(d1, otelDrizzleSchema)
  const candidates = await db
    .select({
      id: otelIngestKeys.id,
      orgId: otelIngestKeys.orgId,
      keyHash: otelIngestKeys.keyHash,
      lastUsedAt: otelIngestKeys.lastUsedAt,
    })
    .from(otelIngestKeys)
    .where(and(eq(otelIngestKeys.keyPrefix, prefix), isNull(otelIngestKeys.revokedAt)))

  const matched = [] as typeof candidates
  for (const row of candidates) {
    if (await verifyOtelIngestKey(plaintextKey, row.keyHash)) {
      matched.push(row)
    }
  }
  const hit = matched[0]
  if (!hit) return null

  const ts = Math.trunc(nowMs)
  if (hit.lastUsedAt === null || ts - hit.lastUsedAt >= LAST_USED_THROTTLE_MS) {
    await db
      .update(otelIngestKeys)
      .set({ lastUsedAt: ts })
      .where(and(eq(otelIngestKeys.id, hit.id), eq(otelIngestKeys.orgId, hit.orgId)))
  }

  return { keyId: hit.id, orgId: hit.orgId }
}

/** Read an Organization's telemetry privacy and retention settings (defaults when unconfigured). */
export async function getOtelOrgSettings(
  d1: KitD1Database,
  orgIdInput: string,
): Promise<OtelOrgSettings> {
  const orgId = assertOrgId(orgIdInput)
  const db = createDb(d1, otelDrizzleSchema)
  const rows = await db
    .select()
    .from(otelOrgSettings)
    .where(eq(otelOrgSettings.orgId, orgId))
    .limit(1)
  const row = rows[0]
  if (!row) {
    return {
      orgId,
      captureContent: false,
      retentionDays: DEFAULT_RETENTION_DAYS,
      updatedAt: 0,
    }
  }
  return {
    orgId: row.orgId,
    captureContent: row.captureContent === 1,
    retentionDays: row.retentionDays,
    updatedAt: row.updatedAt,
  }
}

export interface UpsertOtelOrgSettingsInput {
  orgId: string
  captureContent?: boolean
  retentionDays?: number
  nowMs?: number
}

/** Update privacy or retention settings for one Organization with strict bounds. */
export async function upsertOtelOrgSettings(
  d1: KitD1Database,
  input: UpsertOtelOrgSettingsInput,
): Promise<OtelOrgSettings> {
  const orgId = assertOrgId(input.orgId)
  const current = await getOtelOrgSettings(d1, orgId)
  const captureContent = input.captureContent ?? current.captureContent
  const retentionDays = input.retentionDays ?? current.retentionDays

  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < MIN_RETENTION_DAYS ||
    retentionDays > MAX_RETENTION_DAYS
  ) {
    throw AppError.validation(
      `retentionDays must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}`,
    )
  }

  const nowMs = Math.trunc(input.nowMs ?? Date.now())
  const db = createDb(d1, otelDrizzleSchema)
  await db
    .insert(otelOrgSettings)
    .values({
      orgId,
      captureContent: captureContent ? 1 : 0,
      retentionDays,
      updatedAt: nowMs,
    })
    .onConflictDoUpdate({
      target: otelOrgSettings.orgId,
      set: {
        captureContent: captureContent ? 1 : 0,
        retentionDays,
        updatedAt: nowMs,
      },
    })

  return { orgId, captureContent, retentionDays, updatedAt: nowMs }
}
