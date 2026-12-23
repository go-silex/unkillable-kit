import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryKv } from './memory-kv.test-support'
import { authorizeUrl, fixture, USER, VERIFIER } from './oauth-fixture.test-support'
import { keepRevocations } from './revoked-grants'

vi.mock('./grant-write-window', () => ({ waitForGrantWriteWindow: async () => {} }))

const DAY = 24 * 60 * 60

type Tokens = { access_token: string; refresh_token: string }

function hosted() {
  const f = fixture()

  async function connect(clientId: string): Promise<Tokens> {
    const response = await f.fetch(new Request(await authorizeUrl(clientId)))
    expect(response.status).toBe(302)
    const code = new URL(response.headers.get('location') ?? '').searchParams.get('code') ?? ''
    const exchanged = await f.exchange({ clientId, verifier: VERIFIER, code })
    expect(exchanged.status).toBe(200)
    return (await exchanged.json()) as Tokens
  }

  function revoke(clientId: string, token: string) {
    return f.fetch(
      new Request('http://127.0.0.1:8788/token', {
        method: 'POST',
        body: new URLSearchParams({ client_id: clientId, token }),
      }),
    )
  }

  /** Runs `during` while a refresh is pending, then returns the tokens of that refresh. */
  async function refreshAround(clientId: string, token: string, during: () => Promise<void>) {
    const put = f.kv.put.bind(f.kv) as (...args: unknown[]) => Promise<void>
    let resume!: () => void
    const resumed = new Promise<void>((resolve) => {
      resume = resolve
    })
    let reached!: () => void
    const writing = new Promise<void>((resolve) => {
      reached = resolve
    })
    const [userId, grantId] = token.split(':')
    let held = false
    vi.spyOn(f.kv, 'put').mockImplementation(async (...args: unknown[]) => {
      if (!held && args[0] === `grant:${userId}:${grantId}`) {
        held = true
        reached()
        await resumed
      }
      return put(...args)
    })
    const refreshed = f.refresh(clientId, token)
    await writing
    await during()
    resume()
    const response = await refreshed
    expect(response.status).toBe(200)
    expect(await f.kv.get(`grant:${userId}:${grantId}`)).not.toBeNull()
    return (await response.json()) as Tokens
  }

  async function expectRefused(clientId: string, tokens: Tokens) {
    expect((await f.call(tokens.access_token)).status).toBe(401)
    const response = await f.refresh(clientId, tokens.refresh_token)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' })
  }

  async function expectWorking(clientId: string, tokens: Tokens) {
    expect((await f.call(tokens.access_token)).status).toBe(200)
    expect((await f.refresh(clientId, tokens.refresh_token)).status).toBe(200)
  }

  return { ...f, connect, revoke, refreshAround, expectRefused, expectWorking }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('hosted grant revocation', () => {
  it('keeps a revoked grant revoked and leaves other and later grants working', async () => {
    const f = hosted()
    const clientId = await f.register()
    const otherClient = await f.register()
    const tokens = await f.connect(clientId)
    const other = await f.connect(otherClient)

    const late = await f.refreshAround(clientId, tokens.refresh_token, async () => {
      expect((await f.revoke(clientId, tokens.refresh_token)).status).toBe(200)
    })

    await f.expectRefused(clientId, late)
    await f.expectWorking(otherClient, other)
    await f.expectWorking(clientId, await f.connect(clientId))
    await f.expectRefused(clientId, late)
  })

  it('keeps a grant revoked once a new authorization replaces it', async () => {
    const f = hosted()
    const clientId = await f.register()
    const tokens = await f.connect(clientId)

    let replacement: Tokens | undefined
    const late = await f.refreshAround(clientId, tokens.refresh_token, async () => {
      replacement = await f.connect(clientId)
    })

    await f.expectRefused(clientId, late)
    if (!replacement) throw new Error('no replacement')
    await f.expectWorking(clientId, replacement)
  })

  it('does not report success when the revocation cannot be recorded', async () => {
    const f = hosted()
    const clientId = await f.register()
    const tokens = await f.connect(clientId)
    const put = f.kv.put.bind(f.kv) as (...args: unknown[]) => Promise<void>
    const spy = vi.spyOn(f.kv, 'put').mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).startsWith('revoked:')) throw new Error('KV unavailable')
      return put(...args)
    })

    const outcome = await f.revoke(clientId, tokens.refresh_token).then(
      (response) => response.ok,
      () => false,
    )
    expect(outcome).toBe(false)

    spy.mockRestore()
    expect((await f.revoke(clientId, tokens.refresh_token)).status).toBe(200)
    await f.expectRefused(clientId, tokens)
  })

  it.each([
    ['recorded', 'put', `revoked:${USER}:`],
    ['started', 'list', `token:${USER}:`],
  ] as const)(
    'withholds a new authorization when the replacement cannot be %s',
    async (_label, method, prefix) => {
      const f = hosted()
      const clientId = await f.register()
      const tokens = await f.connect(clientId)
      const original = f.kv[method].bind(f.kv) as (...args: unknown[]) => Promise<never>
      const spy = vi.spyOn(f.kv, method).mockImplementation(async (...args: unknown[]) => {
        const target = method === 'list' ? (args[0] as { prefix?: string }).prefix : args[0]
        if (String(target).startsWith(prefix)) throw new Error('KV unavailable')
        return original(...args)
      })
      await expect(f.fetch(new Request(await authorizeUrl(clientId)))).rejects.toThrow(
        'KV unavailable',
      )

      spy.mockRestore()
      const replacement = await f.connect(clientId)
      await f.expectRefused(clientId, tokens)
      await f.expectWorking(clientId, replacement)
    },
  )
})

describe('keepRevocations', () => {
  const wrap = (kv: MemoryKv, ttl?: number) => keepRevocations(kv as unknown as KVNamespace, ttl)

  it.each([
    ['the default lifetime', undefined, 90 * DAY],
    ['no refresh tokens', 0, 8 * 60 * 60],
    ['a short lifetime', 60, 90 * DAY],
    ['a long lifetime', 365 * DAY, 365 * DAY],
  ])('records a revocation for longer than the grant with %s', async (_label, ttl, grant) => {
    const kv = new MemoryKv()
    await wrap(kv, ttl).delete(`grant:${USER}:g1`)
    expect(kv.secondsLeft(`revoked:${USER}:g1`)).toBeGreaterThan(grant)
  })

  it('refuses only the revoked grant of that user', async () => {
    const kv = new MemoryKv()
    const wrapped = wrap(kv)
    const keys = [
      'grant:a:g1',
      'token:a:g1:t',
      'grant:a:g2',
      'token:a:g2:t',
      'grant:b:g1',
      'x:a:g1',
    ]
    await wrapped.delete('grant:a:g1')
    for (const key of keys) await wrapped.put(key, 'v')
    const readable = []
    for (const key of keys) if ((await wrapped.get(key)) !== null) readable.push(key)
    expect(readable).toEqual(['grant:a:g2', 'token:a:g2:t', 'grant:b:g1', 'x:a:g1'])
  })

  it('does not revoke the grant when one of its access tokens is deleted', async () => {
    const wrapped = wrap(new MemoryKv())
    await wrapped.put('grant:a:g1', 'v')
    await wrapped.put('token:a:g1:t', 'v')
    await wrapped.delete('token:a:g1:t')
    expect(await wrapped.get('grant:a:g1')).toBe('v')
  })
})
