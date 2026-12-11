import { EventEmitter, once } from 'node:events'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { build } from 'esbuild'
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from 'jose'
import { Miniflare, Response as MiniflareResponse } from 'miniflare'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { unstable_splitSqlQuery } from 'wrangler'
import { cookies, oidcMigrations, pkceFields } from './oidc-test.fixture'

const ORIGIN = 'https://auth.example.test'
const ISSUER = `${ORIGIN}/api/auth`
const REDIRECT = 'https://client.example.test/callback'
const LOGOUT_URI = 'https://client.example.test/backchannel-logout'
const VERIFIER = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~'
const CREDENTIALS = { email: 'user@example.test', password: crypto.randomUUID() }
type Client = { client_id: string; client_secret: string }
type OutboundRequest = Pick<Request, 'url' | 'method' | 'text'>
const root = dirname(fileURLToPath(import.meta.url))

let miniflare: Miniflare | undefined
let workers: { enabled: Worker; disabled: Worker }
let onOutbound: ((request: OutboundRequest) => Promise<void>) | undefined
let dirty: Worker | undefined

async function createMode(runtime: Miniflare, name: string, oidc: boolean) {
  const fetcher = await runtime.getWorker(name)
  const databases = [
    await runtime.getD1Database('DB', name),
    await runtime.getD1Database('DB_SECONDARY', name),
  ]
  for (const migration of oidcMigrations(oidc)) {
    const statements = unstable_splitSqlQuery(readKitSchemaSql(migration))
    for (const db of databases) await db.batch(statements.map((sql) => db.prepare(sql)))
  }

  const db = databases[0]
  const tables = await db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'",
    )
    .all<{ name: string }>()
  const names = new Set(tables.results.map(({ name }) => name))
  const ordered: string[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const quote = (table: string) => '"' + table.replaceAll('"', '""') + '"'
  async function visit(table: string): Promise<void> {
    if (visited.has(table)) return
    if (visiting.has(table)) throw new Error('Cyclic foreign keys involving ' + table)
    visiting.add(table)
    const keys = await db
      .prepare('PRAGMA foreign_key_list(' + quote(table) + ')')
      .all<{ table: string }>()
    for (const key of keys.results) {
      if (key.table !== table && names.has(key.table)) await visit(key.table)
    }
    visiting.delete(table)
    visited.add(table)
    ordered.push(table)
  }
  for (const table of names) await visit(table)
  const deletes = ordered.reverse().map((table) => 'DELETE FROM ' + quote(table))
  const reset = databases.map((database) => ({
    database,
    statements: deletes.map((sql) => database.prepare(sql)),
  }))
  return {
    dispatchFetch: fetcher.fetch.bind(fetcher),
    getD1Database: (binding: string) => runtime.getD1Database(binding, name),
    reset,
  }
}

type Worker = Awaited<ReturnType<typeof createMode>>

beforeAll(async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('./oidc-worker.fixture.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*'],
  })
  const modes = [
    { name: 'oidc-enabled', oidc: true, primary: '1', secondary: '2' },
    { name: 'oidc-disabled', oidc: false, primary: '3', secondary: '4' },
  ]
  const runtime = new Miniflare({
    workers: modes.map(({ name, oidc, primary, secondary }) => ({
      config: {
        name,
        compatibilityDate: '2026-07-01',
        compatibilityFlags: ['nodejs_compat'],
        // Permit the fixture origin through Miniflare's internal service-binding proxy.
        triggers: oidc ? [{ type: 'fetch' as const, pattern: 'auth.example.test/*' }] : [],
        env: {
          OIDC_ENABLED: { type: 'json' as const, value: oidc },
          DB: { type: 'd1' as const, name, id: '00000000-0000-0000-0000-00000000000' + primary },
          DB_SECONDARY: {
            type: 'd1' as const,
            name: name + '-secondary',
            id: '00000000-0000-0000-0000-00000000000' + secondary,
          },
        },
        manifest: {
          mainModule: 'worker.mjs',
          modulesRoot: root,
          modules: { 'worker.mjs': { type: 'esm' as const, contents: bundle.outputFiles[0].text } },
        },
      },
      dev: {
        outboundService: {
          type: 'fetcher' as const,
          handler: async (request: OutboundRequest) => {
            await onOutbound?.(request)
            return new MiniflareResponse(null, { status: 200 })
          },
        },
      },
    })),
  })
  try {
    workers = {
      enabled: await createMode(runtime, modes[0].name, true),
      disabled: await createMode(runtime, modes[1].name, false),
    }
    miniflare = runtime
  } catch (error) {
    await runtime.dispose()
    throw error
  }
}, 30_000)

