import {
  type ApiKeyScope,
  type ApiKeySurface,
  apiKeyPrefix,
  encodeApiKeyScopes,
  generateApiKey,
  hashApiKey,
} from '@kit/auth'
import { createRequestAuthorization } from '@kit/auth/hono'
import { newRequestId, toApiErrorBody } from '@kit/core'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import {
  createToolCatalogue,
  handleWhoamiFromMcpIdentity,
  PublicToolError,
  toolRefusal,
} from '../index'
import { createHostedMcpWorker } from './create-worker'
import type { HostedMcpEnv } from './env'
import type { MemoryKv } from './memory-kv.test-support'
import { fixture, USER } from './oauth-fixture.test-support'
import { call, type Reply } from './organization-tool.test-support'

vi.mock('./grant-write-window', () => ({ waitForGrantWriteWindow: async () => {} }))

const ORIGIN = 'http://127.0.0.1:8788'
const ORG = 'org_bound'
const OTHER = 'org_other'
const MODULE = 'notes'
const KEY_TABLE = [
  '0001_init.sql',
  '0002_api_keys_prefix.sql',
  '0008_api_keys_organization.sql',
  '0015_api_keys_org_not_null.sql',
  '0026_api_keys_scopes.sql',
]
/** Paths beginning `/mcp-key/`: a trailing slash, a sub-path and a doubled trailing slash. */
const UNDER_KEY_ROUTE = ['/mcp-key/', '/mcp-key/x', '/mcp-key//']

type Env = { Bindings: HostedMcpEnv }
type KeyOptions = {
  scopes?: ApiKeyScope[]
  surfaces?: ApiKeySurface[]
  /** A raw stored value, e.g. one written before surfaces existed. */
  stored?: string
  org?: string
  expiresAt?: number
}

