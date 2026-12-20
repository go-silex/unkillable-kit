import { executeD1Batch, prepareD1BatchAssertion } from '@kit/db'
import { defineInstructionAutomations } from '@kit/instructions'
import {
  appendInstructionRevision,
  interpretAppendInstructionRevisionResults,
  listInstructionRevisions,
  planAppendInstructionRevision,
  readInstructionRevision,
} from '@kit/instructions/repos'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createNativeD1 } from '../native-d1.test-support'

const historyFile = '0038_instruction_history.sql'
const inference = { profile: 'trial', attempts: 2, outputTokens: 64, totalTokens: 256 }
const definitions = defineInstructionAutomations([
  { key: 'example.summary', inference, default: { version: 'v1', content: 'marker-summary-v1' } },
  { key: 'example.title', inference, default: { version: 'v1', content: 'marker-title-v1' } },
])
const scope = { organizationId: 'org-a', automationKey: 'example.summary' }

describe.each(['fresh', 'upgraded'] as const)(
  'native D1 instruction history on a %s store',
  (kind) => {
    it('composes guarded writes and rolls back failures', async () => {
      const { d1, migrations, migrate } = await createNativeD1('instructions-batch-test')
      expect(migrations).toContain(historyFile)
      function insertItem(id: string, label: string) {
        return d1
          .prepare(
            'INSERT INTO demo_items (id, subject, code, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind(id, 'test', id, label, 1_000, 1_000)
      }
      await migrate(async (file) => {
        if (kind === 'upgraded' && file === historyFile)
          await insertItem('existing', 'marker-existing').run()
      })
      if (kind === 'upgraded') {
        expect(
          (
            await d1
              .prepare(
                'SELECT id, subject, code, label, created_at, updated_at FROM demo_items WHERE id = ?',
              )
              .bind('existing')
              .all()
          ).results,
        ).toEqual([
          {
            id: 'existing',
            subject: 'test',
            code: 'existing',
            label: 'marker-existing',
            created_at: 1_000,
            updated_at: 1_000,
          },
        ])
      }
      await insertItem('authorization', 'allowed').run()

      function plan(expectedHeadId: string | null, content: string) {
        const precondition = prepareD1BatchAssertion(
          d1,
          sql`NOT EXISTS (SELECT 1 FROM demo_items WHERE id = ${'authorization'} AND label = ${'allowed'})`,
        )
        const result = planAppendInstructionRevision(d1, {
          scope,
          expectedHeadId,
          revision: { origin: 'edit', content },
          actorId: 'actor-1',
          definitions,
          precondition,
        })
        if (!result.ok) throw new Error('unexpected content refusal')
        return result
      }
      function appWrite(id: string, appendedWhen: 'changes() = 1') {
        const statement = [
          'INSERT INTO demo_items (id, subject, code, label, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE ',
          appendedWhen,
        ].join('')
        return d1.prepare(statement).bind(id, 'event', id, 'marker-event', 1_000, 1_000)
      }
      async function snapshot() {
        const [events, revisions] = await d1.batch([
          d1.prepare("SELECT id FROM demo_items WHERE subject = 'event' ORDER BY id"),
          d1.prepare('SELECT id FROM kit_instruction_revisions ORDER BY sequence'),
        ])
        return { events: events.results, revisions: revisions.results }
      }

      const first = plan(null, 'marker-first')
      const stale = plan(null, 'marker-stale')
      const results = await executeD1Batch(d1, [
        ...first.statements,
        appWrite('event-1', first.appendedWhen),
      ])
      const outcome = interpretAppendInstructionRevisionResults(
        first,
        results.slice(0, first.statements.length),
      )
      expect(outcome).toMatchObject({ ok: true, revision: { id: first.revisionId, sequence: 1 } })
      expect(await snapshot()).toEqual({
        events: [{ id: 'event-1' }],
        revisions: [{ id: first.revisionId }],
      })

      const staleResults = await executeD1Batch(d1, [
        ...stale.statements,
        appWrite('event-stale', stale.appendedWhen),
      ])
      expect(
        interpretAppendInstructionRevisionResults(
          stale,
          staleResults.slice(0, stale.statements.length),
        ),
      ).toEqual({ ok: false, reason: 'head-conflict' })
      const committed = await snapshot()
      expect(committed).toEqual({
        events: [{ id: 'event-1' }],
        revisions: [{ id: first.revisionId }],
      })

      const duplicate = plan(first.revisionId, 'marker-rollback')
      await expect(
        executeD1Batch(d1, [...duplicate.statements, appWrite('event-1', duplicate.appendedWhen)]),
      ).rejects.toThrow()
      expect(await snapshot()).toEqual(committed)

      const authorization = await d1
        .prepare('SELECT label FROM demo_items WHERE id = ?')
        .bind('authorization')
        .all()
      expect(authorization.results).toEqual([{ label: 'allowed' }])
      const unauthorized = plan(first.revisionId, 'marker-unauthorized')
      await d1
        .prepare('UPDATE demo_items SET label = ? WHERE id = ?')
        .bind('revoked', 'authorization')
        .run()
      await expect(
        executeD1Batch(d1, [
          ...unauthorized.statements,
          appWrite('event-revoked', unauthorized.appendedWhen),
        ]),
      ).rejects.toThrow()
      expect(await snapshot()).toEqual(committed)

      const second = await appendInstructionRevision(d1, {
        scope,
        expectedHeadId: first.revisionId,
        revision: { origin: 'default-copy' },
        actorId: 'actor-1',
        definitions,
      })
      expect(second).toMatchObject({
        ok: true,
        revision: {
          sequence: 2,
          parentId: first.revisionId,
          origin: 'default-copy',
          defaultVersion: 'v1',
        },
      })
      if (!second.ok) throw new Error('unexpected append refusal')
      const listed = await listInstructionRevisions(d1, { scope })
      expect(listed.headId).toBe(second.revision.id)
      expect(listed.page.items.map((item) => item.id)).toEqual([
        second.revision.id,
        first.revisionId,
      ])
      expect(JSON.stringify(listed)).not.toContain('marker-')
      expect(await readInstructionRevision(d1, { scope, revisionId: second.revision.id })).toEqual({
        ok: true,
        revision: { ...second.revision, content: 'marker-summary-v1' },
      })
      expect(
        await readInstructionRevision(d1, {
          scope: { ...scope, organizationId: 'org-b' },
          revisionId: first.revisionId,
        }),
      ).toEqual({ ok: false, reason: 'revision-not-found' })
    }, 30_000)
  },
)
