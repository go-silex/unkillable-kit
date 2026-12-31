import { describe, expect, it, vi } from 'vitest'
import type { HostedMcpWorkerOptions } from './create-worker'
import type { HostedMcpEnv } from './env'
import {
  type Admission,
  authorizeUrl,
  fixture,
  REDIRECT,
  USER,
  VERIFIER,
} from './oauth-fixture.test-support'

vi.mock('./grant-write-window', () => ({ waitForGrantWriteWindow: async () => {} }))

type AuthorizeAdmission = NonNullable<HostedMcpWorkerOptions<HostedMcpEnv>['authorizeAdmission']>
type Fixture = ReturnType<typeof fixture>

const PATHS = ['consent form', 'no page'] as const
type Path = (typeof PATHS)[number]

function app(path: Path, authorizeAdmission?: AuthorizeAdmission, grantAdmission?: Admission) {
  return fixture(grantAdmission, {
    ...(path === 'consent form' ? { consent: 'always' as const } : {}),
    ...(authorizeAdmission ? { authorizeAdmission } : {}),
  })
}

async function start(f: Fixture, clientId: string) {
  const url = await authorizeUrl(clientId)
  url.searchParams.set('state', 'client-state')
  return { url, response: await f.fetch(new Request(url)) }
}

async function openPage(f: Fixture, clientId: string) {
  const { url, response } = await start(f, clientId)
  expect(response.status).toBe(200)
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const csrf = /name="csrf" value="([^"]+)"/.exec(await response.text())?.[1] ?? ''
  expect(csrf).not.toBe('')
  return (consent: 'yes' | 'no', token = csrf) =>
    f.fetch(
      new Request(url, {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams({ csrf: token, consent }),
      }),
    )
}

/** One positive authorization, through the path under test. */
async function authorize(f: Fixture, path: Path, clientId: string) {
  if (path === 'no page') return (await start(f, clientId)).response
  return (await openPage(f, clientId))('yes')
}

function landing(response: Response) {
  expect(response.status).toBe(302)
  const location = new URL(response.headers.get('location') ?? '')
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT)
  expect(location.searchParams.get('state')).toBe('client-state')
  return location.searchParams
}

function expectError(response: Response, error: string) {
  const params = landing(response)
  expect(params.get('error')).toBe(error)
  expect(params.has('code')).toBe(false)
}

async function redeem(f: Fixture, clientId: string, response: Response) {
  const code = landing(response).get('code') ?? ''
  const exchange = await f.exchange({ clientId, verifier: VERIFIER, code })
  expect(exchange.status).toBe(200)
  return (await exchange.json()) as { access_token: string; refresh_token: string }
}

const grantIds = async (f: Fixture) =>
  (await f.helpers.listUserGrants(USER)).items.map(({ id }) => id)

describe.each(PATHS)('admission of a new authorization: %s', (path) => {
  it('replaces the earlier grant when the App admits, asking once per authorization', async () => {
    const admission = vi.fn<AuthorizeAdmission>(async (_input, env) => !('OAUTH_PROVIDER' in env))
    const f = app(path, admission)
    const clientId = await f.register()
    const first = await redeem(f, clientId, await authorize(f, path, clientId))
    const second = await redeem(f, clientId, await authorize(f, path, clientId))
    expect((await f.call(first.access_token)).status).toBe(401)
    expect((await f.call(second.access_token)).status).toBe(200)
    expect((await f.refresh(clientId, second.refresh_token)).status).toBe(200)
    expect(admission.mock.calls.map(([input]) => input)).toEqual([
      { userId: USER, clientId },
      { userId: USER, clientId },
    ])
  })

  it.each([
    ['a refusal', async () => false, 'access_denied'],
    [
      'a rejection',
      async () => {
        throw new Error('offline')
      },
      'temporarily_unavailable',
    ],
    [
      'a synchronous throw',
      () => {
        throw new Error('offline')
      },
      'temporarily_unavailable',
    ],
    ['a non-boolean answer', async () => 'allow' as unknown as boolean, 'temporarily_unavailable'],
  ] satisfies [string, AuthorizeAdmission, string][])(
    'keeps the earlier grant usable after %s, and a later retry succeeds',
    async (_label, refuse, error) => {
      let policy: AuthorizeAdmission = async () => true
      const f = app(path, (input, env) => policy(input, env))
      const clientId = await f.register()
      const earlier = await redeem(f, clientId, await authorize(f, path, clientId))
      const before = await grantIds(f)
      expect(before).toHaveLength(1)

      policy = refuse
      expectError(await authorize(f, path, clientId), error)
      expect(await grantIds(f)).toEqual(before)
      expect((await f.call(earlier.access_token)).status).toBe(200)
      const refreshed = await f.refresh(clientId, earlier.refresh_token)
      expect(refreshed.status).toBe(200)
      const { access_token: current } = (await refreshed.json()) as { access_token: string }

      policy = async () => true
      const next = await redeem(f, clientId, await authorize(f, path, clientId))
      expect((await f.call(next.access_token)).status).toBe(200)
      expect((await f.call(current)).status).toBe(401)
    },
  )

  it('keeps a grant obtained under a newer credential generation while the App was deciding', async () => {
    let whileDeciding: (() => Promise<void>) | undefined
    const f = app(path, async () => {
      const run = whileDeciding
      whileDeciding = undefined
      await run?.()
      return true
    })
    const clientId = await f.register()
    let fresh = { access_token: '', refresh_token: '' }
    whileDeciding = async () => {
      f.auth.sqlite
        .prepare('UPDATE user SET credential_generation = credential_generation + 1 WHERE id = ?')
        .run(USER)
      fresh = await redeem(f, clientId, await authorize(f, path, clientId))
    }
    const stale = await authorize(f, path, clientId)
    expect(stale.status).toBe(401)
    expect(stale.headers.get('location')).toBeNull()
    expect((await f.call(fresh.access_token)).status).toBe(200)
    expect((await f.refresh(clientId, fresh.refresh_token)).status).toBe(200)
  })

  it('creates no grant on a refused first authorization', async () => {
    const f = app(path, async () => false)
    expectError(await authorize(f, path, await f.register()), 'access_denied')
    expect(await grantIds(f)).toEqual([])
  })

  it('completes and replaces without the option', async () => {
    const f = app(path)
    const clientId = await f.register()
    const first = await redeem(f, clientId, await authorize(f, path, clientId))
    const second = await redeem(f, clientId, await authorize(f, path, clientId))
    expect((await f.call(first.access_token)).status).toBe(401)
    expect((await f.call(second.access_token)).status).toBe(200)
  })

  it('leaves the token policy in charge of the issued grant', async () => {
    const f = app(
      path,
      async () => true,
      async () => false,
    )
    const clientId = await f.register()
    const code = landing(await authorize(f, path, clientId)).get('code') ?? ''
    const response = await f.exchange({ clientId, verifier: VERIFIER, code })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' })
  })
})

