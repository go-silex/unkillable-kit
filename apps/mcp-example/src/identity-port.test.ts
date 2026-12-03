import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBetterAuthTicketIdentityPort, createTicketIdentityPort } from './identity-port'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ticket identity port', () => {
  it('missing session/ticket redirects to API ticket start, does not mint a token', async () => {
    const port = createTicketIdentityPort({
      redeem: async () => {
        throw new Error('redeem must not run')
      },
    })
    const request = new Request('http://127.0.0.1:8788/authorize?client_id=abc&state=s1')
    const out = await port.resolve({
      request,
      apiBaseUrl: 'http://127.0.0.1:8787',
    })
    expect(out).toBeInstanceOf(Response)
    const res = out as Response
    expect(res.status).toBe(302)
    const location = res.headers.get('location') ?? ''
    expect(location).toContain('/api/mcp-identity/ticket')
    expect(location).toContain('resume=')
    expect(location).not.toContain('access_token')
  })

  it('redeemed ticket returns identity and not an MCP token', async () => {
    const port = createTicketIdentityPort({
      redeem: async (ticket) => {
        expect(ticket).toBe('mct_test')
        return { userId: 'user_demo', email: 'demo@kit.local', credentialGeneration: 2 }
      },
    })
    const request = new Request(
      'http://127.0.0.1:8788/authorize?mcp_identity_ticket=mct_test&client_id=abc',
    )
    const out = await port.resolve({
      request,
      apiBaseUrl: 'http://127.0.0.1:8787',
    })
    expect(out).toEqual({ userId: 'user_demo', email: 'demo@kit.local', credentialGeneration: 2 })
    expect(JSON.stringify(out)).not.toMatch(/access_token/)
  })

  it('failed redeem → 401, no identity', async () => {
    const port = createTicketIdentityPort({ redeem: async () => null })
    const out = await port.resolve({
      request: new Request('http://127.0.0.1:8788/authorize?mcp_identity_ticket=bad'),
      apiBaseUrl: 'http://127.0.0.1:8787',
    })
    expect(out).toBeInstanceOf(Response)
    expect((out as Response).status).toBe(401)
  })

  it('missing API_BASE_URL → 500, no token', async () => {
    const port = createTicketIdentityPort({ redeem: async () => null })
    const out = await port.resolve({
      request: new Request('http://127.0.0.1:8788/authorize'),
      apiBaseUrl: '',
    })
    expect(out).toBeInstanceOf(Response)
    expect((out as Response).status).toBe(500)
  })

  it('forwards the generation the API attested with the session, and refuses a redeem without one', async () => {
    const resolve = () =>
      createBetterAuthTicketIdentityPort().resolve({
        request: new Request('http://127.0.0.1:8788/authorize?mcp_identity_ticket=mct_test'),
        apiBaseUrl: 'http://127.0.0.1:8787',
      })
    const redeemed = { userId: 'user_demo', email: 'demo@kit.local', requestId: 'req' }
    vi.stubGlobal('fetch', async () => Response.json({ ...redeemed, credentialGeneration: 4 }))
    expect(await resolve()).toEqual({
      userId: 'user_demo',
      email: 'demo@kit.local',
      credentialGeneration: 4,
    })
    for (const credentialGeneration of [undefined, -1, 1.5, '4']) {
      vi.stubGlobal('fetch', async () => Response.json({ ...redeemed, credentialGeneration }))
      const out = await resolve()
      expect(out).toBeInstanceOf(Response)
      expect((out as Response).status).toBe(401)
    }
  })
})