afterAll(async () => {
  if (miniflare) await miniflare.dispose()
})

beforeEach(async () => {
  if (!dirty) return
  for (const { database, statements } of dirty.reset) {
    if (statements.length) await database.batch(statements)
  }
  dirty = undefined
}, 30_000)

async function withWorker(
  oidc: boolean,
  run: (worker: Worker) => Promise<void>,
  options: {
    onOutbound?: (request: OutboundRequest) => Promise<void>
  } = {},
) {
  const worker = oidc ? workers.enabled : workers.disabled
  dirty = worker
  onOutbound = options.onOutbound
  try {
    await run(worker)
  } finally {
    onOutbound = undefined
  }
}

function postJson(worker: Worker, path: string, body: object) {
  return worker.dispatchFetch(`${ISSUER}/${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify(body),
  })
}

function sessionCookie(response: MiniflareResponse) {
  const cookie = cookies(response)
  expect(cookie).not.toBe('')
  return cookie
}

async function signup(worker: Worker) {
  const response = await postJson(worker, 'sign-up/email', { name: 'Example User', ...CREDENTIALS })
  expect(response.status).toBe(200)
  const { user } = (await response.json()) as { user: { id: string } }
  return { user, cookie: sessionCookie(response) }
}

async function register(worker: Worker, cookie: string, headers?: Record<string, string>) {
  const response = await worker.dispatchFetch(`${ORIGIN}/__test/register`, {
    headers: { cookie, ...headers },
  })
  expect(response.status).toBe(200)
  const client = (await response.json()) as Client
  expect(client.client_secret).toBeTruthy()
  return client
}

async function authorize(
  worker: Worker,
  clientId: string,
  cookie: string,
  freshness?: { prompt: 'login' } | { max_age: string },
  headers?: Record<string, string>,
) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: 'openid email profile',
    ...(await pkceFields(VERIFIER)),
    nonce: 'worker-test-nonce',
    state: 'worker-test-state',
    ...freshness,
  })
  return worker.dispatchFetch(`${ISSUER}/oauth2/authorize?${query}`, {
    headers: { cookie, accept: 'text/html', ...headers },
    redirect: 'manual',
  })
}

async function continuation(response: MiniflareResponse) {
  if (response.status === 302) {
    const location = response.headers.get('location')
    expect(location).toBeTruthy()
    return new URL(location!, ORIGIN)
  }
  expect(response.status).toBe(200)
  const body = (await response.json()) as { redirect: boolean; url: string }
  expect(body.redirect).toBe(true)
  return new URL(body.url, ORIGIN)
}

async function exchangeCode(worker: Worker, client: Client, callback: URL) {
  expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT)
  expect(callback.searchParams.get('state')).toBe('worker-test-state')
  const code = callback.searchParams.get('code')
  expect(code).toBeTruthy()
  const token = await worker.dispatchFetch(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code as string,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
  })
  expect(token.status).toBe(200)
  expect(await token.json()).toMatchObject({
    access_token: expect.any(String),
    id_token: expect.any(String),
  })
}

it('delivers signed back-channel logout and revokes legacy BLOB-scoped refresh tokens on Workers', async () => {
  const deliveries: { url: string; method: string; body: string }[] = []
  const events = new EventEmitter()
  const deliveryReceived = once(events, 'delivered')
  async function onOutbound(request: OutboundRequest) {
    if (new URL(request.url).pathname === '/__test/background-complete') {
      events.emit('delivered')
    } else {
      deliveries.push({ url: request.url, method: request.method, body: await request.text() })
    }
  }
  await withWorker(
    true,
    async (miniflare) => {
      const db = await miniflare.getD1Database('DB')
      const { user, cookie } = await signup(miniflare)
      expect(
        await db.prepare('SELECT session_id FROM oidc_session_authentication').first(),
      ).toBeNull()
      const client = await register(miniflare, cookie)
      const authorization = await authorize(miniflare, client.client_id, cookie)
      await exchangeCode(miniflare, client, await continuation(authorization))
      const storedClient = await db
        .prepare('SELECT disabled, backchannel_logout_uri FROM oauth_client WHERE client_id = ?')
        .bind(client.client_id)
        .first<{ disabled: number | null; backchannel_logout_uri: string | null }>()
      expect(storedClient).toMatchObject({ backchannel_logout_uri: LOGOUT_URI })
      expect(storedClient?.disabled ?? 0).toBe(0)
      // D1 returns a BLOB as bytes. String coercion of this one-byte value parses as a JSON number.
      await db
        .prepare(
          `INSERT INTO oauth_refresh_token
           (id, token, client_id, session_id, user_id, expires_at, created_at, scopes)
         SELECT 'legacy-refresh', 'legacy-refresh-value', client_id, session_id, user_id,
                expires_at, created_at, X'31'
         FROM oauth_access_token WHERE user_id = ? AND client_id = ? AND session_id IS NOT NULL`,
        )
        .bind(user.id, client.client_id)
        .run()
      const logout = await miniflare.dispatchFetch(`${ORIGIN}/__test/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: user.id }),
      })
      expect(await logout.json()).toEqual({ success: true, truncated: false, backgroundTasks: 1 })
      expect(logout.status).toBe(200)
      await deliveryReceived
      const refresh = await db
        .prepare(
          "SELECT typeof(scopes) AS storage, revoked FROM oauth_refresh_token WHERE id = 'legacy-refresh'",
        )
        .first<{ storage: string; revoked: number | null }>()
      expect(refresh).toMatchObject({ storage: 'blob', revoked: expect.any(Number) })
      expect(deliveries).toHaveLength(1)
      expect(deliveries[0]).toMatchObject({ url: LOGOUT_URI, method: 'POST' })
      const logoutToken = new URLSearchParams(deliveries[0].body).get('logout_token')
      expect(logoutToken).toBeTruthy()
      const jwksResponse = await miniflare.dispatchFetch(`${ISSUER}/jwks`)
      const jwks = (await jwksResponse.json()) as JSONWebKeySet
      const { payload, protectedHeader } = await jwtVerify(
        logoutToken as string,
        createLocalJWKSet(jwks),
        {
          issuer: ISSUER,
          audience: client.client_id,
          algorithms: ['RS256'],
        },
      )
      expect(protectedHeader.alg).toBe('RS256')
      expect(payload).toMatchObject({
        sub: user.id,
        events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
      })
      expect(payload.jti).toEqual(expect.any(String))
      expect(payload.nonce).toBeUndefined()
    },
    { onOutbound },
  )
}, 30_000)

