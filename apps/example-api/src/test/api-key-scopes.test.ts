import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiKeyPrefix, generateApiKey, hashApiKey } from '@kit/auth'
import { baMember } from '@kit/auth/schema'
import { countD1RoundTrips } from '@kit/db/testing'
import { describe, expect, it } from 'vitest'
import { keyScopeRoutes } from '../middleware/authorization'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { mintApiKey } from '../services/auth'
import {
  type ApiApp,
  bearerHeaders,
  createApiTestContext,
  createSeededDemoApi,
  loginCookie,
  seedDemoEnv,
  sessionHeaders,
} from './api-fixture'

const ORG = 'org_acme'
const full = ['read', 'write', 'admin'] as const

// Liveness and one-time ticket redemption are not consumers of browser/key identity.
const identityFreeRoutes = ['GET /health', 'POST /api/mcp-identity/ticket/redeem']
function undeclaredRoutes(app: ApiApp): Set<string> {
  const routes = new Set<string>()
  for (const route of app.routes) {
    if (route.method === 'ALL' || route.method === 'OPTIONS' || route.method === 'HEAD') continue
    if (!route.path.startsWith('/')) continue
    if (keyScopeRoutes.some((entry) => entry.method === route.method && entry.path === route.path))
      continue
    const path = route.path.replace(/:[^/]+/g, 'scope-probe').replace(/\*/g, 'scope-probe')
    const operation = `${route.method} ${path}`
    if (!identityFreeRoutes.includes(operation)) routes.add(operation)
  }
  return routes
}

