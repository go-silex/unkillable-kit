import { baInvitation } from '@kit/auth/schema'
import { and, eq } from 'drizzle-orm'
import type { KitRepoDb } from './db-type'

type Db = KitRepoDb

export type InvitationStatus = 'pending' | 'accepted' | 'canceled'

export async function insertInvitation(
  db: Db,
  row: Pick<
    typeof baInvitation.$inferSelect,
    'id' | 'organizationId' | 'email' | 'role' | 'createdAt' | 'inviterId'
  > & { status: InvitationStatus; expiresAt: Date },
) {
  await db.insert(baInvitation).values({
    id: row.id,
    organizationId: row.organizationId,
    email: row.email,
    role: row.role,
    status: row.status,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    inviterId: row.inviterId,
  })
}

export async function findInvitationById(db: Db, id: string) {
  const rows = await db.select().from(baInvitation).where(eq(baInvitation.id, id)).limit(1)
  return rows[0] ?? null
}

export async function listInvitationsForOrg(
  db: Db,
  organizationId: string,
  status?: InvitationStatus,
) {
  if (status) {
    return db
      .select()
      .from(baInvitation)
      .where(and(eq(baInvitation.organizationId, organizationId), eq(baInvitation.status, status)))
  }
  return db.select().from(baInvitation).where(eq(baInvitation.organizationId, organizationId))
}

export async function setInvitationStatus(
  db: Db,
  id: string,
  organizationId: string,
  status: InvitationStatus,
): Promise<boolean> {
  const rows = await db
    .update(baInvitation)
    .set({ status })
    .where(and(eq(baInvitation.id, id), eq(baInvitation.organizationId, organizationId)))
    .returning({ id: baInvitation.id })
  return rows.length > 0
}

export async function findPendingByOrgAndEmail(db: Db, organizationId: string, email: string) {
  const rows = await db
    .select()
    .from(baInvitation)
    .where(
      and(
        eq(baInvitation.organizationId, organizationId),
        eq(baInvitation.email, email),
        eq(baInvitation.status, 'pending'),
      ),
    )
    .limit(1)
  return rows[0] ?? null
}
