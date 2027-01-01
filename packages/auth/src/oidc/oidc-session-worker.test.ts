/** @vitest-environment node */
/** Two Apps and the Kit's own provider, each a separate Worker with its own D1 database. */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { build } from 'esbuild'
import { Miniflare, Response as WorkerResponse } from 'miniflare'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { unstable_splitSqlQuery } from 'wrangler'
import { cookies, oidcMigrations } from './oidc-test.fixture'

const ORIGINS = {
  issuer: 'https://auth.example.test',
  one: 'https://one.example.test',
  two: 'https://two.example.test',
}
type Name = keyof typeof ORIGINS
type AppName = Exclude<Name, 'issuer'>
const APPS = ['one', 'two'] as const
const MINUTE = 60_000
const DAY = 1440 * MINUTE
const CREDENTIALS = { email: 'user@example.test', password: crypto.randomUUID() }
const root = dirname(fileURLToPath(import.meta.url))

let miniflare: Miniflare
let subject: string
const clients: Partial<Record<AppName, string>> = {}
/** Hosts that do not answer, and the logout requests the Apps received. */
let down: Set<Name>
let notices: { app: AppName; body: string; status: number }[]

const byHost = (url: string) =>
  (Object.keys(ORIGINS) as Name[]).find((name) => ORIGINS[name] === new URL(url).origin)

