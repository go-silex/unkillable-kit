import * as platformModulesRepo from '@kit/auth/repos/platform-modules'
import * as platformRolesRepo from '@kit/auth/repos/platform-roles'
import { baMember, baOrganization } from '@kit/auth/schema'
import { createDb } from '@kit/db'
import { expect, it } from 'vitest'
import { schema } from '../db/schema'
import { ensureSystemRoles } from '../services/org-roles'
import { ensureDefaultBoard } from '../services/task-board'
import { createApiTestContext, sessionHeaders } from './api-fixture'
import { businessSessionCookie, insertSessionUser } from './business-session.test-support'
import { createNativeD1 } from './native-d1.test-support'

it('atomically initializes and repairs the main board without changing other boards', async () => {
  const { d1, migrate } = await createNativeD1('task-board-test')
  await migrate()
  const db = createDb(d1, schema)
  const stages = async (org: string) =>
    (
      await d1
        .prepare(
          'SELECT id, label, position, is_default, is_terminal FROM kit_task_stages WHERE org_id = ? AND board_key = ? ORDER BY position, id',
        )
        .bind(org, 'main')
        .all()
    ).results
  const assertCatalog = async (org: string) => {
    expect(await stages(org)).toEqual([
      { id: expect.any(String), label: 'Todo', position: 0, is_default: 1, is_terminal: 0 },
      { id: expect.any(String), label: 'Doing', position: 1, is_default: 0, is_terminal: 0 },
      { id: expect.any(String), label: 'Done', position: 2, is_default: 0, is_terminal: 1 },
    ])
  }

  await Promise.all(Array.from({ length: 8 }, () => ensureDefaultBoard(db, 'race')))
  await assertCatalog('race')

  await d1
    .prepare(`CREATE TRIGGER fail_stage BEFORE INSERT ON kit_task_stages
    WHEN NEW.org_id = 'failure' AND NEW.label = 'Doing'
    BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
    .run()
  await expect(ensureDefaultBoard(db, 'failure')).rejects.toThrow()
  expect(await stages('failure')).toEqual([])
  await d1.prepare('DROP TRIGGER fail_stage').run()
  await ensureDefaultBoard(db, 'failure')
  await assertCatalog('failure')

  await d1.batch([
    d1.prepare(`INSERT INTO kit_task_stages VALUES
      ('a', 'legacy', 'main', 'Todo', 0, 1, 0, 1, 1),
      ('b', 'legacy', 'main', 'Todo', 0, 1, 0, 1, 1),
      ('c', 'legacy', 'main', 'Done', 2, 0, 1, 1, 1),
      ('d', 'legacy', 'main', 'Done', 2, 0, 1, 1, 1),
      ('custom', 'legacy', 'custom', 'Custom', 4, 1, 1, 1, 1)`),
    d1.prepare(`INSERT INTO kit_tasks
      (id, org_id, title, board_key, stage_id, created_by, created_at, updated_at) VALUES
      ('task1', 'legacy', 'Task one', 'main', 'b', 'actor', 1, 1),
      ('task2', 'legacy', 'Task two', 'main', 'd', 'actor', 1, 1),
      ('task3', 'legacy', 'Custom task', 'custom', 'custom', 'actor', 1, 1),
      ('task4', 'legacy', 'Cross-board task', 'custom', 'b', 'actor', 1, 1)`),
  ])
  await Promise.all([ensureDefaultBoard(db, 'legacy'), ensureDefaultBoard(db, 'legacy')])
  await assertCatalog('legacy')
  expect(
    (await d1.prepare('SELECT id, stage_id FROM kit_tasks ORDER BY id').all()).results,
  ).toEqual([
    { id: 'task1', stage_id: 'a' },
    { id: 'task2', stage_id: 'c' },
    { id: 'task3', stage_id: 'custom' },
    { id: 'task4', stage_id: 'a' },
  ])
  const custom = await d1.prepare("SELECT * FROM kit_task_stages WHERE id = 'custom'").first()
  expect(custom).toEqual({
    id: 'custom',
    org_id: 'legacy',
    board_key: 'custom',
    label: 'Custom',
    position: 4,
    is_default: 1,
    is_terminal: 1,
    created_at: 1,
    updated_at: 1,
  })
  await ensureDefaultBoard(db, 'legacy')
  await assertCatalog('legacy')

  const { app, env } = createApiTestContext({ DB: d1 })
  const now = new Date()
  const tasks = { moduleId: 'tasks', updatedAt: now.getTime() }
  await platformModulesRepo.upsertPlatformModule(db, {
    ...tasks,
    available: true,
    configJson: null,
  })
  await insertSessionUser(db, 'user_staff', 'staff@kit.local')
  await platformRolesRepo.setPlatformRole(db, 'user_staff', 'staff', now.getTime())
  await db.insert(baOrganization).values({
    id: 'org_acme',
    name: 'Acme Client',
    slug: 'acme',
    kind: 'client',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  })
  // Admin, not owner: the PATCH must keep working for a non-owner member.
  await db.insert(baMember).values({
    id: 'mem_org_acme_user_staff',
    organizationId: 'org_acme',
    userId: 'user_staff',
    role: 'admin',
    createdAt: now,
  })
  await ensureSystemRoles(db, 'org_acme')
  await platformModulesRepo.upsertOrgModule(db, {
    ...tasks,
    organizationId: 'org_acme',
    enabled: true,
    locked: false,
  })
  await ensureDefaultBoard(db, 'org_acme')
  const headers = sessionHeaders(await businessSessionCookie(env, 'staff@kit.local'), 'org_acme')
  const todo = await d1
    .prepare(
      "SELECT id FROM kit_task_stages WHERE org_id = 'org_acme' AND board_key = 'main' AND label = 'Todo'",
    )
    .first<{ id: string }>()
  const survivor = todo!.id
  const duplicate = `${survivor}~duplicate`
  await d1.batch([
    d1
      .prepare(`INSERT INTO kit_task_stages
      SELECT ?, org_id, board_key, label, position, is_default, is_terminal, created_at, updated_at
      FROM kit_task_stages WHERE id = ?`)
      .bind(duplicate, survivor),
    d1
      .prepare(`INSERT INTO kit_tasks
      (id, org_id, title, board_key, stage_id, created_by, created_at, updated_at)
      VALUES ('patch-task', 'org_acme', 'Patch task', 'main', ?, 'user_staff', 1, 1)`)
      .bind(duplicate),
  ])
  const patch = (input: { stageId?: string; title?: string }) =>
    app.request(
      '/api/tasks/patch-task',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify(input),
      },
      env,
    )
  const renamed = await patch({ title: 'Renamed' })
  expect(renamed.status).toBe(200)
  expect(await renamed.json()).toMatchObject({ task: { id: 'patch-task', stageId: survivor } })
  const audits = await d1
    .prepare(
      "SELECT meta_json FROM audit_events WHERE action = 'task.update' AND target_id = 'patch-task'",
    )
    .all<{ meta_json: string }>()
  expect(audits.results).toHaveLength(1)
  expect(JSON.parse(audits.results[0]!.meta_json)).toMatchObject({ stageId: survivor })
  await d1
    .prepare(`INSERT INTO kit_task_stages
      SELECT ?, org_id, board_key, label, position, is_default, is_terminal, created_at, updated_at
      FROM kit_task_stages WHERE id = ?`)
    .bind(duplicate, survivor)
    .run()
  const rejected = await patch({ stageId: duplicate })
  expect(rejected.status).toBe(400)
  expect(await rejected.json()).toMatchObject({ error: { message: 'Stage not on board' } })
  const accepted = await patch({ stageId: survivor })
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toMatchObject({ task: { id: 'patch-task', stageId: survivor } })
}, 30_000)