it('completes fresh authorization in the password request and cascades proof on session deletion', async () => {
  await withWorker(true, async (worker) => {
    const db = await worker.getD1Database('DB')
    const { user, cookie } = await signup(worker)
    const signupSession = await db.prepare('SELECT id FROM session').first<string>('id')
    expect(signupSession).toBeTruthy()
    const client = await register(worker, cookie)
    const login = await continuation(
      await authorize(worker, client.client_id, cookie, { prompt: 'login' }),
    )
    expect(`${login.origin}${login.pathname}`).toBe(`${ORIGIN}/login`)
    expect(login.searchParams.get('sig')).toBeTruthy()
    expect(login.searchParams.has('code')).toBe(false)
    const signedIn = await postJson(worker, 'sign-in/email', {
      ...CREDENTIALS,
      oauth_query: login.search.slice(1),
    })
    // Sign-in itself returns the RP callback; there is no follow-up authorize or consent request.
    await exchangeCode(worker, client, await continuation(signedIn))
    const selected = await db
      .prepare(
        `SELECT session.id, session.created_at FROM oauth_access_token
         JOIN session ON session.id = oauth_access_token.session_id
         WHERE oauth_access_token.user_id = ? AND oauth_access_token.client_id = ?`,
      )
      .bind(user.id, client.client_id)
      .first<{ id: string; created_at: number }>()
    if (!selected) throw new Error('No live session linked to the exchanged access token')
    expect(selected.id).not.toBe(signupSession)
    const evidence = await db.prepare('SELECT * FROM oidc_session_authentication').all()
    expect(evidence.results).toEqual([
      { session_id: selected.id, method: 'password', authenticated_at: selected.created_at },
    ])
    // Delete through D1, not an auth endpoint, to exercise the migration's foreign key.
    await db.prepare('DELETE FROM session WHERE id = ?').bind(selected.id).run()
    expect(
      await db.prepare('SELECT session_id FROM oidc_session_authentication').first(),
    ).toBeNull()
  })
}, 30_000)