async function bundle(entry: URL) {
  const result = await build({
    entryPoints: [fileURLToPath(entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*'],
  })
  return result.outputFiles[0].text
}

async function call(name: Name, url: string, init: Record<string, unknown> = {}) {
  const fetcher = await miniflare.getWorker(name)
  return fetcher.fetch(url, { redirect: 'manual', ...init })
}

const database = (name: Name) => miniflare.getD1Database('DB', name)

type Outbound = {
  url: string
  method: string
  headers: Iterable<[string, string]>
  text(): Promise<string>
}

/** The public network between the three Workers. */
async function network(request: Outbound) {
  const name = byHost(request.url)
  if (!name || down.has(name)) return new WorkerResponse(null, { status: 503 })
  const body = request.method === 'POST' ? await request.text() : undefined
  const response = await call(name, request.url, {
    method: request.method,
    headers: {
      ...Object.fromEntries(request.headers),
      ...(name === 'issuer' ? {} : { 'x-test-client': clients[name] }),
    },
    body,
  })
  if (name !== 'issuer' && request.url.endsWith('/backchannel-logout')) {
    notices.push({ app: name, body: body ?? '', status: response.status })
  }
  return response
}

const postJson = (path: string, body: object, cookie = '') =>
  call('issuer', `${ORIGINS.issuer}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGINS.issuer, cookie },
    body: JSON.stringify(body),
  })

beforeAll(async () => {
  const worker = (name: Name, id: number, contents: string) => ({
    config: {
      name,
      compatibilityDate: '2026-07-01',
      compatibilityFlags: ['nodejs_compat'],
      triggers: [{ type: 'fetch' as const, pattern: `${new URL(ORIGINS[name]).host}/*` }],
      env: {
        OIDC_ENABLED: { type: 'json' as const, value: true },
        ORIGIN: { type: 'json' as const, value: ORIGINS[name] },
        DB: { type: 'd1' as const, name, id: `00000000-0000-0000-0000-00000000004${id}` },
      },
      manifest: {
        mainModule: 'worker.mjs',
        modulesRoot: root,
        modules: { 'worker.mjs': { type: 'esm' as const, contents } },
      },
    },
    dev: { outboundService: { type: 'fetcher' as const, handler: network } },
  })
  const app = await bundle(new URL('./oidc-tracked-app.fixture.ts', import.meta.url))
  miniflare = new Miniflare({
    workers: [
      worker('issuer', 1, await bundle(new URL('./oidc-worker.fixture.ts', import.meta.url))),
      worker('one', 2, app),
      worker('two', 3, app),
    ],
  })
  down = new Set()
  notices = []
  for (const name of ['issuer', ...APPS] as const) {
    const db = await database(name)
    const sets =
      name === 'issuer'
        ? []
        : ['0044_oidc_subjects.sql', '0045_oidc_sessions.sql', '0047_oidc_session_auth_time.sql']
    for (const file of [...oidcMigrations(name === 'issuer'), ...sets]) {
      const statements = unstable_splitSqlQuery(readKitSchemaSql(file))
      await db.batch(statements.map((statement) => db.prepare(statement)))
    }
  }
  const signup = await postJson('/api/auth/sign-up/email', { name: 'Example', ...CREDENTIALS })
  subject = ((await signup.json()) as { user: { id: string } }).user.id
  for (const name of APPS) {
    const registered = (await (
      await call('issuer', `${ORIGINS.issuer}/__test/register?app=${ORIGINS[name]}`, {
        headers: { cookie: cookies(signup) },
      })
    ).json()) as { client_id: string; client_secret: string }
    clients[name] = JSON.stringify({
      clientId: registered.client_id,
      clientSecret: registered.client_secret,
    })
    const db = await database(name)
    await db.batch([
      db.prepare(
        `INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('u-${name}', 'Local', '${name}@example.test', 0, 0)`,
      ),
      db
        .prepare('INSERT INTO oidc_subject (issuer, subject, user_id) VALUES (?, ?, ?)')
        .bind(`${ORIGINS.issuer}/api/auth`, subject, `u-${name}`),
    ])
  }
}, 60_000)

beforeEach(async () => {
  down = new Set()
  notices = []
  // Sessions left by another test would send their own notices.
  await (await database('issuer')).prepare('DELETE FROM session').run()
})

afterAll(async () => {
  await miniflare?.dispose()
})

/** A browser: one cookie jar per host, following redirects as a person's navigation would. */
function browser() {
  const jars: Record<Name, Map<string, string>> = {
    issuer: new Map(),
    one: new Map(),
    two: new Map(),
  }
  const header = (name: Name) => [...jars[name]].map(([key, value]) => `${key}=${value}`).join('; ')
  const store = (name: Name, response: { headers: { getSetCookie(): string[] } }) => {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(';')
      const at = pair.indexOf('=')
      if (attributes.some((value) => /^\s*max-age=0$/i.test(value))) {
        jars[name].delete(pair.slice(0, at))
      } else jars[name].set(pair.slice(0, at), pair.slice(at + 1))
    }
  }
  return {
    async signInAtIssuer() {
      store('issuer', await postJson('/api/auth/sign-in/email', CREDENTIALS))
    },
    signOutAtIssuer: () => postJson('/api/auth/sign-out', {}, header('issuer')),
    cookie: header,
    /** Submits the issuer's login page that `visit` reached, and returns the App callback. */
    async signInAtLogin(query: string) {
      const response = await postJson(
        '/api/auth/sign-in/email',
        { ...CREDENTIALS, oauth_query: query },
        header('issuer'),
      )
      store('issuer', response)
      return new URL(((await response.json()) as { url: string }).url)
    },
    async visit(app: AppName, path: string, now = Date.now()) {
      let url = `${ORIGINS[app]}${path}`
      for (let hops = 0; hops < 8; hops += 1) {
        const name = byHost(url)
        if (!name || down.has(name)) return { status: 0, text: 'unreachable', path: url, query: '' }
        const response = await call(name, url, {
          headers: {
            cookie: header(name),
            accept: 'text/html',
            ...(name === 'issuer'
              ? {}
              : { 'x-test-client': clients[name], 'x-test-now': String(now) }),
          },
        })
        store(name, response)
        const location = response.headers.get('location')
        if (!location) {
          const { pathname, search } = new URL(url)
          return {
            status: response.status,
            text: await response.text(),
            path: pathname,
            query: search.slice(1),
          }
        }
        url = new URL(location, url).href
      }
      throw new Error('too many redirects')
    },
  }
}

async function signedIn() {
  const person = browser()
  await person.signInAtIssuer()
  for (const app of APPS) {
    expect(await person.visit(app, '/start?returnTo=/app/page')).toMatchObject({
      status: 200,
      path: '/app/page',
    })
  }
  return person
}

async function received(count: number) {
  await expect.poll(() => notices.length, { timeout: 5000 }).toBe(count)
}

it('closes one browser in both Apps and leaves the other browser and the account alone', async () => {
  const [laptop, phone] = [await signedIn(), await signedIn()]
  const account = async (app: AppName) =>
    (await database(app)).prepare('SELECT * FROM user').first()
  const before = await Promise.all(APPS.map(account))
  expect((await laptop.signOutAtIssuer()).status).toBe(200)
  await received(2)
  expect(notices.map(({ app, status }) => [app, status]).sort()).toEqual([
    ['one', 200],
    ['two', 200],
  ])
  for (const app of APPS) {
    expect((await laptop.visit(app, '/app/page')).status).toBe(401)
    expect((await phone.visit(app, '/app/page')).status).toBe(200)
  }
  // The credential generation carries API keys and hosted grants; a browser logout leaves it.
  expect(await Promise.all(APPS.map(account))).toEqual(before)
})

it('reconciles an App that missed the notice when its freshness runs out', async () => {
  const person = await signedIn()
  down.add('two')
  await person.signOutAtIssuer()
  await received(1)
  down.clear()
  const start = Date.now()
  expect((await person.visit('one', '/app/page')).status).toBe(401)
  expect((await person.visit('two', '/app/page', start + 14 * MINUTE)).status).toBe(200)
  // The issuer answers `login_required`; the App closes the session and the page asks for another.
  expect(await person.visit('two', '/app/page', start + 16 * MINUTE)).toMatchObject({
    status: 401,
    path: '/app/page',
  })
  expect((await person.visit('two', '/app/page', start)).status).toBe(401)
})

it('keeps the session another tab opened while an old check was running', async () => {
  const person = await signedIn()
  await (await database('issuer')).prepare('DELETE FROM session').run()
  const asking = await call('one', `${ORIGINS.one}/app/page`, {
    headers: {
      cookie: person.cookie('one'),
      'x-test-client': clients.one,
      'x-test-now': String(Date.now() + 16 * MINUTE),
    },
  })
  const issuerAnswer = await call('issuer', asking.headers.get('location') as string)
  expect(issuerAnswer.headers.get('location')).toContain('error=login_required')
  await person.signInAtIssuer()
  expect((await person.visit('one', '/start?returnTo=/app/page')).status).toBe(200)

  const current = person.cookie('one')
  const answered = await call('one', issuerAnswer.headers.get('location') as string, {
    headers: { cookie: `${current}; ${cookies(asking)}`, 'x-test-client': clients.one },
  })
  expect(answered.headers.get('location')).toBe(`${ORIGINS.one}/app/page`)
  expect(answered.headers.getSetCookie().map((cookie) => cookie.split('=')[0])).toEqual([
    cookies(asking).split('=')[0],
  ])
  expect((await person.visit('one', '/app/page')).status).toBe(200)
})

it('refuses for the time of an outage, privileged work first, then recovers the same session', async () => {
  const person = await signedIn()
  const validatedAt = Number((await person.visit('one', '/app/page')).text.split(' ')[1])
  const at = (path: string, minutes: number) =>
    person.visit('one', path, validatedAt + minutes * MINUTE)
  down.add('issuer')
  expect((await at('/app/page', 10)).status).toBe(200)
  expect(await at('/app/privileged', 10)).toMatchObject({ status: 503, text: 'unavailable' })
  // Failed checks changed nothing: the limit still counts from the validation.
  expect((await at('/app/page', 14.99)).text).toBe(`fresh ${validatedAt}`)
  expect((await at('/app/page', 15)).status).toBe(503)
  down.clear()
  const recovered = validatedAt + 20 * MINUTE
  expect(await at('/app/privileged', 20)).toMatchObject({ status: 200, text: `fresh ${recovered}` })
  expect((await at('/app/page', 34)).text).toBe(`fresh ${recovered}`)
  // The other App keeps its own freshness.
  expect((await person.visit('two', '/app/page')).text).not.toContain(String(recovered))
  // No validation extends the absolute lifetime.
  expect(await at('/app/page', 481)).toMatchObject({ status: 401, text: 'expired' })
})

it('keeps old sessions ended after a suspension is lifted, and new ones open', async () => {
  const person = await signedIn()
  const old = person.cookie('one')
  const suspend = await postJson('/__test/logout', { userId: subject })
  expect(suspend.status).toBe(200)
  const issuer = await database('issuer')
  await issuer.prepare('UPDATE user SET disabled = 1').run()
  await received(2)
  expect((await person.visit('one', '/start?returnTo=/app/page')).path).toBe('/login')

  await issuer.prepare('UPDATE user SET disabled = 0').run()
  await person.signInAtIssuer()
  expect((await person.visit('one', '/start?returnTo=/app/page')).status).toBe(200)
  // The suspension's notice arrives again, after the new sign-in.
  const [notice] = notices.filter(({ app }) => app === 'one')
  const repeated = await call('one', `${ORIGINS.one}/backchannel-logout`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-test-client': clients.one,
    },
    body: notice.body,
  })
  expect(repeated.status).toBe(200)
  expect((await person.visit('one', '/app/page')).status).toBe(200)
  const stale = await call('one', `${ORIGINS.one}/app/page`, {
    headers: { cookie: old, 'x-test-client': clients.one },
  })
  expect(stale.status).toBe(401)
})

