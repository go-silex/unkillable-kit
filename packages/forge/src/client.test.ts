import { describe, expect, it } from 'vitest'
import {
  createForgeDirectoryClient,
  ForgeAuthError,
  ForgeConflictError,
  type ForgeDirectoryClient,
  type ForgeDirectoryClientOptions,
  ForgeError,
  ForgeNotFoundError,
  ForgeRequestError,
  ForgeTransportError,
  ForgeUnprocessableError,
  forgeConflictCodes,
} from './index'

// Synthetic bearer value with the documented syntax; built at runtime, never a real credential.
const SYNTHETIC = 'synthetic-'.repeat(4)
const AUTHORIZATION = ['Bearer', SYNTHETIC].join(' ')
const ORIGIN = 'https://manage.example.test'

type Step = Response | Error
type Call = { url: string; method: string; headers: unknown; body: unknown }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const fail = (status: number, code: string, message = 'synthetic') =>
  json({ error: { code, message } }, status)

function setup(steps: Step[], options: Partial<ForgeDirectoryClientOptions> = {}) {
  const calls: Call[] = []
  const sleeps: number[] = []
  const client = createForgeDirectoryClient({
    manageOrigin: ORIGIN,
    providerId: 'team',
    token: SYNTHETIC,
    retryDelaysMs: [5, 10],
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    fetch: async (url, init) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        headers: init.headers,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      expect(init.redirect).toBe('manual')
      const step = steps.shift()
      if (step === undefined) throw new Error('unexpected fetch')
      if (step instanceof Error) throw step
      return step
    },
    ...options,
  })
  return { client, calls, sleeps }
}

const member = {
  memberId: 'm_1',
  subject: 'subject-1',
  name: 'Ada',
  email: null,
  affiliation: 'internal',
  status: 'active',
  role: 'member',
}
const binding = { source: 'team', externalType: 'team', externalId: 'team-42', lastSyncedAt: 1 }
const group = {
  groupId: 'g_1',
  slug: 'team-a',
  name: 'Team A',
  kind: 'team',
  affiliation: 'internal',
  status: 'active',
  binding,
  memberCount: 2,
}
const memberInput = { name: 'n', affiliation: 'internal', status: 'removed' } as const
const groupInput = { name: 'n', affiliation: 'internal', status: 'active' } as const

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = []
  for await (const item of iterable) items.push(item)
  return items
}

async function rejection(promise: Promise<unknown>): Promise<ForgeError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof ForgeError)) throw new Error('expected a ForgeError rejection')
  return error
}

describe('read endpoints', () => {
  it('lists a page of members with filters, bearer token and no body', async () => {
    const page = {
      members: [member, { ...member, subject: 's2', status: 'pending' }],
      nextCursor: 'c1',
    }
    const { client, calls } = setup([json(page)])
    await expect(
      client.listMembers({ status: 'active', cursor: 'c0', limit: 50 }),
    ).resolves.toEqual(page)
    expect(calls).toEqual([
      {
        url: `${ORIGIN}/api/directory/team/members?status=active&cursor=c0&limit=50`,
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: AUTHORIZATION },
        body: undefined,
      },
    ])
  })

  it('omits unspecified query parameters', async () => {
    const { client, calls } = setup([json({ members: [], nextCursor: null })])
    await client.listMembers()
    expect(calls[0].url).toBe(`${ORIGIN}/api/directory/team/members`)
  })

  it('lists groups with an externalType filter', async () => {
    const page = { groups: [group], nextCursor: null }
    const { client, calls } = setup([json(page)])
    await expect(
      client.listGroups({ status: 'archived', externalType: 'team', limit: 2 }),
    ).resolves.toEqual(page)
    expect(calls[0].url).toBe(
      `${ORIGIN}/api/directory/team/groups?status=archived&externalType=team&limit=2`,
    )
  })

  it('lists group members under separately encoded path keys', async () => {
    const { client, calls } = setup([json({ subjects: ['a'], nextCursor: null })])
    await expect(
      client.listGroupMembers('team_x', 'a/b?c#d %', { cursor: 'k', limit: 500 }),
    ).resolves.toEqual({ subjects: ['a'], nextCursor: null })
    expect(calls[0].url).toBe(
      `${ORIGIN}/api/directory/team/groups/team_x/a%2Fb%3Fc%23d%20%25/members?cursor=k&limit=500`,
    )
  })
})