describe('admission around the consent page', () => {
  it('applies the policy in force at submission, not at display', async () => {
    let admitted = true
    const f = app('consent form', async () => admitted)
    const clientId = await f.register()
    const submitAfterLoss = await openPage(f, clientId)
    admitted = false
    expectError(await submitAfterLoss('yes'), 'access_denied')
    expect(await grantIds(f)).toEqual([])

    const submitAfterGain = await openPage(f, clientId)
    admitted = true
    await redeem(f, clientId, await submitAfterGain('yes'))
  })

  it('consumes the form on an outage while the earlier grant stays usable', async () => {
    let policy: AuthorizeAdmission = async () => true
    const f = app('consent form', (input, env) => policy(input, env))
    const clientId = await f.register()
    const earlier = await redeem(f, clientId, await authorize(f, 'consent form', clientId))
    const submit = await openPage(f, clientId)
    policy = async () => {
      throw new Error('offline')
    }
    expectError(await submit('yes'), 'temporarily_unavailable')

    policy = async () => true
    expect((await submit('yes')).status).toBe(401)
    expect((await f.call(earlier.access_token)).status).toBe(200)

    const next = await redeem(f, clientId, await authorize(f, 'consent form', clientId))
    expect((await f.call(next.access_token)).status).toBe(200)
    expect((await f.call(earlier.access_token)).status).toBe(401)
  })

  it('neither asks nor writes on display, invalid submission, cancellation or replay', async () => {
    const admission = vi.fn<AuthorizeAdmission>(async () => true)
    const f = app('consent form', admission)
    const submit = await openPage(f, await f.register())
    expect((await submit('yes', 'forged')).status).toBe(400)
    expectError(await submit('no'), 'access_denied')
    expect((await submit('yes')).status).toBe(401)
    expect(admission).not.toHaveBeenCalled()
    expect(await grantIds(f)).toEqual([])
  })

  it.each([
    [
      'its redirect URI is removed',
      (f: Fixture, clientId: string) =>
        f.helpers.updateClient(clientId, { redirectUris: ['http://127.0.0.1:9999/other'] }),
    ],
    ['it is deleted', (f: Fixture, clientId: string) => f.helpers.deleteClient(clientId)],
  ] as const)('does not ask for a client once %s', async (_label, change) => {
    const admission = vi.fn<AuthorizeAdmission>(async () => false)
    const f = app('consent form', admission)
    const clientId = await f.register()
    const submit = await openPage(f, clientId)
    await change(f, clientId)
    const response = await submit('yes')
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
    expect(admission).not.toHaveBeenCalled()
    expect(await grantIds(f)).toEqual([])
  })

  it.each([
    ['disabled', 401],
    ['unavailable', 503],
  ] as const)('checks the live account first: %s', async (state, status) => {
    const admission = vi.fn<AuthorizeAdmission>(async () => true)
    const f = app('consent form', admission)
    const submit = await openPage(f, await f.register())
    f.setAccountState(state)
    expect((await submit('yes')).status).toBe(status)
    expect(admission).not.toHaveBeenCalled()
    expect(await grantIds(f)).toEqual([])
  })
})

describe('authorizeAdmission option', () => {
  it('rejects a falsy non-function at construction', () => {
    expect(() =>
      fixture(undefined, { authorizeAdmission: false as unknown as AuthorizeAdmission }),
    ).toThrow(TypeError)
  })

  it('keeps the function given at creation', async () => {
    const f = app('no page', async () => false)
    f.options.authorizeAdmission = async () => true
    expectError(await authorize(f, 'no page', await f.register()), 'access_denied')
  })
})
