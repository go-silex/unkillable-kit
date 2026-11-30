import { afterEach, describe, expect, it, vi } from 'vitest'
import { authorizeUrl, fixture, REDIRECT, USER, VERIFIER } from './oauth-fixture.test-support'

const CIMD = 'https://agent.example.test/client.json'

/** Serves `CIMD` as its own Client ID Metadata Document through the global fetch. */
function stubCimd(): void {
  vi.stubGlobal('Cloudflare', { compatibilityFlags: { global_fetch_strictly_public: true } })
  vi.stubGlobal('fetch', async () =>
    Response.json({
      client_id: CIMD,
      client_name: 'Agent',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  )
}

async function expectRevoked(response: Response) {
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ error: 'invalid_grant' })
}

async function refreshTokenOf(response: Response): Promise<string> {
  expect(response.status).toBe(200)
  const { refresh_token: refreshToken } = (await response.json()) as { refresh_token: string }
  return refreshToken
}

function reauthorization() {
  const f = fixture()

  /** Authorizes `clientId` for USER, through the consent page when the shell shows one. */
  async function connect(clientId: string): Promise<string> {
    const url = await authorizeUrl(clientId)
    let response = await f.fetch(new Request(url))
    if (response.status === 200) {
      const html = await response.text()
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? ''
      const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      response = await f.fetch(
        new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
          body: new URLSearchParams({ csrf, consent: 'yes' }),
        }),
      )
    }
    expect(response.status).toBe(302)
    const code = new URL(response.headers.get('location') ?? '').searchParams.get('code') ?? ''
    return refreshTokenOf(await f.exchange({ clientId, verifier: VERIFIER, code }))
  }

  async function grantIds(clientId: string): Promise<string[]> {
    const { items } = await f.helpers.listUserGrants(USER)
    return items.filter((grant) => grant.clientId === clientId).map(({ id }) => id)
  }

  return { ...f, connect, grantIds }
}

describe('hosted reauthorization', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the earlier grant of a CIMD client until it is revoked', async () => {
    stubCimd()
    const f = reauthorization()
    const earlier = await f.connect(CIMD)
    const [earlierGrant] = await f.grantIds(CIMD)
    const later = await f.connect(CIMD)

    expect(await f.grantIds(CIMD)).toHaveLength(2)
    const rotated = await refreshTokenOf(await f.refresh(CIMD, earlier))

    await f.helpers.revokeGrant(earlierGrant ?? '', USER)
    await expectRevoked(await f.refresh(CIMD, rotated))
    expect(await f.grantIds(CIMD)).toHaveLength(1)
    await refreshTokenOf(await f.refresh(CIMD, later))
  })

  it('replaces the earlier grant of a registered client', async () => {
    const f = reauthorization()
    const clientId = await f.register()
    const earlier = await f.connect(clientId)
    const later = await f.connect(clientId)

    expect(await f.grantIds(clientId)).toHaveLength(1)
    await expectRevoked(await f.refresh(clientId, earlier))
    await refreshTokenOf(await f.refresh(clientId, later))
  })
})
