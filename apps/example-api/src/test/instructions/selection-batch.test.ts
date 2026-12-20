import { executeD1Batch, prepareD1BatchAssertion } from '@kit/db'
import { defineInstructionAutomations } from '@kit/instructions'
import {
  type ActivateInstructionRevisionPlan,
  activateInstructionRevision,
  appendInstructionRevision,
  interpretActivateInstructionRevisionResults,
  interpretAdmitInstructionPinResults,
  planActivateInstructionRevision,
  planAdmitInstructionPin,
  readInstructionSelection,
  resolveInstructionPin,
} from '@kit/instructions/repos'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createNativeD1 } from '../native-d1.test-support'

const selectionFile = '0040_instruction_selection.sql'
const definitions = defineInstructionAutomations([
  {
    key: 'example.summary',
    inference: { profile: 'trial', attempts: 2, outputTokens: 64, totalTokens: 256 },
    default: { version: 'v1', content: 'marker-default' },
  },
])
const scope = { organizationId: 'org-a', automationKey: 'example.summary' }

describe.each(['fresh', 'upgraded'] as const)(
  'native D1 instruction selection on a %s store',
  (kind) => {
    it('composes activation and admission with app writes', async () => {
      const { d1, migrations, migrate } = await createNativeD1('instruction-selection-test')
      expect(migrations).toContain(selectionFile)
      function insertItem(id: string, subject: string, label: string) {
        return d1
          .prepare(
            'INSERT INTO demo_items (id, subject, code, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind(id, subject, id, label, 1_000, 1_000)
      }
      async function append(
        targetScope: typeof scope,
        expectedHeadId: string | null,
        content: string,
      ) {
        const result = await appendInstructionRevision(d1, {
          scope: targetScope,
          expectedHeadId,
          revision: { origin: 'edit', content },
          actorId: 'actor-1',
          definitions,
        })
        if (!result.ok) throw new Error('unexpected revision refusal')
        return result.revision.id
      }
      async function succeed(targetScope: typeof scope, revisionId: string, id: string) {
        // Model stored success evidence, respecting the trial reservation and finish triggers.
        await d1
          .prepare(
            'INSERT INTO kit_instruction_trials (id, org_id, automation_key, revision_id, actor_id, day, reserved_at, profile, max_attempts, output_tokens, total_tokens, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
          )
          .bind(
            id,
            targetScope.organizationId,
            targetScope.automationKey,
            revisionId,
            'actor-1',
            '2026-03-10',
            1_000,
            'trial',
            2,
            64,
            256,
          )
          .run()
        await d1
          .prepare(
            "UPDATE kit_instruction_trials SET outcome = 'succeeded', attempts = 1, tokens = 10, finished_at = 1001 WHERE id = ?",
          )
          .bind(id)
          .run()
      }
      const priorScope = { ...scope, organizationId: 'org-prior' }
      let priorRevision: string | undefined
      await migrate(async (file) => {
        if (kind === 'upgraded' && file === selectionFile) {
          await insertItem('existing', 'test', 'marker-existing').run()
          priorRevision = await append(priorScope, null, 'marker-prior')
          await succeed(priorScope, priorRevision, 'trial-prior')
        }
      })
      if (priorRevision) {
        expect(
          (await d1.prepare("SELECT label FROM demo_items WHERE id = 'existing'").all()).results,
        ).toEqual([{ label: 'marker-existing' }])
        expect(
          await activateInstructionRevision(d1, {
            scope: priorScope,
            revisionId: priorRevision,
            expectedVersion: 0,
            actorId: 'actor-1',
          }),
        ).toEqual({ ok: true, revisionId: priorRevision, version: 1 })
      }

      await insertItem('authorization', 'test', 'allowed').run()
      const first = await append(scope, null, 'marker-first')
      await succeed(scope, first, 'trial-first')
      const second = await append(scope, first, 'marker-second')
      await succeed(scope, second, 'trial-second')
      const untested = await append(scope, second, 'marker-untested')
      const plan = (revisionId: string, expectedVersion: number, guarded = false) =>
        planActivateInstructionRevision(d1, {
          scope,
          revisionId,
          expectedVersion,
          actorId: 'actor-1',
          ...(guarded && {
            precondition: prepareD1BatchAssertion(
              d1,
              sql`NOT EXISTS (SELECT 1 FROM demo_items WHERE id = ${'authorization'} AND label = ${'allowed'})`,
            ),
          }),
        })
      const appEvent = (id: string, activatedWhen: 'changes() = 1') =>
        d1
          .prepare(
            [
              'INSERT INTO demo_items (id, subject, code, label, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE ',
              activatedWhen,
            ].join(''),
          )
          .bind(id, 'event', id, 'marker-event', 1_000, 1_000)
      const selection = () => readInstructionSelection(d1, { scope })
      const events = async () =>
        (await d1.prepare("SELECT id FROM demo_items WHERE subject = 'event' ORDER BY id").all())
          .results
      const execute = async (activation: ActivateInstructionRevisionPlan, eventId: string) => {
        const results = await executeD1Batch(d1, [
          ...activation.statements,
          appEvent(eventId, activation.activatedWhen),
        ])
        return interpretActivateInstructionRevisionResults(
          activation,
          results.slice(0, activation.statements.length),
        )
      }
      const initial = plan(first, 0)
      const stale = plan(second, 0)
      expect(await execute(initial, 'event-1')).toEqual({ ok: true, revisionId: first, version: 1 })
      expect(await selection()).toMatchObject({
        ok: true,
        selection: { activeRevisionId: first, version: 1 },
      })
      expect(await execute(stale, 'event-stale')).toEqual({
        ok: false,
        reason: 'selection-conflict',
      })
      expect(await execute(plan(untested, 1), 'event-untested')).toEqual({
        ok: false,
        reason: 'revision-not-tested',
      })
      expect(await events()).toEqual([{ id: 'event-1' }])
      await expect(execute(plan(second, 1), 'event-1')).rejects.toThrow()
      expect(await selection()).toMatchObject({
        selection: { activeRevisionId: first, version: 1 },
      })
      expect(await events()).toEqual([{ id: 'event-1' }])

      const setGrant = (label: string) =>
        d1
          .prepare('UPDATE demo_items SET label = ? WHERE id = ?')
          .bind(label, 'authorization')
          .run()
      const forward = plan(second, 1, true)
      await setGrant('revoked')
      await expect(execute(forward, 'event-forward-revoked')).rejects.toThrow()
      expect(await selection()).toMatchObject({
        selection: { activeRevisionId: first, version: 1 },
      })
      await setGrant('allowed')
      expect(await execute(plan(second, 1, true), 'event-2')).toEqual({
        ok: true,
        revisionId: second,
        version: 2,
      })
      const rollback = plan(first, 2, true)
      await setGrant('revoked')
      await expect(execute(rollback, 'event-rollback-revoked')).rejects.toThrow()
      expect(await selection()).toMatchObject({
        selection: { activeRevisionId: second, version: 2 },
      })
      await setGrant('allowed')
      expect(await execute(plan(first, 2, true), 'event-3')).toEqual({
        ok: true,
        revisionId: first,
        version: 3,
      })
      expect(await events()).toEqual([{ id: 'event-1' }, { id: 'event-2' }, { id: 'event-3' }])

      const admission = await planAdmitInstructionPin(d1, {
        scope,
        admissionKey: 'job-1',
        definitions,
      })
      if (!admission.ok) throw new Error('unexpected admission refusal')
      const admitted = await executeD1Batch(d1, [
        insertItem('job-1', 'job', 'marker-job'),
        prepareD1BatchAssertion(d1, sql`changes() <> 1`),
        ...admission.statements,
      ])
      expect(
        interpretAdmitInstructionPinResults(
          admission,
          admitted.slice(2, 2 + admission.statements.length),
        ),
      ).toEqual({ ok: true, pin: { source: 'revision', revisionId: first }, created: true })
      const ignored = await planAdmitInstructionPin(d1, {
        scope,
        admissionKey: 'job-ignored',
        definitions,
      })
      if (!ignored.ok) throw new Error('unexpected admission refusal')
      await expect(
        executeD1Batch(d1, [
          d1
            .prepare(
              'INSERT OR IGNORE INTO demo_items (id, subject, code, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .bind('job-1', 'job', 'job-1', 'marker-job', 1_000, 1_000),
          prepareD1BatchAssertion(d1, sql`changes() <> 1`),
          ...ignored.statements,
        ]),
      ).rejects.toThrow()
      expect(
        (await d1.prepare("SELECT id FROM demo_items WHERE subject = 'job'").all()).results,
      ).toEqual([{ id: 'job-1' }])
      expect(await resolveInstructionPin(d1, { scope, admissionKey: 'job-ignored' })).toEqual({
        ok: false,
        reason: 'pin-not-found',
      })
      expect(await execute(plan(second, 3), 'event-4')).toEqual({
        ok: true,
        revisionId: second,
        version: 4,
      })
      expect(await resolveInstructionPin(d1, { scope, admissionKey: 'job-1' })).toEqual({
        ok: true,
        pin: { source: 'revision', revisionId: first },
        content: 'marker-first',
      })
    }, 30_000)
  },
)
