import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { createSeededDemoApi, loginCookie, sessionHeaders } from './api-fixture'

async function bootstrapFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'kit-org-bootstrap-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'wrangler.json')
  await writeFile(
    configPath,
    JSON.stringify({
      name: 'org-bootstrap-test',
      compatibility_date: '2026-07-01',
      d1_databases: [{ binding: 'DB', database_name: 'org-bootstrap-test', database_id: 'local' }],
    }),
  )
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath,
    envFiles: [],
    persist: false,
    remoteBindings: false,
  })
  onTestFinished(() => proxy.dispose())
  const d1 = proxy.env.DB
  const migrations = new URL('../../migrations/', import.meta.url)
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile(new URL(file, migrations), 'utf8'))
    await d1.batch(statements.map((statement) => d1.prepare(statement)))
  }
  const { app, env } = await createSeededDemoApi({ env: { DB: d1 }, seed: { environment: 'test' } })
  const headers = sessionHeaders(await loginCookie(app, env, 'solo@kit.local', TENANCY_PASSWORD))
  const create = (slug: string) =>
    app.request(
      '/api/orgs',
      { method: 'POST', headers, body: JSON.stringify({ name: 'Bootstrap test', slug }) },
      env,
    )
  return { app, env, d1, headers, create }
}

const bootstrapCounts = `SELECT
  (SELECT count(*) FROM organization) AS organizations,
  (SELECT count(*) FROM member) AS members,
  (SELECT count(*) FROM organization_modules) AS modules,
  (SELECT count(*) FROM organization_roles) AS roles,
  (SELECT count(*) FROM organization_role_module_grants) AS grants`
const slugConflict = { error: { code: 'CONFLICT', message: 'Organization slug already exists' } }

it('rolls back each failed bootstrap write and makes the complete Organization available on retry', async () => {
  const { app, env, d1, headers, create } = await bootstrapFixture()
  await d1.prepare("UPDATE platform_modules SET available = (module_id <> 'flows')").run()
  const slug = 'bootstrap-retry'
  const baseline = (await d1.prepare(bootstrapCounts).all()).results

  // Native D1 rejects these inserts; keep the same slug throughout all failed attempts.
  for (const trigger of [
    "CREATE TRIGGER fail_bootstrap BEFORE INSERT ON organization BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
    "CREATE TRIGGER fail_bootstrap BEFORE INSERT ON member BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
    "CREATE TRIGGER fail_bootstrap BEFORE INSERT ON organization_modules BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
    "CREATE TRIGGER fail_bootstrap BEFORE INSERT ON organization_roles BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
    "CREATE TRIGGER fail_bootstrap BEFORE INSERT ON organization_role_module_grants BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
  ]) {
    await d1.prepare(trigger).run()
    const failed = await create(slug)
    expect(failed.status, trigger).toBe(500)
    expect(await failed.json(), trigger).toMatchObject({
      error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
    })
    expect((await d1.prepare(bootstrapCounts).all()).results, trigger).toEqual(baseline)
    await d1.prepare('DROP TRIGGER fail_bootstrap').run()
  }

  const retried = await create(slug)
  expect(retried.status).toBe(201)
  const { org, requestId } = (await retried.json()) as { org: { id: string }; requestId: string }
  expect(org).toEqual({
    id: expect.any(String),
    name: 'Bootstrap test',
    slug,
    kind: 'client',
    status: 'active',
    role: 'owner',
  })
  expect(requestId).toMatch(/^req_/)
  const location = `/api/orgs/${org.id}`
  expect(retried.headers.get('Location')).toBe(location)

  const members = await app.request(`${location}/members`, { headers }, env)
  expect(members.status).toBe(200)
  expect(await members.json()).toMatchObject({ members: [{ userId: 'user_solo', role: 'owner' }] })

  const modules = await d1
    .prepare(
      'SELECT module_id, enabled, locked, config_json FROM organization_modules WHERE organization_id = ? ORDER BY module_id',
    )
    .bind(org.id)
    .all()
  expect(modules.results).toEqual(
    ['comments', 'demo', 'tasks'].map((module_id) => ({
      module_id,
      enabled: 0,
      locked: 0,
      config_json: null,
    })),
  )

  const rolesResponse = await app.request(`${location}/roles`, { headers }, env)
  expect(rolesResponse.status).toBe(200)
  const { roles } = (await rolesResponse.json()) as {
    roles: Array<{
      key: string
      isSystem: boolean
      grants: Array<{ moduleId: string; access: string }>
    }>
  }
  expect(roles.every((role) => role.isSystem)).toBe(true)
  expect(
    Object.fromEntries(
      roles.map(({ key, grants }) => [
        key,
        Object.fromEntries(grants.map(({ moduleId, access }) => [moduleId, access])),
      ]),
    ),
  ).toEqual({
    owner: { comments: 'write', demo: 'write', flows: 'write', tasks: 'write' },
    admin: { comments: 'write', demo: 'write', flows: 'write', tasks: 'write' },
    member: { comments: 'write', demo: 'write', flows: 'disabled', tasks: 'write' },
    reader: { comments: 'read', demo: 'read', flows: 'disabled', tasks: 'read' },
  })

  const committed = (await d1.prepare(bootstrapCounts).all()).results
  const duplicate = await create(slug)
  expect(duplicate.status).toBe(409)
  expect(await duplicate.json()).toMatchObject(slugConflict)
  expect((await d1.prepare(bootstrapCounts).all()).results).toEqual(committed)
}, 30_000)

it('lets only one concurrent create claim a slug', async () => {
  const { create } = await bootstrapFixture()
  const responses = await Promise.all([create('concurrent-slug'), create('concurrent-slug')])
  expect(responses.map((response) => response.status).sort()).toEqual([201, 409])
  expect(await responses.find((response) => response.status === 409)!.json()).toMatchObject(
    slugConflict,
  )
}, 30_000)