function keyFixture(apiKeyBearer?: boolean, user = USER) {
  const app = new Hono<Env>()
  const keyScope = vi.fn(
    ({ method, path }: { method: string; path: string }, scopes: readonly ApiKeyScope[]) =>
      (method === 'GET' && scopes.includes('read')) ||
      (method === 'POST' && path === '/items' && scopes.includes('write')),
  )
  const authorization = createRequestAuthorization<Env>({
    db: (c) => c.env.DB,
    auth: () => undefined,
    modules: true,
    keyScope,
  })
  const entered = vi.fn<(op: string, org: string, method: string | undefined) => void>()
  const discovered = vi.fn<(...observed: unknown[]) => void>()
  const statuses: number[] = []
  // What Product middleware on the MCP transport sees in `Authorization`.
  const seenAuthorization: (string | null)[] = []
  app.onError((error, c) => {
    const { status, body } = toApiErrorBody(error, newRequestId())
    return c.json(body, status as ContentfulStatusCode)
  })
  authorization.hosted(app, () => {
    app.get('/items', authorization.requireModule(MODULE, 'read'), (c) => {
      const { identity, organization } = authorization.view(c)
      entered('read', organization!.id, identity?.method)
      return c.json({ org: organization!.id, method: identity?.method, subject: identity?.subject })
    })
    app.post('/items', authorization.requireModule(MODULE, 'write'), (c) => {
      const { identity, organization } = authorization.view(c)
      entered('write', organization!.id, identity?.method)
      // A Product write attributes its effect to the admitted identity, including the key's ID.
      return c.json({ written: organization!.id, identity })
    })
    app.get('/break-glass', authorization.requireOrgContext({ allowSuperAdmin: true }), (c) => {
      const { identity, organization } = authorization.view(c)
      entered('break-glass', organization!.id, identity?.method)
      return c.json({ org: organization!.id })
    })
    app.get('/discovery', authorization.requireAuth, (c) => {
      const { identity, organization } = authorization.view(c)
      discovered(organization, c.req.header('x-org-id'), c.req.header('authorization'))
      // This Product's discovery route offers the key's own binding, as on REST.
      return c.json({ id: identity?.method === 'api_key' ? identity.organizationId : null })
    })
  })
  const input = z.object({ organizationId: z.string().min(1).optional() })

  const f = fixture(
    undefined,
    {
      app,
      authorization,
      ...(apiKeyBearer !== undefined ? { apiKeyBearer } : {}),
      register(server, { identity, dispatch }) {
        if (!dispatch) throw new Error('Missing dispatch')
        server.getApp().use('/mcp', async (context, next) => {
          seenAuthorization.push(context.req.header('authorization') ?? null)
          await next()
        })
        async function run(method: 'GET' | 'POST', path: string, args: unknown) {
          const { organizationId } = input.parse(args)
          const response = await dispatch!.fetch({
            method,
            path,
            organizationId: organizationId ?? identity.apiKey?.organizationId ?? ORG,
          })
          statuses.push(response.status)
          if (response.status >= 500) throw new PublicToolError('UNAVAILABLE')
          if (!response.ok) return toolRefusal({ code: 'REFUSED' })
          return response.json()
        }
        createToolCatalogue([
          { name: 'list', description: 'Read', input, execute: (a) => run('GET', '/items', a) },
          { name: 'add', description: 'Write', input, execute: (a) => run('POST', '/items', a) },
          {
            name: 'peek',
            description: 'Break-glass read',
            input,
            execute: (a) => run('GET', '/break-glass', a),
          },
          {
            name: 'discover',
            description: 'Org-free discovery',
            input: z.object({}),
            execute: async () => {
              const response = await dispatch!.fetch({ method: 'GET', path: '/discovery' })
              statuses.push(response.status)
              return response.json()
            },
          },
          {
            name: 'whoami',
            description: 'Who is calling',
            input: z.object({}),
            execute: () => handleWhoamiFromMcpIdentity(identity),
          },
        ]).registerAll(server)
      },
    },
    user,
  )

  const { sqlite } = f.auth
  for (const migration of KEY_TABLE) sqlite.exec(readKitSchemaSql(migration))
  sqlite
    .prepare('INSERT INTO platform_modules (module_id, available, updated_at) VALUES (?, 1, 0)')
    .run(MODULE)
  for (const org of [ORG, OTHER]) {
    sqlite
      .prepare('INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, 0)')
      .run(org, org, org)
    sqlite
      .prepare(
        "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', 0)",
      )
      .run(`${org}_member`, org, user)
    sqlite
      .prepare(
        'INSERT INTO organization_modules (organization_id, module_id, enabled, updated_at) VALUES (?, ?, 1, 0)',
      )
      .run(org, MODULE)
    sqlite
      .prepare(
        "INSERT INTO organization_roles (id, organization_id, key, name, is_system, created_at) VALUES (?, ?, 'member', 'Member', 1, 0)",
      )
      .run(`${org}_role`, org)
    sqlite
      .prepare(
        "INSERT INTO organization_role_module_grants (role_id, module_id, access) VALUES (?, ?, 'write')",
      )
      .run(`${org}_role`, MODULE)
  }

  let keys = 0
  async function addKey(opts: KeyOptions = {}) {
    const key = generateApiKey()
    const id = `key_${++keys}`
    sqlite
      .prepare(
        'INSERT INTO api_keys (id, key_hash, key_prefix, subject, organization_id, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
      )
      .run(
        id,
        await hashApiKey(key),
        apiKeyPrefix(key),
        user,
        opts.org ?? ORG,
        opts.stored ?? encodeApiKeyScopes(opts.scopes ?? ['read'], opts.surfaces ?? ['mcp']),
        opts.expiresAt ?? null,
      )
    return { id, key }
  }

  function revoke(id: string) {
    sqlite.prepare('UPDATE api_keys SET revoked_at = 1 WHERE id = ?').run(id)
  }

  /** The same operation over REST, on the App the shell dispatches to. */
  function rest(method: 'GET' | 'POST', key: string, org = ORG, path = '/items') {
    return app.request(
      path,
      { method, headers: { authorization: `Bearer ${key}`, 'x-org-id': org } },
      { DB: f.auth.db as unknown as D1Database, OAUTH_KV: f.kv },
    )
  }

  /** A request on the dedicated key route, or `path`; `null` sends no `Authorization`. */
  function fetchKey(key: string | null, payload: unknown, extra?: HeadersInit, path = '/mcp-key') {
    const headers = new Headers(extra)
    if (key !== null) headers.set('authorization', `Bearer ${key}`)
    headers.set('content-type', 'application/json')
    if (!headers.has('accept')) headers.set('accept', 'application/json')
    const body = JSON.stringify(payload)
    return f.fetch(new Request(`${ORIGIN}${path}`, { method: 'POST', headers, body }))
  }

  async function tool(key: string, name: string, args: unknown = {}, headers?: HeadersInit) {
    const response = await fetchKey(key, call(1, name, args), headers)
    expect(response.status).toBe(200)
    return (await response.json()) as Reply
  }

  const kv = f.kv as unknown as MemoryKv
  const kvAccess = [
    vi.spyOn(kv, 'get'),
    vi.spyOn(kv, 'put'),
    vi.spyOn(kv, 'delete'),
    vi.spyOn(kv, 'list'),
  ]
  return {
    ...f,
    addKey,
    fetchKey,
    revoke,
    rest,
    tool,
    keyScope,
    entered,
    discovered,
    statuses,
    seenAuthorization,
    kvTouched: () => kvAccess.some((spy) => spy.mock.calls.length > 0) || kv.data.size > 0,
  }
}