describe('pagination', () => {
  it('walks every member page with the same filters until nextCursor is null', async () => {
    const { client, calls } = setup([
      json({ members: [member], nextCursor: 'c1' }),
      json({ members: [{ ...member, subject: 's2' }], nextCursor: 'c2' }),
      json({ members: [], nextCursor: null }),
    ])
    const items = await collect(client.listAllMembers({ status: 'removed', limit: 1 }))
    expect(items.map((m) => m.subject)).toEqual(['subject-1', 's2'])
    expect(calls.map((c) => new URL(c.url).search)).toEqual([
      '?status=removed&limit=1',
      '?status=removed&cursor=c1&limit=1',
      '?status=removed&cursor=c2&limit=1',
    ])
  })

  it('walks groups and group members', async () => {
    const { client, calls } = setup([
      json({ groups: [group], nextCursor: 'g1' }),
      json({ groups: [{ ...group, groupId: 'g_2' }], nextCursor: null }),
      json({ subjects: ['a', 'b'], nextCursor: 's1' }),
      json({ subjects: ['c'], nextCursor: null }),
    ])
    const groups = await collect(client.listAllGroups({ externalType: 'team' }))
    expect(groups.map((g) => g.groupId)).toEqual(['g_1', 'g_2'])
    const subjects = await collect(client.listAllGroupMembers('team', 'team-42', { limit: 2 }))
    expect(subjects).toEqual(['a', 'b', 'c'])
    expect(new URL(calls[1].url).search).toBe('?externalType=team&cursor=g1')
    expect(new URL(calls[3].url).search).toBe('?cursor=s1&limit=2')
  })

  it('fails on a repeated cursor after yielding the pages read', async () => {
    const { client } = setup([
      json({ members: [member], nextCursor: 'c1' }),
      json({ members: [member], nextCursor: 'c2' }),
      json({ members: [member], nextCursor: 'c1' }),
    ])
    const seen: string[] = []
    const error = await rejection(
      (async () => {
        for await (const item of client.listAllMembers()) seen.push(item.subject)
      })(),
    )
    expect(error).toBeInstanceOf(ForgeTransportError)
    expect(error.code).toBe('cursor_loop')
    expect(seen).toHaveLength(3)
  })

  it('stops at maxPages', async () => {
    const { client, calls } = setup(
      [json({ groups: [], nextCursor: 'a' }), json({ groups: [], nextCursor: 'b' })],
      { maxPages: 2 },
    )
    const error = await rejection(collect(client.listAllGroups()))
    expect(error).toMatchObject({ status: null, code: 'pagination_limit' })
    expect(calls).toHaveLength(2)
  })

  it('refuses invalid group keys before the first page', () => {
    const { client, calls } = setup([])
    expect(() => client.listAllGroupMembers('Team', 'x')).toThrow(ForgeRequestError)
    expect(calls).toHaveLength(0)
  })
})