/** Signs in at the issuer as if it were `days` ago, and returns the deadline in both Apps. */
async function authenticatedAgo(person: ReturnType<typeof browser>, days: number) {
  await person.signInAtIssuer()
  const at = Date.now() - days * DAY
  const issuer = await database('issuer')
  await issuer.prepare('UPDATE session SET created_at = ?').bind(at).run()
  // The claim is in whole seconds.
  return Math.floor(at / 1000) * 1000 + 30 * DAY
}

it('gives an App opened on day 29 the one day left, then asks for a new authentication', async () => {
  const person = browser()
  const deadline = await authenticatedAgo(person, 29)
  for (const app of APPS) {
    expect((await person.visit(app, '/start?returnTo=/app/long')).status).toBe(200)
    // The page revalidates here, without showing anything.
    expect(await person.visit(app, '/app/long', deadline - 1)).toMatchObject({
      status: 200,
      text: `fresh ${deadline - 1}`,
      path: '/app/long',
    })
  }
  // The issuer session is still open, yet each visit stops at its login page.
  for (const app of [...APPS, ...APPS]) {
    expect((await person.visit(app, '/app/long', deadline)).path).toBe('/login')
  }
  const issuer = await database('issuer')
  expect(await issuer.prepare('SELECT count(*) AS n FROM session').first()).toEqual({ n: 1 })
  const { query } = await person.visit('one', '/app/long', deadline)
  const callback = await person.signInAtLogin(query)
  expect(await person.visit('one', `${callback.pathname}${callback.search}`)).toMatchObject({
    status: 200,
    path: '/app/long',
  })
  expect((await person.visit('one', '/app/long', deadline)).status).toBe(200)
})