describe('API key scopes over HTTP', () => {
  it('rejects a malformed Bearer without falling back to the session cookie', async () => {
    const { app, env } = await createSeededDemoApi({ seed: { notes: false, environment: 'test' } })
    const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    for (const withCookie of [false, true]) {
      const measured = countD1RoundTrips(env.DB)
      const headers = {
        ...sessionHeaders(withCookie ? cookie : ''),
        authorization: 'Bearer invalid',
      }
      const response = await app.request('/api/me', { headers }, { ...env, DB: measured.db })
      expect(response.status).toBe(401)
      // A valid browser cookie supplies one delegation check, not a fallback identity.
      expect(measured.count).toBe(withCookie ? 1 : 0)
    }
  })

  it('requires explicit valid scopes when creating a key', async () => {
    const { app, env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    const create = (scopes?: unknown) =>
      app.request(
        '/api/keys',
        {
          method: 'POST',
          headers: sessionHeaders(cookie),
          body: JSON.stringify({
            organizationId: ORG,
            ...(scopes === undefined ? {} : { scopes }),
          }),
        },
        env,
      )
    for (const invalid of [undefined, [], ['unknown'], ['read', 'unknown']]) {
      expect((await create(invalid)).status).toBe(400)
    }
    expect((await create(['read'])).status).toBe(200)
  })

  it('stores and enforces selected key surfaces while retaining legacy REST access', async () => {
    const { app, env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    const create = (surfaces?: unknown) =>
      app.request(
        '/api/keys',
        {
          method: 'POST',
          headers: sessionHeaders(cookie),
          body: JSON.stringify({
            organizationId: ORG,
            scopes: ['read'],
            ...(surfaces === undefined ? {} : { surfaces }),
          }),
        },
        env,
      )
    for (const invalid of [[], ['other'], ['rest', 'other'], null]) {
      expect((await create(invalid)).status).toBe(400)
    }
    const minted = []
    for (const surfaces of [undefined, ['mcp'], ['rest', 'mcp']]) {
      const response = await create(surfaces)
      expect(response.status).toBe(200)
      minted.push((await response.json()) as { id: string; key: string })
    }
    const [rest, mcp, both] = minted
    const get = (key: string) =>
      app.request(`/api/orgs/${ORG}`, { headers: bearerHeaders(key) }, env)
    expect((await get(rest.key)).status).toBe(200)
    expect((await get(mcp.key)).status).toBe(403)
    expect((await get(both.key)).status).toBe(200)
    const stored = (await env.DB.prepare('SELECT scopes FROM api_keys WHERE id = ?')
      .bind(rest.id)
      .all()) as { results: { scopes: string }[] }
    expect(stored.results).toEqual([{ scopes: 'read,surface:rest' }])
    const audit = (await env.DB.prepare(
      "SELECT target_id, meta_json FROM audit_events WHERE action = 'api_key.create'",
    ).all()) as { results: { target_id: string; meta_json: string }[] }
    for (const [id, surfaces] of [
      [rest.id, ['rest']],
      [mcp.id, ['mcp']],
      [both.id, ['rest', 'mcp']],
    ] as const) {
      const event = audit.results.find((row) => row.target_id === id)
      expect(event).toBeDefined()
      expect(JSON.parse(event?.meta_json ?? 'null')).toEqual({ scopes: ['read'], surfaces })
    }

    const legacy = generateApiKey()
    await env.DB.prepare(`INSERT INTO api_keys
      (id, key_hash, key_prefix, subject, organization_id, scopes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        'legacy-surface',
        await hashApiKey(legacy),
        apiKeyPrefix(legacy),
        'user_staff',
        ORG,
        'read',
        1,
      )
      .run()
    expect((await get(legacy)).status).toBe(200)
    const response = await app.request('/api/keys', { headers: sessionHeaders(cookie) }, env)
    expect(response.status).toBe(200)
    const { keys } = (await response.json()) as {
      keys: { id: string; scopes: string[]; surfaces: string[] }[]
    }
    for (const [id, surfaces] of [
      [rest.id, ['rest']],
      [mcp.id, ['mcp']],
      [both.id, ['rest', 'mcp']],
      ['legacy-surface', ['rest']],
    ] as const) {
      expect(keys.find((key) => key.id === id)).toMatchObject({ scopes: ['read'], surfaces })
    }
    const keyList = await app.request('/api/keys', { headers: bearerHeaders(rest.key) }, env)
    expect(keyList.status).toBe(200)
    const keyBody = (await keyList.json()) as { keys: { id: string; surfaces: string[] }[] }
    expect(keyBody.keys.find((key) => key.id === rest.id)?.surfaces).toEqual(['rest'])
  })

  it('enforces independent read, write and admin scopes and organization binding', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { notes: true, environment: 'test' },
    })
    const key = async (scopes: ('read' | 'write' | 'admin')[]) =>
      (await mintApiKey(db, 'user_staff', { organizationId: ORG, scopes })).key
    const read = await key(['read'])
    const write = await key(['write'])
    const admin = await key(['admin'])
    const all = await key([...full])
    const get = (token: string, org = ORG) =>
      app.request(`/api/orgs/${org}`, { headers: bearerHeaders(token) }, env)
    const post = (token: string, org = ORG) =>
      app.request(
        '/api/tasks',
        {
          method: 'POST',
          headers: bearerHeaders(token, org),
          body: JSON.stringify({ title: 'Scoped task', boardKey: 'main', visibility: 'shared' }),
        },
        env,
      )
    const patch = (token: string) =>
      app.request(
        '/api/orgs/org_acme/modules/tasks',
        {
          method: 'PATCH',
          headers: bearerHeaders(token),
          body: JSON.stringify({ enabled: true }),
        },
        env,
      )

    expect((await get(read)).status).toBe(200)
    expect((await get(write)).status).toBe(403)
    expect((await get(admin)).status).toBe(403)
    expect((await post(read)).status).toBe(403)
    expect((await post(admin)).status).toBe(403)
    expect((await post(write)).status).toBe(201)
    expect((await patch(read)).status).toBe(403)
    expect((await patch(write)).status).toBe(403)
    expect((await patch(admin)).status).toBe(200)
    expect((await get(all, 'org_beta')).status).toBe(403)
    expect((await post(all, 'org_beta')).status).toBe(403)
  })

  it('does not let scopes elevate the subject beyond its organization role', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { notes: true, environment: 'test' },
    })
    await db.insert(baMember).values({
      id: 'scope_reader_acme',
      organizationId: ORG,
      userId: 'user_team_reader',
      role: 'reader',
      createdAt: new Date(),
    })
    const { key } = await mintApiKey(db, 'user_team_reader', {
      organizationId: ORG,
      scopes: [...full],
    })
    const headers = bearerHeaders(key, ORG)
    expect((await app.request('/api/orgs/org_acme', { headers }, env)).status).toBe(200)
    expect(
      (
        await app.request(
          '/api/tasks',
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ title: 'Forbidden', boardKey: 'main', visibility: 'shared' }),
          },
          env,
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request(
          '/api/orgs/org_acme/modules/tasks',
          {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ enabled: true }),
          },
          env,
        )
      ).status,
    ).toBe(403)
  })

  it('refuses an organization delete with an admin-scoped member key without changing the organization', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { notes: true, environment: 'test' },
    })
    const membership = await env.DB.prepare(
      'SELECT role FROM member WHERE organization_id = ? AND user_id = ?',
    )
      .bind(ORG, 'user_team_owner')
      .first()
    expect(membership).toEqual({ role: 'member' })
    const before = await env.DB.prepare('SELECT * FROM organization WHERE id = ?').bind(ORG).first()
    expect(before).toBeTruthy()
    const { key } = await mintApiKey(db, 'user_team_owner', {
      organizationId: ORG,
      scopes: ['admin'],
    })
    const response = await app.request(
      '/api/auth/organization/delete',
      {
        method: 'POST',
        headers: bearerHeaders(key, ORG),
        body: JSON.stringify({ organizationId: ORG }),
      },
      env,
    )
    expect(response.status).toBe(403)
    const after = await env.DB.prepare('SELECT * FROM organization WHERE id = ?').bind(ORG).first()
    expect(after).toEqual(before)
  })

  it('denies every registered route without a key scope declaration', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { notes: true, environment: 'test' },
    })
    const { key } = await mintApiKey(db, 'user_staff', { organizationId: ORG, scopes: [...full] })
    const routes = undeclaredRoutes(app)
    expect(routes.size).toBeGreaterThan(0)
    for (const route of routes) {
      const [method, path] = route.split(' ') as [string, string]
      const response = await app.request(
        path,
        {
          method,
          headers: bearerHeaders(key, ORG),
          ...(method === 'GET' ? {} : { body: '{}' }),
        },
        env,
      )
      // The ticket route reads only `session(c)`, which answers a key as a non-session; the
      // App then refuses the Bearer as unauthenticated.
      const status = route === 'GET /api/mcp-identity/ticket' ? 401 : 403
      expect(response.status, route).toBe(status)
    }
  })
})

describe('legacy API key scope migration', () => {
  it('backfills existing keys with all three independent scopes', async () => {
    const { app, env } = createApiTestContext({ through: '0025_account_state.sql' })
    const migrations = join(dirname(fileURLToPath(import.meta.url)), '../../migrations')
    await env.DB.exec(readFileSync(join(migrations, '0029_credential_generation.sql'), 'utf8'))
    await seedDemoEnv(env, { notes: true, environment: 'test' })
    const key = generateApiKey()
    await env.DB.prepare(`INSERT INTO api_keys
      (id, key_hash, key_prefix, subject, organization_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .bind('legacy', await hashApiKey(key), apiKeyPrefix(key), 'user_staff', ORG, 1)
      .run()
    await env.DB.exec(readFileSync(join(migrations, '0026_api_keys_scopes.sql'), 'utf8'))
    const row = await env.DB.prepare('SELECT scopes FROM api_keys WHERE id = ?')
      .bind('legacy')
      .first()
    expect(row).toEqual({ scopes: 'read,write,admin' })
    const headers = bearerHeaders(key, ORG)
    expect((await app.request('/api/orgs/org_acme', { headers }, env)).status).toBe(200)
    expect(
      (
        await app.request(
          '/api/tasks',
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ title: 'Migrated key', boardKey: 'main', visibility: 'shared' }),
          },
          env,
        )
      ).status,
    ).toBe(201)
    expect(
      (
        await app.request(
          '/api/orgs/org_acme/modules/tasks',
          {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ enabled: true }),
          },
          env,
        )
      ).status,
    ).toBe(200)
  })
})