describe('write endpoints', () => {
  it('upserts a member with a JSON body and an encoded subject', async () => {
    const { email: _, ...upserted } = member
    const result = { ...upserted, created: true }
    const { client, calls } = setup([json(result, 201)])
    await expect(
      client.upsertMember('user@idp/é 1', {
        name: 'Ada',
        email: 'ada@example.test',
        affiliation: 'internal',
        status: 'active',
      }),
    ).resolves.toEqual(result)
    expect(calls[0]).toEqual({
      url: `${ORIGIN}/api/directory/team/members/user%40idp%2F%C3%A9%201`,
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        Authorization: AUTHORIZATION,
        'Content-Type': 'application/json',
      },
      body: { name: 'Ada', email: 'ada@example.test', affiliation: 'internal', status: 'active' },
    })
  })

  it('omits an absent email and accepts the never-seen removed result', async () => {
    const result = { memberId: null, subject: 'gone', status: 'removed', created: false }
    const { client, calls } = setup([json(result)])
    await expect(
      client.upsertMember('gone', { name: 'Gone', affiliation: 'external', status: 'removed' }),
    ).resolves.toEqual(result)
    expect(calls[0].body).toEqual({ name: 'Gone', affiliation: 'external', status: 'removed' })
  })

  it('sends a null email explicitly', async () => {
    const { email: _, ...upserted } = member
    const { client, calls } = setup([json({ ...upserted, role: 'admin', created: false })])
    await client.upsertMember('s', {
      name: 'n',
      email: null,
      affiliation: 'internal',
      status: 'active',
    })
    expect(calls[0].body).toEqual({
      name: 'n',
      email: null,
      affiliation: 'internal',
      status: 'active',
    })
  })

  it('upserts a group, sending optional fields only when given', async () => {
    const { memberCount: _, ...upserted } = group
    const created = { ...upserted, created: true }
    const { client, calls } = setup([json(created, 201), json({ archived: true, created: false })])
    await expect(
      client.upsertGroup('team', 'team 42', {
        name: 'Team A',
        kind: null,
        affiliation: 'internal',
        slugHint: 'team-a',
        status: 'active',
      }),
    ).resolves.toEqual(created)
    await expect(
      client.upsertGroup('team', 'gone', {
        name: 'Gone',
        affiliation: 'external',
        status: 'archived',
      }),
    ).resolves.toEqual({ archived: true, created: false })
    expect(calls[0].url).toBe(`${ORIGIN}/api/directory/team/groups/team/team%2042`)
    expect(calls[0].body).toEqual({
      name: 'Team A',
      affiliation: 'internal',
      status: 'active',
      kind: null,
      slugHint: 'team-a',
    })
    expect(calls[1].body).toEqual({ name: 'Gone', affiliation: 'external', status: 'archived' })
  })

  it('replaces group members and member groups with whole sets', async () => {
    const { client, calls } = setup([
      json({ groupId: 'g', slug: 's', added: 1, removed: 2, total: 3 }),
      json({ memberId: 'm', subject: 'a b', added: 0, removed: 1, total: 0 }),
    ])
    await expect(client.replaceGroupMembers('team', 'team-42', ['a', 'b'])).resolves.toEqual({
      groupId: 'g',
      slug: 's',
      added: 1,
      removed: 2,
      total: 3,
    })
    // A caller object with extra properties must not leak them into the strict body.
    const key = { externalType: 'team', externalId: 'x', label: 'local only' }
    await expect(client.replaceMemberGroups('a b', [key])).resolves.toMatchObject({ total: 0 })
    expect(calls[0]).toMatchObject({
      url: `${ORIGIN}/api/directory/team/groups/team/team-42/members`,
      method: 'PUT',
      body: { subjects: ['a', 'b'] },
    })
    expect(calls[1]).toMatchObject({
      url: `${ORIGIN}/api/directory/team/members/a%20b/groups`,
      body: { groups: [{ externalType: 'team', externalId: 'x' }] },
    })
  })

  it('sends an empty set to clear', async () => {
    const { client, calls } = setup([
      json({ groupId: 'g', slug: 's', added: 0, removed: 4, total: 0 }),
    ])
    await client.replaceGroupMembers('team', 'x', [])
    expect(calls[0].body).toEqual({ subjects: [] })
  })
})

describe('path keys', () => {
  const tooLong = `${'é'.repeat(255)}x`
  it.each<[string, (client: ForgeDirectoryClient) => Promise<unknown>]>([
    ['empty subject', (c) => c.upsertMember('', memberInput)],
    ['dot subject', (c) => c.upsertMember('.', memberInput)],
    ['dot-dot subject', (c) => c.replaceMemberGroups('..', [])],
    ['NUL subject', (c) => c.upsertMember('a\0b', memberInput)],
    ['lone high surrogate', (c) => c.upsertMember('a\uD800', memberInput)],
    ['lone low surrogate', (c) => c.upsertMember('\uDC00', memberInput)],
    ['subject over 255 code points', (c) => c.upsertMember(tooLong, memberInput)],
    ['uppercase external type', (c) => c.listGroupMembers('Team', 'x')],
    ['external type over 32', (c) => c.upsertGroup('t'.repeat(33), 'x', groupInput)],
    ['non-string external type', (c) => c.upsertGroup(1 as never, 'x', groupInput)],
    ['dot-dot external ID', (c) => c.replaceGroupMembers('team', '..', [])],
    ['external ID over 256', (c) => c.upsertGroup('team', 'x'.repeat(257), groupInput)],
  ])('refuses %s before sending', async (_, run) => {
    const { client, calls } = setup([])
    const error = await rejection((async () => run(client))())
    expect(error).toBeInstanceOf(ForgeRequestError)
    expect(error).toMatchObject({ status: null, code: 'invalid_input' })
    expect(calls).toHaveLength(0)
  })

  it('accepts a 255 code point subject of astral characters', async () => {
    const subject = '😀'.repeat(255)
    const { client, calls } = setup([
      json({ memberId: null, subject, status: 'removed', created: false }),
    ])
    await client.upsertMember(subject, memberInput)
    expect(calls[0].url).toBe(`${ORIGIN}/api/directory/team/members/${encodeURIComponent(subject)}`)
  })

  it('encodes the provider ID', async () => {
    const { client, calls } = setup([json({ members: [], nextCursor: null })], {
      providerId: 'Corp IdP/1',
    })
    await client.listMembers()
    expect(calls[0].url).toBe(`${ORIGIN}/api/directory/Corp%20IdP%2F1/members`)
  })
})