it('stops at the login page when the authentication is already too old at admission', async () => {
  const person = browser()
  await authenticatedAgo(person, 31)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect((await person.visit('one', '/start?returnTo=/app/long')).path).toBe('/login')
  }
})

it('lets a person without a password sign out at the issuer, then sign in as usual', async () => {
  const person = browser()
  const deadline = await authenticatedAgo(person, 29)
  await person.visit('one', '/start?returnTo=/app/long')
  expect((await person.visit('one', '/app/long', deadline)).path).toBe('/login')
  // Even when the App misses the notice.
  down.add('one')
  await person.signOutAtIssuer()
  await person.signInAtIssuer()
  // What a passkey or social sign-in leaves: a session without password evidence.
  const issuer = await database('issuer')
  await issuer.prepare('DELETE FROM oidc_session_authentication').run()
  down.clear()
  expect((await person.visit('one', '/start?returnTo=/app/long')).path).toBe('/app/long')
  expect((await person.visit('one', '/app/long', deadline)).status).toBe(200)
})

it('opens no session when the logout arrives during admission', async () => {
  const person = await signedIn()
  const started = await call('two', `${ORIGINS.two}/start?returnTo=/app/page`, {
    headers: { 'x-test-client': clients.two },
  })
  const answer = await call('issuer', started.headers.get('location') as string, {
    headers: { cookie: person.cookie('issuer') },
  })
  await person.signOutAtIssuer()
  await received(2)
  const callback = await call('two', answer.headers.get('location') as string, {
    headers: { cookie: cookies(started), 'x-test-client': clients.two },
  })
  // The issuer refuses the code of an ended session, so no session opens.
  expect(callback.status).toBe(403)
  expect(callback.headers.getSetCookie().join()).not.toContain('session_token')
})
