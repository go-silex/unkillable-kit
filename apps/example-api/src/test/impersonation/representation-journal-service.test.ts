import {
  baOrganization,
  baSession,
  baUser,
  impersonationSessions,
  organizationRepresentationJournal,
} from '@kit/auth/schema'
import { createDb } from '@kit/db'
import { describe, expect, it } from 'vitest'
import { schema } from '../../db/schema'
import { listPersonalRepresentationJournal } from '../../services/impersonation'
import { parseCreatedAtIdKeyset } from '../../services/list-cursor'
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

    const first = await listPersonalRepresentationJournal(database, 'user_subject', 'sess_none', 1)
    expect(first).toEqual({
      blocked: false,
      items: [{ actorName: 'Newer actor', startedAt: 300 }],
      nextCursor: expect.any(String),
    })
    if (first.blocked) throw new Error('expected an open journal page')
    const boundary = parseCreatedAtIdKeyset(first.nextCursor!)
    const second = await listPersonalRepresentationJournal(
      database,
      'user_subject',
      'sess_none',
      1,
      boundary,
    )
    expect(second).toEqual({
      blocked: false,
      items: [{ actorName: 'Older actor', startedAt: 100 }],
      nextCursor: null,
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
      listPersonalRepresentationJournal(database, 'user_subject', 'sess_delegated', 20),
    ).resolves.toEqual({ blocked: true })
    await expect(
      listPersonalRepresentationJournal(database, 'user_subject', 'sess_other', 20),
    ).resolves.toMatchObject({
      blocked: false,
      items: [{ actorName: 'Must not leak', startedAt: 50 }],
    })
  })
})