it('creates ordinary signup and password sessions on Workers with only base auth migrations', async () => {
  await withWorker(false, async (worker) => {
    const { user, cookie } = await signup(worker)
    const signedIn = await postJson(worker, 'sign-in/email', CREDENTIALS)
    expect(signedIn.status).toBe(200)
    for (const session of [cookie, sessionCookie(signedIn)]) {
      const response = await worker.dispatchFetch(`${ISSUER}/get-session`, {
        headers: { cookie: session },
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ user: { id: user.id } })
    }
  })
}, 30_000)

it('uses only the selected D1 binding’s authentication evidence for identical password sessions', async () => {
  await withWorker(true, async (worker) => {
    const primary = await worker.getD1Database('DB')
    const secondary = await worker.getD1Database('DB_SECONDARY')
    const onSecondary = { 'x-test-database': 'secondary' }

    const { user } = await signup(worker)
    const signedIn = await postJson(worker, 'sign-in/email', CREDENTIALS)
    expect(signedIn.status).toBe(200)
    const cookie = sessionCookie(signedIn)
    const client = await register(worker, cookie)

    // Give the same signed cookie the same user and session identity in both databases.
    // Only the primary binding saw the password sign-in and has its proof.
    const [userRow] = await primary
      .prepare(
        'SELECT id, name, email, email_verified, created_at, updated_at, credential_generation FROM user WHERE id = ?',
      )
      .bind(user.id)
      .raw()
    const [sessionRow] = await primary
      .prepare(
        `SELECT s.id, s.user_id, s.token, s.created_at, s.updated_at, s.expires_at, s.credential_generation
         FROM session s JOIN oidc_session_authentication p ON p.session_id = s.id
         WHERE s.user_id = ?`,
      )
      .bind(user.id)
      .raw()
    if (!(userRow && sessionRow)) throw new Error('Missing user or password session')
    await secondary.batch([
      secondary
        .prepare(
          'INSERT INTO user (id, name, email, email_verified, created_at, updated_at, credential_generation) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(...userRow),
      secondary
        .prepare(
          'INSERT INTO session (id, user_id, token, created_at, updated_at, expires_at, credential_generation) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(...sessionRow),
    ])
    expect(
      await secondary.prepare('SELECT session_id FROM oidc_session_authentication').first(),
    ).toBeNull()

    const secondaryClient = await register(worker, cookie, onSecondary)
    // Keep the authorization request identical; the client secret is not used on this endpoint.
    await secondary
      .prepare('UPDATE oauth_client SET client_id = ? WHERE client_id = ?')
      .bind(client.client_id, secondaryClient.client_id)
      .run()

    for (const headers of [undefined, onSecondary]) {
      const ordinary = await continuation(
        await authorize(worker, client.client_id, cookie, undefined, headers),
      )
      expect(`${ordinary.origin}${ordinary.pathname}`).toBe(REDIRECT)
      expect(ordinary.searchParams.get('code')).toBeTruthy()
    }

    const freshness = { max_age: '60' }
    const proven = await continuation(await authorize(worker, client.client_id, cookie, freshness))
    expect(`${proven.origin}${proven.pathname}`).toBe(REDIRECT)
    expect(proven.searchParams.get('code')).toBeTruthy()

    const unproven = await continuation(
      await authorize(worker, client.client_id, cookie, freshness, onSecondary),
    )
    expect(`${unproven.origin}${unproven.pathname}`).toBe(`${ORIGIN}/login`)
    expect(unproven.searchParams.get('sig')).toBeTruthy()
    expect(unproven.searchParams.has('code')).toBe(false)
  })
}, 30_000)
