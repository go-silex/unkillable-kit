import { and, eq } from 'drizzle-orm'
import { demoNotes } from '../db/schema'
import type { KitDb as Db } from '../lib/db-type'

export async function listNotes(db: Db, subject: string) {
  return db.select().from(demoNotes).where(eq(demoNotes.subject, subject)).all()
}

export async function getNote(db: Db, id: string, subject: string) {
  const rows = await db
    .select()
    .from(demoNotes)
    .where(and(eq(demoNotes.id, id), eq(demoNotes.subject, subject)))
    .all()
  return rows[0] ?? null
}

export async function createNote(
  db: Db,
  note: { id: string; subject: string; title: string; body: string; createdAt: number },
) {
  await db.insert(demoNotes).values(note).run()
  return note
}

export async function deleteNote(db: Db, id: string, subject: string) {
  await db
    .delete(demoNotes)
    .where(and(eq(demoNotes.id, id), eq(demoNotes.subject, subject)))
    .run()
}
