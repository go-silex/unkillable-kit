import {
  baOrganization,
  baSession,
  baUser,
  impersonationSessions,
  organizationRepresentationJournal,
} from '@kit/auth/schema'
import { encodeListCursor } from '@kit/core'
import { createDb } from '@kit/db'
import { describe, expect, it } from 'vitest'
import { schema } from '../../db/schema'
import { listPersonalRepresentationJournal } from '../../services/impersonation'
import { createMemoryEnv } from '../memory-env'

async function db() {
  const env = createMemoryEnv({ ENVIRONMENT: 'test' })
  return createDb(env.DB as unknown as D1Database, schema)
}

describe('listPersonalRepresentationJournal', () => {
  it('pages one subject newest-first and hides other subjects', async () => {
    const database = await db()
    await database.insert(organizationRepresentationJournal).values([
      {
        delegationId: 'older',
        subjectUserId: 'user_subject',
        actorUserId: 'user_actor',
        actorName: 'Older actor',
        startedAt: 100,
      },
      {
        delegationId: 'newer',
        subjectUserId: 'user_subject',
        actorUserId: 'user_actor',
        actorName: 'Newer actor',
        startedAt: 300,
      },
      {
        delegationId: 'other',
        subjectUserId: 'user_other',
        actorUserId: 'user_actor',
        actorName: 'Other subject',
        startedAt: 900,
      },
    ])

    const first = await listPersonalRepresentationJournal(database, 'user_subject', 'sess_none', {
      limit: 1,
    })
    expect(first).toEqual({
      blocked: false,
      items: [{ actorName: 'Newer actor', startedAt: 300 }],
      nextCursor: expect.any(String),
    })
    if (first.blocked) throw new Error('expected an open journal page')
    const second = await listPersonalRepresentationJournal(database, 'user_subject', 'sess_none', {
      limit: 1,
      cursor: first.nextCursor!,
    })
    expect(second).toEqual({
      blocked: false,
      items: [{ actorName: 'Older actor', startedAt: 100 }],
      nextCursor: null,
    })
  })

  it('decodes the cursor, refuses a non-positive-integer rowid and bounds the limit', async () => {
    const database = await db()
    await database.insert(organizationRepresentationJournal).values(
      Array.from({ length: 101 }, (_, index) => ({
        delegationId: `bulk_${index}`,
        subjectUserId: 'user_subject',
        actorUserId: 'user_actor',
        actorName: `Actor ${index}`,
        startedAt: 1_000 + index,
      })),
    )
    const bounded = await listPersonalRepresentationJournal(database, 'user_subject', 'sess_none', {
      limit: 1_000,
    })
    if (bounded.blocked) throw new Error('expected an open journal page')
    expect(bounded.items).toHaveLength(100)
    expect(bounded.nextCursor).toEqual(expect.any(String))
    for (const cursor of [
      '',
      'invalid',
      encodeListCursor({ createdAt: 1_050, id: '1.5' }),
      encodeListCursor({ createdAt: 1_050, id: '0' }),
      encodeListCursor({ createdAt: 1_050, id: '01' }),
      encodeListCursor({ createdAt: 1_050, id: '9007199254740993' }),
    ])
      await expect(
        listPersonalRepresentationJournal(database, 'user_subject', 'sess_none', { cursor }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Invalid cursor',
      })
  })

  it('blocks the page when the session already has a delegation', async () => {
    const database = await db()
    const now = new Date(1_700_000_000_000)
    await database.insert(baUser).values([
      {
        id: 'user_actor',
        name: 'Actor',
        email: 'actor@example.test',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'user_subject',
        name: 'Subject',
        email: 'subject@example.test',
        createdAt: now,
        updatedAt: now,
      },
    ])
    await database.insert(baOrganization).values({
      id: 'org_detail',
      name: 'Detail',
      slug: 'detail',
      createdAt: now,
    })
    await database.insert(baSession).values({
      id: 'sess_delegated',
      expiresAt: new Date(now.getTime() + 60_000),
      createdAt: now,
      updatedAt: now,
      userId: 'user_actor',
      token: ['fixture', 'session', 'delegated'].join('-'),
    })
    await database.insert(impersonationSessions).values({
      id: 'imp_delegated',
      sessionId: 'sess_delegated',
      actorUserId: 'user_actor',
      subjectUserId: 'user_subject',
      organizationId: 'org_detail',
      mode: 'read',
      createdAt: now.getTime(),
    })
    await database.insert(organizationRepresentationJournal).values({
      delegationId: 'visible-without-gate',
      subjectUserId: 'user_subject',
      actorUserId: 'user_actor',
      actorName: 'Must not leak',
      startedAt: 50,
    })

    await expect(
      listPersonalRepresentationJournal(database, 'user_subject', 'sess_delegated', { limit: 20 }),
    ).resolves.toEqual({ blocked: true })
    await expect(
      listPersonalRepresentationJournal(database, 'user_subject', 'sess_other', { limit: 20 }),
    ).resolves.toMatchObject({
      blocked: false,
      items: [{ actorName: 'Must not leak', startedAt: 50 }],
    })
  })
})