describe('errors', () => {
  it('maps 401, 404 and 422 with code and detail', async () => {
    const { client } = setup([
      fail(401, 'unauthorized'),
      fail(404, 'not_found', 'Group not found'),
      fail(422, 'unprocessable', 'Unknown: ["x"]'),
    ])
    const auth = await rejection(client.listMembers())
    expect(auth).toBeInstanceOf(ForgeAuthError)
    expect(auth).toMatchObject({ status: 401, code: 'unauthorized', operation: 'GET /members' })
    const missing = await rejection(client.listGroupMembers('team', 'x'))
    expect(missing).toBeInstanceOf(ForgeNotFoundError)
    expect(missing.detail).toBe('Group not found')
    const unprocessable = await rejection(client.replaceGroupMembers('team', 'x', ['x']))
    expect(unprocessable).toBeInstanceOf(ForgeUnprocessableError)
    expect(unprocessable).toMatchObject({ code: 'unprocessable', name: 'ForgeUnprocessableError' })
  })

  it.each(forgeConflictCodes)('maps 409 %s to a typed conflict', async (code) => {
    const { client } = setup([fail(409, code)])
    const error = await rejection(client.upsertMember('s', memberInput))
    expect(error).toBeInstanceOf(ForgeConflictError)
    expect(error).toMatchObject({ status: 409, code })
  })

  it('reports an undocumented 409 code as a contract mismatch', async () => {
    const { client } = setup([fail(409, 'brand_new')])
    const error = await rejection(client.upsertMember('s', memberInput))
    expect(error).toBeInstanceOf(ForgeTransportError)
    expect(error).toMatchObject({ status: 409, code: 'invalid_response', detail: 'synthetic' })
  })

  it.each([
    [400, 'invalid_input'],
    [413, 'payload_too_large'],
    [415, 'unsupported_media_type'],
  ])('maps %i to a request error without retry', async (status, code) => {
    const { client, calls, sleeps } = setup([fail(status, code)])
    const error = await rejection(client.upsertGroup('team', 'x', groupInput))
    expect(error).toBeInstanceOf(ForgeRequestError)
    expect(error).toMatchObject({ status, code })
    expect(calls).toHaveLength(1)
    expect(sleeps).toEqual([])
  })

  it.each([401, 404, 409, 422, 429])('never retries %i', async (status) => {
    const { client, calls, sleeps } = setup([
      fail(status, 'x'),
      json({ members: [], nextCursor: null }),
    ])
    await rejection(client.listMembers())
    expect(calls).toHaveLength(1)
    expect(sleeps).toEqual([])
  })

  it('uses http_<status> when the error body is not the documented shape', async () => {
    const { client } = setup([new Response('<html>', { status: 403 })])
    const error = await rejection(client.listMembers())
    expect(error).toBeInstanceOf(ForgeRequestError)
    expect(error).toMatchObject({ status: 403, code: 'http_403', detail: null })
  })

  it('reports a redirect as unexpected without following it', async () => {
    const { client, calls } = setup([
      new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } }),
    ])
    const error = await rejection(client.listMembers())
    expect(error).toBeInstanceOf(ForgeTransportError)
    expect(error).toMatchObject({ status: 302, code: 'unexpected_status' })
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['an extra field', { members: [{ ...member, extra: 1 }], nextCursor: null }],
    ['an unknown status', { members: [{ ...member, status: 'deleted' }], nextCursor: null }],
    ['an empty cursor', { members: [], nextCursor: '' }],
    ['no cursor', { members: [] }],
  ])('rejects a success body with %s', async (_, body) => {
    const { client } = setup([json(body)])
    const error = await rejection(client.listMembers())
    expect(error).toBeInstanceOf(ForgeTransportError)
    expect(error).toMatchObject({ status: 200, code: 'invalid_response' })
  })

  it('rejects a non-JSON success body', async () => {
    const { client } = setup([new Response('not json', { status: 200 })])
    expect((await rejection(client.listGroups())).code).toBe('invalid_response')
  })

  it('never includes the bearer value, origin or concrete path in messages', async () => {
    const { client } = setup([
      fail(401, 'unauthorized', 'Missing or invalid directory bearer token'),
      new Error('x'),
      new Error('y'),
      new Error(`Authorization: ${AUTHORIZATION}`),
    ])
    const errors = [
      await rejection(client.upsertMember('private-subject', memberInput)),
      await rejection(client.listMembers()),
    ]
    for (const error of errors) {
      expect(error.message).not.toContain(SYNTHETIC)
      expect(error.message).not.toContain('manage.example.test')
      expect(error.message).not.toContain('private-subject')
      expect(JSON.stringify(error)).not.toContain(SYNTHETIC)
      expect(error.cause).toBeUndefined()
    }
    expect(errors[0].message).toBe('Forge directory PUT /members/:subject failed: 401 unauthorized')
    expect(errors[1].message).toBe('Forge directory GET /members failed: no response network_error')
  })
})