function payload(reply: Reply): unknown {
  return JSON.parse(reply.result.content[0]!.text)
}

function expectRefused(reply: Reply) {
  expect(reply.result.isError).toBe(true)
  expect(payload(reply)).toEqual({ code: 'REFUSED' })
}

function expectKeyRefusal(response: Response, status: 401 | 403) {
  expect(response.status).toBe(status)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('www-authenticate')).toBe(
    status === 401 ? 'Bearer error="invalid_token"' : null,
  )
}

describe('hosted MCP key route with Organization-bound keys (apiKeyBearer)', () => {
  it.each([undefined, false, true])(
    'option %s: a Bearer sk_ on /mcp gets exactly the provider OAuth challenge',
    async (apiKeyBearer) => {
      const f = keyFixture(apiKeyBearer)
      const { key } = await f.addKey({ scopes: ['read', 'write'], surfaces: ['rest', 'mcp'] })
      const before = f.auth.budget.count
      const keyed = await f.fetchMcp(key, call(1, 'list'))
      const opaque = await f.fetchMcp('opaque-unissued-token', call(1, 'list'))
      expect(keyed.status).toBe(401)
      const challenge = keyed.headers.get('www-authenticate')
      expect(challenge).toContain(
        `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      )
      expect(challenge).toContain('error="invalid_token"')
      expect([...keyed.headers]).toEqual([...opaque.headers])
      expect(await keyed.text()).toBe(await opaque.text())
      expect(f.auth.budget.count).toBe(before)
      expect(f.counts()).toEqual({ registered: 0, executed: 0 })
      expect(f.entered).not.toHaveBeenCalled()
    },
  )

  it.each([undefined, false])(
    'off (%s): the key route and paths under it answer 404',
    async (apiKeyBearer) => {
      const f = keyFixture(apiKeyBearer)
      const { key } = await f.addKey({ scopes: ['read'], surfaces: ['rest', 'mcp'] })
      const before = f.auth.budget.count
      for (const path of ['/mcp-key', ...UNDER_KEY_ROUTE]) {
        for (const bearer of [key, null]) {
          const response = await f.fetchKey(bearer, call(1, 'list'), undefined, path)
          expect(response.status, path).toBe(404)
          expect(response.headers.get('www-authenticate'), path).toBeNull()
        }
      }
      expect(f.auth.budget.count).toBe(before)
      expect(f.counts()).toEqual({ registered: 0, executed: 0 })
    },
  )

  it.each([undefined, false, true])(
    'option %s: encoded and doubled-slash forms answer 404 without key admission',
    async (apiKeyBearer) => {
      const f = keyFixture(apiKeyBearer)
      const { key } = await f.addKey()
      const before = f.auth.budget.count
      for (const path of ['//mcp-key', '/mcp%2Dkey', '/%6Dcp-key', '/mcp-key%2F']) {
        for (const bearer of [key, null]) {
          const response = await f.fetchKey(bearer, call(1, 'list'), undefined, path)
          expect(response.status, path).toBe(404)
          expect(response.headers.get('www-authenticate'), path).toBeNull()
        }
      }
      expect(f.auth.budget.count).toBe(before)
      expect(f.counts()).toEqual({ registered: 0, executed: 0 })
    },
  )

  it('on: paths under /mcp-key/ enter key admission, and an admitted key gets 404', async () => {
    const f = keyFixture(true)
    const { key } = await f.addKey()
    const { key: restOnly } = await f.addKey({ surfaces: ['rest'] })
    const before = f.auth.budget.count
    for (const path of UNDER_KEY_ROUTE) {
      expectKeyRefusal(await f.fetchKey(null, call(1, 'list'), undefined, path), 401)
      expectKeyRefusal(await f.fetchKey(restOnly, call(1, 'list'), undefined, path), 403)
      // Admitted, but the MCP transport serves /mcp-key alone.
      const admitted = await f.fetchKey(key, call(1, 'list'), undefined, path)
      expect(admitted.status, path).toBe(404)
    }
    // One admission read per keyed request; a missing Bearer is refused before any read.
    expect(f.auth.budget.count - before).toBe(2 * UNDER_KEY_ROUTE.length)
    expect(f.counts().executed).toBe(0)
    expect(f.entered).not.toHaveBeenCalled()
    expect(f.kvTouched()).toBe(false)
    // A path under /mcp/ stays with the OAuth provider, even with a key.
    const oauth = await f.fetchKey(key, call(1, 'list'), undefined, '/mcp/')
    expect(oauth.status).toBe(401)
    expect(oauth.headers.get('www-authenticate')).toContain('resource_metadata=')
  })

  it('serves Organization-free discovery to an admitted key before an Organization-scoped call', async () => {
    const f = keyFixture(true)
    const { key } = await f.addKey()
    const before = f.auth.budget.count
    const initialize = await f.fetchKey(key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'client', version: '1.0.0' },
      },
    })
    expect(initialize.status).toBe(200)
    expect(await initialize.json()).toMatchObject({
      id: 1,
      result: { serverInfo: { name: 'admission-test' } },
    })
    const list = await f.fetchKey(key, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.status).toBe(200)
    const { result } = (await list.json()) as { result: { tools: { name: string }[] } }
    expect(result.tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['list', 'add', 'discover']),
    )
    // One key admission read per request: no Organization load, dispatch or KV access.
    expect(f.auth.budget.count - before).toBe(2)
    expect(f.statuses).toEqual([])
    expect(f.kvTouched()).toBe(false)

    const { id } = payload(await f.tool(key, 'discover')) as { id: string }
    expect(id).toBe(ORG)
    // The Org-free dispatch carries no Organization, designation or key header to the App.
    expect(f.discovered).toHaveBeenCalledExactlyOnceWith(undefined, undefined, undefined)
    expect(payload(await f.tool(key, 'list', { organizationId: id }))).toMatchObject({ org: ORG })
    expect(f.statuses).toEqual([200, 200])
  })

  it('runs tools in process under the key identity, with no OAuth grant, token, consent or KV access', async () => {
    const f = keyFixture(true)
    const { id, key } = await f.addKey({ scopes: ['read', 'write'] })
    const before = f.auth.budget.count
    expect(payload(await f.tool(key, 'list'))).toEqual({
      org: ORG,
      method: 'api_key',
      subject: USER,
    })
    // One admission read, then one Organization-bound load for the dispatch.
    expect(f.auth.budget.count - before).toBe(2)
    expect(payload(await f.tool(key, 'add'))).toEqual({
      written: ORG,
      identity: {
        method: 'api_key',
        subject: USER,
        organizationId: ORG,
        scopes: ['read', 'write'],
        keyId: id,
      },
    })
    expect(f.entered.mock.calls).toEqual([
      ['read', ORG, 'api_key'],
      ['write', ORG, 'api_key'],
    ])
    expect(f.keyScope.mock.calls).toEqual([
      [{ method: 'GET', path: '/items' }, ['read', 'write']],
      [{ method: 'POST', path: '/items' }, ['read', 'write']],
    ])
    expect(f.registrations.map(({ identity }) => identity)).toEqual([
      { userId: USER, apiKey: { organizationId: ORG } },
      { userId: USER, apiKey: { organizationId: ORG } },
    ])
    expect(f.kvTouched()).toBe(false)
    // Product middleware on the MCP transport never receives the key.
    expect(f.seenAuthorization).toEqual([null, null])
  })

  it('attributes a write to the presented key while its subject holds two live keys, as REST does', async () => {
    const f = keyFixture(true)
    const first = await f.addKey({ scopes: ['read', 'write'], surfaces: ['rest', 'mcp'] })
    const second = await f.addKey({ scopes: ['read', 'write'], surfaces: ['rest', 'mcp'] })
    expect(second.id).not.toBe(first.id)
    for (const { id, key } of [second, first]) {
      // Exactly these fields: the key's ID, never its value or hash.
      const identity = {
        method: 'api_key',
        subject: USER,
        organizationId: ORG,
        scopes: ['read', 'write'],
        keyId: id,
      }
      expect(payload(await f.tool(key, 'add'))).toEqual({ written: ORG, identity })
      const rest = await f.rest('POST', key)
      expect(rest.status).toBe(200)
      expect(await rest.json()).toEqual({ written: ORG, identity })
    }
    expect(f.seenAuthorization).toEqual([null, null])
  })

  it('keeps the OAuth identity the App sees on /mcp, without a key ID', async () => {
    const f = keyFixture(true)
    const { access_token: token, clientId, summary } = await f.issue()
    const response = await f.fetchMcp(token, call(1, 'add'))
    expect(response.status).toBe(200)
    expect(payload((await response.json()) as Reply)).toEqual({
      written: ORG,
      identity: { method: 'mcp', subject: USER, grantId: summary.grantId, clientId },
    })
  })

  it('keeps a staff key to its binding: Organization break-glass is never reached', async () => {
    const f = keyFixture(true)
    f.auth.sqlite
      .prepare(
        "INSERT INTO user_platform_roles (user_id, role, updated_at) VALUES (?, 'super_admin', 0)",
      )
      .run(USER)
    f.auth.sqlite
      .prepare(
        "INSERT INTO organization (id, name, slug, created_at) VALUES ('org_third', 'T', 't', 0)",
      )
      .run()
    const { key } = await f.addKey({ scopes: ['read'], surfaces: ['rest', 'mcp'] })
    for (const organizationId of [OTHER, 'org_third']) {
      expectRefused(await f.tool(key, 'peek', { organizationId }))
      expect((await f.rest('GET', key, organizationId, '/break-glass')).status).toBe(403)
    }
    expect(f.statuses).toEqual([403, 403])
    expect(f.entered).not.toHaveBeenCalled()
    expect(payload(await f.tool(key, 'peek'))).toEqual({ org: ORG })
  })

  it('reports the key subject from whoami without the key value', async () => {
    const f = keyFixture(true)
    const { key } = await f.addKey()
    const reply = await f.tool(key, 'whoami')
    expect(payload(reply)).toEqual({
      keyPresent: true,
      verified: true,
      subject: USER,
      status: 'ok',
      userId: USER,
      email: null,
    })
    expect(JSON.stringify(reply)).not.toContain(key)
  })

  it('keeps a key bound to its Organization, over MCP as over REST', async () => {
    const f = keyFixture(true)
    const { key } = await f.addKey({ scopes: ['read', 'write'], surfaces: ['rest', 'mcp'] })
    const { key: otherKey } = await f.addKey({ scopes: ['read'], org: OTHER })
    for (const name of ['list', 'add']) {
      expectRefused(await f.tool(key, name, { organizationId: OTHER }))
    }
    expectRefused(await f.tool(otherKey, 'list', { organizationId: ORG }))
    // An outer X-Org-Id only narrows: it cannot steer the key's own designation elsewhere.
    expectRefused(await f.tool(key, 'list', { organizationId: ORG }, { 'X-Org-Id': OTHER }))
    expect(f.statuses).toEqual([403, 403, 403, 403])
    expect((await f.rest('GET', key, OTHER)).status).toBe(403)
    expect((await f.rest('POST', key, OTHER)).status).toBe(403)
    expect(f.entered).not.toHaveBeenCalled()
    expect(payload(await f.tool(otherKey, 'list'))).toMatchObject({ org: OTHER })
  })

  it('refuses a write tool to a read-only key, and a write the Role grant does not allow, as REST does', async () => {
    const f = keyFixture(true)
    const { key: readOnly } = await f.addKey({ scopes: ['read'], surfaces: ['rest', 'mcp'] })
    expectRefused(await f.tool(readOnly, 'add'))
    expect((await f.rest('POST', readOnly)).status).toBe(403)

    const { key: writer } = await f.addKey({ scopes: ['write'], surfaces: ['rest', 'mcp'] })
    f.auth.sqlite
      .prepare("UPDATE organization_role_module_grants SET access = 'read' WHERE role_id = ?")
      .run(`${ORG}_role`)
    expectRefused(await f.tool(writer, 'add'))
    expect((await f.rest('POST', writer)).status).toBe(403)
    expect(f.statuses).toEqual([403, 403])
    expect(f.entered).not.toHaveBeenCalled()
  })

  it('takes revocation into account on the next request, and on the next dispatch', async () => {
    const f = keyFixture(true)
    const { id, key } = await f.addKey()
    expect(payload(await f.tool(key, 'list'))).toMatchObject({ org: ORG })
    f.revoke(id)
    expectKeyRefusal(await f.fetchKey(key, call(2, 'list')), 401)
    expect(f.counts().registered).toBe(1)

    const { id: second, key: live } = await f.addKey()
    let batches = 0
    f.auth.setBeforeBatch(() => {
      // Revoked after the outer admission read, before the dispatch reads the key again.
      if (++batches === 2) f.revoke(second)
    })
    expectRefused(await f.tool(live, 'list'))
    expect(f.statuses).toEqual([200, 401])
    expect(f.entered).toHaveBeenCalledTimes(1)
  })

  it.each<[string, KeyOptions]>([
    ['written before surfaces existed', { stored: 'read,write' }],
    ['REST-only', { scopes: ['read', 'write'], surfaces: ['rest'] }],
  ])(
    'refuses a %s key on the key route with 403, without falling back to OAuth',
    async (_, opts) => {
      const f = keyFixture(true)
      const { key } = await f.addKey(opts)
      expect((await f.rest('GET', key)).status).toBe(200)
      const before = f.auth.budget.count
      expectKeyRefusal(await f.fetchKey(key, call(1, 'list')), 403)
      expect(f.auth.budget.count - before).toBe(1)
      expect(f.counts()).toEqual({ registered: 0, executed: 0 })
      expect(f.kvTouched()).toBe(false)
    },
  )

  it('refuses an MCP-only key on REST routes', async () => {
    const f = keyFixture(true)
    const { key } = await f.addKey({ scopes: ['read', 'write'], surfaces: ['mcp'] })
    expect((await f.rest('GET', key)).status).toBe(403)
    expect((await f.rest('POST', key)).status).toBe(403)
    expect(f.keyScope).not.toHaveBeenCalled()
    expect(f.entered).not.toHaveBeenCalled()
    const { key: both } = await f.addKey({ scopes: ['read'], surfaces: ['rest', 'mcp'] })
    expect((await f.rest('GET', both)).status).toBe(200)
    expect(payload(await f.tool(both, 'list'))).toMatchObject({ org: ORG })
  })

  it('refuses every Bearer that is not an admitted key with 401, never as OAuth', async () => {
    const f = keyFixture(true)
    const { key: expired } = await f.addKey({ expiresAt: Date.now() - 1 })
    const { key: valid } = await f.addKey()
    const providerShaped = `${valid}:${'g'.repeat(16)}:${'s'.repeat(32)}`
    const malformed = ['sk_x', `${valid}x`, `${valid}:x`, providerShaped, 'opaque-unissued-token']
    for (const key of [...malformed, generateApiKey(), expired, null]) {
      expectKeyRefusal(await f.fetchKey(key, call(1, 'list')), 401)
    }
    f.setAccountState('disabled')
    expectKeyRefusal(await f.fetchKey(valid, call(1, 'list')), 401)
    expect(f.counts()).toEqual({ registered: 0, executed: 0 })
    expect(f.kvTouched()).toBe(false)
  })

  it('answers 503 without a challenge when the key cannot be read', async () => {
    const f = keyFixture(true)
    const { key } = await f.addKey()
    f.setAccountState('unavailable')
    const response = await f.fetchKey(key, call(1, 'list'))
    expect(response.status).toBe(503)
    expect(response.headers.get('www-authenticate')).toBeNull()
    expect(f.counts().registered).toBe(0)
  })

  it('keeps the OAuth flow on /mcp unchanged when on, and refuses its token on the key route', async () => {
    const f = keyFixture(true)
    const { access_token: token } = await f.issue()
    const response = await f.call(token)
    expect(response.status).toBe(200)
    expect(f.counts()).toEqual({ registered: 1, executed: 1 })
    expect(f.registrations[0]!.identity).toEqual({ userId: USER, email: 'demo@kit.local' })
    expect(f.seenAuthorization).toEqual([`Bearer ${token}`])
    const unissued = await f.fetchMcp('opaque-unissued-token', call(2, 'list'))
    expect(unissued.status).toBe(401)
    expect(unissued.headers.get('www-authenticate')).toContain('resource_metadata=')
    expectKeyRefusal(await f.fetchKey(token, call(3, 'list')), 401)
    expect(f.counts()).toEqual({ registered: 1, executed: 1 })
  })

  it('serves a provider token on /mcp when its User ID begins with sk_', async () => {
    const user = 'sk_oauth_user'
    const f = keyFixture(true, user)
    const { access_token: token } = await f.issue()
    expect(token.startsWith(`${user}:`)).toBe(true)
    expect((await f.call(token)).status).toBe(200)
    expect(f.registrations.map(({ identity }) => identity)).toEqual([
      { userId: user, email: 'demo@kit.local' },
    ])
    const forged = await f.fetchMcp(`${user}:grant:secret`, call(2, 'list'))
    expect(forged.status).toBe(401)
    expect(forged.headers.get('www-authenticate')).toContain('resource_metadata=')
  })

  it('never writes the key into a response, error or log', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    )
    const f = keyFixture(true)
    const { id, key } = await f.addKey({ scopes: ['read'] })
    const { key: restOnly } = await f.addKey({ surfaces: ['rest'] })
    const bodies = [
      await (await f.fetchKey(key, call(1, 'list'))).text(),
      await (await f.fetchKey(key, call(2, 'add'))).text(),
      await (await f.fetchKey(key, call(3, 'list', { organizationId: OTHER }))).text(),
      await (await f.fetchKey(key, call(4, 'whoami'))).text(),
      await (await f.fetchKey(restOnly, call(5, 'list'))).text(),
      await (await f.rest('GET', key)).text(),
    ]
    f.revoke(id)
    bodies.push(await (await f.fetchKey(key, call(6, 'list'))).text())
    f.setAccountState('unavailable')
    bodies.push(await (await f.fetchKey(restOnly, call(7, 'list'))).text())
    for (const secret of [key, restOnly, await hashApiKey(key)]) {
      for (const body of bodies) expect(body).not.toContain(secret)
      for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret)
    }
    expect(JSON.stringify(f.registrations)).not.toContain(key)
  })

  it('requires app and authorization, and a boolean', () => {
    const base = {
      name: 'key-test',
      identityPort: { resolve: async () => new Response(null, { status: 401 }) },
      apiBaseUrl: () => 'http://127.0.0.1:8787',
      register() {},
    }
    expect(() => createHostedMcpWorker<HostedMcpEnv>({ ...base, apiKeyBearer: true })).toThrow(
      'apiKeyBearer requires app and authorization',
    )
    const notBoolean = 'yes' as unknown as boolean
    expect(() =>
      createHostedMcpWorker<HostedMcpEnv>({ ...base, apiKeyBearer: notBoolean }),
    ).toThrow('apiKeyBearer must be a boolean')
    expect(() =>
      createHostedMcpWorker<HostedMcpEnv>({ ...base, apiKeyBearer: false }),
    ).not.toThrow()
  })
})