describe('bounded retries', () => {
  it('retries 5xx with the configured delays then succeeds', async () => {
    const page = { members: [], nextCursor: null }
    const { client, calls, sleeps } = setup([
      fail(503, 'unavailable'),
      fail(502, 'bad_gateway'),
      json(page),
    ])
    await expect(client.listMembers()).resolves.toEqual(page)
    expect(calls).toHaveLength(3)
    expect(sleeps).toEqual([5, 10])
  })

  it('retries a PUT with the same body after a network error', async () => {
    const { client, calls } = setup([
      new TypeError('fetch failed'),
      json({ groupId: 'g', slug: 's', added: 0, removed: 0, total: 1 }),
    ])
    await client.replaceGroupMembers('team', 'x', ['a'])
    expect(calls.map((c) => c.body)).toEqual([{ subjects: ['a'] }, { subjects: ['a'] }])
  })

  it('stops after the last delay with a transport error carrying the 5xx code', async () => {
    const { client, calls, sleeps } = setup([
      fail(503, 'unavailable'),
      fail(503, 'unavailable'),
      fail(500, 'unavailable'),
    ])
    const error = await rejection(client.upsertMember('s', memberInput))
    expect(error).toBeInstanceOf(ForgeTransportError)
    expect(error).toMatchObject({ status: 500, code: 'unavailable' })
    expect(calls).toHaveLength(3)
    expect(sleeps).toEqual([5, 10])
  })

  it('stops after the last delay on network errors', async () => {
    const { client, calls } = setup([new Error('a'), new Error('b'), new TypeError('fetch failed')])
    const error = await rejection(client.listGroups())
    expect(error).toMatchObject({ status: null, code: 'network_error' })
    expect(calls).toHaveLength(3)
  })

  const broken = (status: number) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":'))
          controller.error(new Error(`connection reset ${AUTHORIZATION}`))
        },
      }),
      { status },
    )

  it('retries a success whose body fails mid-stream', async () => {
    const page = { members: [member], nextCursor: null }
    const { client, calls, sleeps } = setup([broken(200), json(page)])
    await expect(client.listMembers()).resolves.toEqual(page)
    expect(calls).toHaveLength(2)
    expect(sleeps).toEqual([5])
    const exhausted = setup([broken(200), broken(201), broken(200)])
    const error = await rejection(exhausted.client.listMembers())
    expect(error).toMatchObject({ status: 200, code: 'network_error' })
    expect(error.cause).toBeUndefined()
    expect(exhausted.calls).toHaveLength(3)
  })

  it.each<[number, typeof ForgeError, string, number]>([
    [401, ForgeAuthError, 'http_401', 1],
    [404, ForgeNotFoundError, 'http_404', 1],
    [409, ForgeTransportError, 'invalid_response', 1],
    [422, ForgeUnprocessableError, 'http_422', 1],
    [400, ForgeRequestError, 'http_400', 1],
    [302, ForgeTransportError, 'unexpected_status', 1],
    [503, ForgeTransportError, 'http_503', 3],
  ])('keeps a received %i whose body fails mid-stream', async (status, type, code, attempts) => {
    const { client, calls } = setup([broken(status), broken(status), broken(status)])
    const error = await rejection(client.listMembers())
    expect(error).toBeInstanceOf(type)
    expect(error).toMatchObject({ status, code })
    expect(calls).toHaveLength(attempts)
  })

  it('treats a non-Error rejection or a synchronous throw as a network failure', async () => {
    for (const fetch of [
      // biome-ignore lint/nursery/usePromiseRejectErrors: the case under test is a non-Error rejection
      () => Promise.reject('down'),
      () => {
        throw new Error('sync')
      },
    ]) {
      const client = createForgeDirectoryClient({
        manageOrigin: ORIGIN,
        providerId: 'team',
        token: SYNTHETIC,
        retryDelaysMs: [],
        fetch,
      })
      const error = await rejection(client.listMembers())
      expect(error.code).toBe('network_error')
    }
  })

  it('does not retry when retries are disabled', async () => {
    const { client, calls } = setup([fail(503, 'unavailable')], { retryDelaysMs: [] })
    expect((await rejection(client.listMembers())).status).toBe(503)
    expect(calls).toHaveLength(1)
  })

  it('waits with the default timer', async () => {
    let attempts = 0
    const client = createForgeDirectoryClient({
      manageOrigin: ORIGIN,
      providerId: 'team',
      token: SYNTHETIC,
      retryDelaysMs: [1],
      fetch: async () =>
        ++attempts === 1
          ? new Response(null, { status: 503 })
          : json({ members: [], nextCursor: null }),
    })
    await client.listMembers()
    expect(attempts).toBe(2)
  })
})

describe('configuration', () => {
  const base = { manageOrigin: ORIGIN, providerId: 'team', token: SYNTHETIC }
  it.each<[string, Partial<ForgeDirectoryClientOptions>]>([
    ['a relative origin', { manageOrigin: '/manage' }],
    ['a plain HTTP origin', { manageOrigin: 'http://manage.example.test' }],
    ['an origin with a path', { manageOrigin: `${ORIGIN}/api` }],
    ['an origin with a user name', { manageOrigin: 'https://operator@manage.example.test' }],
    ['an origin with a query', { manageOrigin: `${ORIGIN}/?a=1` }],
    ['an origin with a hash', { manageOrigin: `${ORIGIN}/#a` }],
    ['another scheme', { manageOrigin: 'ftp://manage.example.test' }],
    ['an empty provider', { providerId: '' }],
    ['a provider over 64', { providerId: 'p'.repeat(65) }],
    ['a dot-dot provider', { providerId: '..' }],
    ['a short bearer value', { token: 'short' }],
    ['a bearer value with a header break', { token: `${SYNTHETIC}\r\nX: y` }],
    ['a non-string bearer value', { token: 1 as never }],
    ['too many delays', { retryDelaysMs: [0, 0, 0, 0, 0, 0] }],
    ['a negative delay', { retryDelaysMs: [-1] }],
    ['a delay over a minute', { retryDelaysMs: [60_001] }],
    ['non-array delays', { retryDelaysMs: 5 as never }],
    ['zero maxPages', { maxPages: 0 }],
    ['fractional maxPages', { maxPages: 1.5 }],
  ])('refuses %s', (_, override) => {
    expect(() => createForgeDirectoryClient({ ...base, ...override })).toThrow(TypeError)
  })

  it('never echoes the bearer value in configuration errors', () => {
    let message = ''
    try {
      createForgeDirectoryClient({ ...base, token: `${SYNTHETIC} ` })
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain('token must be a bearer token')
    expect(message).not.toContain(SYNTHETIC)
  })

  it.each(['http://localhost:8787/', 'http://127.0.0.1:8787', 'http://[::1]:8787'])(
    'accepts loopback HTTP origin %s',
    async (manageOrigin) => {
      const { client, calls } = setup([json({ members: [], nextCursor: null })], { manageOrigin })
      await client.listMembers()
      expect(calls[0].url).toBe(`${new URL(manageOrigin).origin}/api/directory/team/members`)
    },
  )

  it('uses the global fetch by default', async () => {
    const original = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = async (input) => {
      seen.push(String(input))
      return json({ members: [], nextCursor: null })
    }
    try {
      await createForgeDirectoryClient(base).listMembers()
    } finally {
      globalThis.fetch = original
    }
    expect(seen).toEqual([`${ORIGIN}/api/directory/team/members`])
  })
})
