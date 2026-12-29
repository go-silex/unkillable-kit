import type { ImpersonationInfo, OrganizationRepresentation } from '@kit/api-client/me'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import { deferred } from '../test/deferred'
import { createMe } from '../test/factories'
import {
  apiFetch,
  beginPrincipalTransition,
  StalePrincipalError,
  setImpersonationFence,
  settlePrincipal,
} from './api'
import { fetchMe, type MeResponse, meQueryKey, signOutAndClearSession } from './auth'
import {
  configureImpersonation,
  type ImpersonationResponse,
  isImpersonationRecoveryPending,
  type RepresentationStartResponse,
  refreshImpersonation,
  switchImpersonation,
} from './impersonation'
import { notifyPrincipalChange } from './principal-notice'
import { createAppQueryClient } from './query-client'

const me = createMe({ subject: 'user_x' })

function delegation(id: string): ImpersonationInfo {
  return {
    id,
    mode: 'read',
    organizationId: 'org_1',
    actor: { id: 'actor' },
    subject: { id: 'subject' },
    startedAt: 1,
    active: true,
  }
}

function impersonationStart(info: ImpersonationInfo): ImpersonationResponse {
  return { impersonation: info }
}

function delegatedMe(info: ImpersonationInfo): MeResponse {
  return { ...me, subject: 'subject', impersonation: info }
}

it('fences representation transitions, recovers a terminal remote session, and returns with its expected id', async () => {
  const session = {
    id: 'rep-1',
    mode: 'read',
    organizationId: 'org-1',
    actor: { id: 'user_x', name: 'Actor' },
    subject: { id: 'subject-1', name: 'Subject' },
    startedAt: 1,
    active: false,
    appId: 'example',
    expiresAt: 100,
  } satisfies OrganizationRepresentation['session']
  const { promise: heldStart, resolve: releaseStart } = deferred<Response>()
  let represented = true
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/organization-representation/start') return heldStart
    if (url === '/api/impersonation/stop') {
      expect(JSON.parse(String(init?.body))).toEqual({ impersonationId: 'rep-1' })
      represented = false
      return Promise.resolve(new Response(JSON.stringify({ stopped: true })))
    }
    if (url === '/api/me')
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ...me,
            subject: represented ? 'subject-1' : 'user_x',
            organizationRepresentation: { enabled: true, session: represented ? session : null },
          } satisfies MeResponse),
        ),
      )
    return Promise.resolve(new Response('{}'))
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  client.setQueryData(['private'], { actorOnly: true })
  configureImpersonation(client, async () => {})
  const switching = switchImpersonation(
    'start',
    { confirmationId: 'c' },
    {
      organizationId: 'org-1',
      subject: { id: 'subject-1', name: 'Subject' },
    },
  )
  await expect(apiFetch('/api/tasks')).rejects.toBeInstanceOf(StalePrincipalError)
  releaseStart(new Response(JSON.stringify({ id: 'rep-1' } satisfies RepresentationStartResponse)))
  await switching
  expect(client.getQueryData(['private'])).toBeUndefined()
  expect(client.getQueryData(meQueryKey)).toMatchObject({
    organizationRepresentation: { session: { id: 'rep-1', active: false } },
  })
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'remote' }),
  )
  await refreshImpersonation()
  await switchImpersonation('stop', { impersonationId: 'rep-1' })
  expect(client.getQueryData(meQueryKey)).toMatchObject({
    subject: 'user_x',
    organizationRepresentation: { session: null },
  })
  const stop = fetchMock.mock.calls.find(([url]) => url === '/api/impersonation/stop')
  expect(new Headers(stop?.[1]?.headers).get('X-Impersonation-Id')).toBe('rep-1')
})

it('allows recovery sign-out but rejects business traffic during representation transition', async () => {
  const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')))
  vi.stubGlobal('fetch', fetchMock)
  beginPrincipalTransition(true)
  try {
    await expect(apiFetch('/api/tasks')).rejects.toBeInstanceOf(StalePrincipalError)
    await signOutAndClearSession(new QueryClient())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/sign-out',
      expect.objectContaining({ method: 'POST' }),
    )
  } finally {
    settlePrincipal('anonymous')
  }
})

it('keeps a remote transition fenced after a failed read and releases it only after coordinator retry', async () => {
  let failure = true
  const fetchMock = vi.fn((url: string) => {
    if (url === '/api/me')
      return Promise.resolve(
        new Response(JSON.stringify(failure ? {} : me), { status: failure ? 503 : 200 }),
      )
    return Promise.resolve(new Response('{}'))
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  client.setQueryData(['private'], { secret: true })
  configureImpersonation(client, async () => {})
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'retry' }),
  )
  await expect(refreshImpersonation()).rejects.toBeDefined()
  expect(client.getQueryData(['private'])).toBeUndefined()
  await expect(apiFetch('/api/tasks')).rejects.toBeInstanceOf(StalePrincipalError)
  failure = false
  await refreshImpersonation()
  await expect(apiFetch('/api/tasks')).resolves.toEqual({})
})

it.each(['established principal', 'remote transition'])(
  'discards old business responses on a definitive 401 after %s',
  async (source) => {
    const { promise: writeResponse, resolve: releaseWrite } = deferred<Response>()
    let identityStatus = 200
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/me')
        return Promise.resolve(
          new Response(JSON.stringify(identityStatus === 200 ? me : {}), {
            status: identityStatus,
          }),
        )
      if (url === '/api/write') return writeResponse
      expect(new Headers(init?.headers).get('X-Impersonation-Id')).toBe('none')
      return Promise.resolve(new Response('{}'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = createAppQueryClient()
    configureImpersonation(client, async () => {})
    await refreshImpersonation()
    client.setQueryData(['private'], { secret: true })
    const write = apiFetch('/api/write', { method: 'POST' })
    identityStatus = 401
    if (source === 'remote transition') {
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'expired' }),
      )
      await expect(apiFetch('/probe')).rejects.toBeInstanceOf(StalePrincipalError)
      expect(fetchMock.mock.calls.some(([url]) => url === '/probe')).toBe(false)
    }
    await expect(refreshImpersonation()).rejects.toMatchObject({ status: 401 })
    expect(client.getQueryData(meQueryKey)).toBeUndefined()
    expect(client.getQueryData(['private'])).toBeUndefined()
    const discardedWrite = expect(write).rejects.toBeInstanceOf(StalePrincipalError)
    releaseWrite(Response.json({ previousPrincipal: true }))
    await discardedWrite
    await expect(apiFetch('/probe')).resolves.toEqual({})
    identityStatus = 200
    await expect(fetchMe()).resolves.toMatchObject({ subject: 'user_x' })
  },
)

it('keeps cached data and an in-flight write when focus confirms the same principal', async () => {
  const { promise: writeResponse, resolve: finishWrite } = deferred<Response>()
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url === '/api/me')
        return Promise.resolve(new Response(JSON.stringify(me), { status: 200 }))
      return writeResponse
    }),
  )

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  const cached = { value: 'preserved' }
  client.setQueryData(['private'], cached)
  const { promise: refreshComplete, resolve: refreshed } = deferred<void>()
  configureImpersonation(client, async () => {
    refreshed()
  })

  const write = apiFetch('/api/write', { method: 'POST' })
  window.dispatchEvent(new Event('focus'))
  await refreshComplete
  expect(client.getQueryData(['private'])).toBe(cached)
  finishWrite(new Response(JSON.stringify({ ok: true }), { status: 200 }))
  await expect(write).resolves.toEqual({ ok: true })
})

it('retains confirmed start and stop recovery until an authoritative refresh succeeds', async () => {
  const info = delegation('imp_1')
  let failMe = true
  const fetchMock = vi.fn((url: string) => {
    if (url.endsWith('/start'))
      return Promise.resolve(new Response(JSON.stringify(impersonationStart(info))))
    if (url.endsWith('/stop'))
      return Promise.resolve(new Response(JSON.stringify({ stopped: true, requestId: 'req' })))
    if (failMe) return Promise.resolve(new Response('{}', { status: 503 }))
    return Promise.resolve(new Response(JSON.stringify(me)))
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  configureImpersonation(client, async () => {})

  await expect(switchImpersonation('start', {})).resolves.toBeUndefined()
  expect(isImpersonationRecoveryPending()).toBe(true)
  await expect(switchImpersonation('stop', { impersonationId: info.id })).resolves.toBeUndefined()
  expect(isImpersonationRecoveryPending()).toBe(true)
  failMe = false
  await refreshImpersonation()
  expect(isImpersonationRecoveryPending()).toBe(false)
})

it('propagates lifecycle POST failures even when refresh also fails', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(new Response('{}', { status: url.endsWith('/start') ? 403 : 503 })),
    ),
  )
  configureImpersonation(
    new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    async () => {},
  )
  await expect(switchImpersonation('start', {})).rejects.toMatchObject({ status: 403 })
  await refreshImpersonation().catch(() => {})
})

it('joins focus refresh to the lifecycle refresh without cancelling it, then reads once more', async () => {
  const info = delegation('imp_2')
  const { promise: started, resolve: startedMe } = deferred<void>()
  const { promise: response, resolve: finishMe } = deferred<Response>()
  const signals: Array<AbortSignal | null | undefined> = []
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/start'))
      return Promise.resolve(new Response(JSON.stringify(impersonationStart(info))))
    signals.push(init?.signal)
    startedMe()
    return signals.length === 1 ? response : Promise.resolve(Response.json(delegatedMe(info)))
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  configureImpersonation(client, async () => {})
  const switching = switchImpersonation('start', {})
  await started
  window.dispatchEvent(new Event('focus'))
  finishMe(new Response(JSON.stringify(delegatedMe(info))))
  await switching
  await vi.waitFor(() => expect(signals).toHaveLength(2))
  expect(signals[0]?.aborted).not.toBe(true)
})

it('replaces an identity read that predates a remote change when focus returns without a notice', async () => {
  const { promise: oldResponse, resolve: releaseOld } = deferred<Response>()
  const { promise: started, resolve: oldStarted } = deferred<void>()
  const info = delegation('ended_remotely')
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      reads += 1
      if (reads > 1) return Promise.resolve(Response.json(me))
      oldStarted()
      return oldResponse
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, delegatedMe(info))
  configureImpersonation(client, async () => {})
  window.dispatchEvent(new Event('focus'))
  await started
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('focus'))
  releaseOld(Response.json(delegatedMe(info)))
  await vi.waitFor(() => {
    expect(client.getQueryData(meQueryKey)).toMatchObject({ subject: 'user_x' })
  })
  expect(reads).toBe(2)
})

it.each([
  ['a successful POST', 'POST', () => Response.json({ private: true }, { status: 201 }), true],
  ['a refused POST', 'POST', () => Response.json({ private: true }, { status: 403 }), false],
  ['an unreadable POST', 'POST', () => new Response('private', { status: 201 }), false],
  ['a lost POST', 'POST', () => Promise.reject(new TypeError('private')), false],
  ['a read', 'GET', () => Response.json({ private: true }), false],
] as const)(
  'withholds %s answered after a notice and reports completion only when known',
  async (_name, method, answer, requestCompleted) => {
    const { promise: answered, resolve: finish } = deferred<void>()
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url === '/api/me' ? Promise.resolve(Response.json(me)) : answered.then<Response>(answer),
      ),
    )
    const client = createAppQueryClient()
    client.setQueryData(meQueryKey, me)
    configureImpersonation(client, async () => {})
    const request = apiFetch('/api/tasks', { method })
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'late' }),
    )
    // The read confirms the same principal; the response must still not come back.
    await refreshImpersonation()
    finish()
    const error = await request.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(StalePrincipalError)
    expect(error).toMatchObject({ requestCompleted })
    expect(`${error}${JSON.stringify(error)}`).not.toContain('private')
  },
)

it.each([
  ['success', 201, true],
  ['refusal', 403, false],
] as const)(
  'withholds a delegated task %s when a remote notice arrives before the local Return settles',
  async (_name, status, requestCompleted) => {
    const info = delegation('returning')
    const { promise: stopResponse, resolve: finishStop } = deferred<Response>()
    const { promise: taskResponse, resolve: finishTask } = deferred<Response>()
    let posts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.endsWith('/stop')) return stopResponse
        if (url === '/api/me') return Promise.resolve(Response.json(me))
        posts += 1
        return taskResponse
      }),
    )
    const client = createAppQueryClient()
    client.setQueryData(meQueryKey, delegatedMe(info))
    configureImpersonation(client, async () => {})
    const returning = switchImpersonation('stop', { impersonationId: info.id })
    const task = apiFetch('/api/tasks', { method: 'POST' })
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'remote' }),
    )
    finishTask(Response.json({ private: true }, { status }))
    const error = await task.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(StalePrincipalError)
    expect(error).toMatchObject({ requestCompleted })
    finishStop(Response.json({ stopped: true, requestId: 'req' }))
    await returning
    expect(client.getQueryData(meQueryKey)).toMatchObject({ subject: 'user_x' })
    expect(posts).toBe(1)
  },
)

it('delivers a channel sender storage echo to a receiver without a channel', async () => {
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.resetModules()
  // The module picks its transport when evaluated, so it must load after the stub.
  const { listenForPrincipalNotice } = await import('./principal-notice')
  const receive = vi.fn()
  listenForPrincipalNotice(receive)
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'channel:1' }),
  )
  expect(receive).toHaveBeenCalledTimes(1)
})

it('discards a pre-notice actor response and refreshes the remote delegation', async () => {
  const info = delegation('remote')
  const { promise: oldResponse, resolve: releaseOld } = deferred<Response>()
  const { promise: started, resolve: oldStarted } = deferred<void>()
  let calls = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      calls += 1
      if (calls === 1) {
        oldStarted()
        return oldResponse
      }
      return Promise.resolve(new Response(JSON.stringify(delegatedMe(info))))
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  configureImpersonation(client, async () => {})
  const refreshing = refreshImpersonation()
  await started
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'remote' }),
  )
  releaseOld(new Response(JSON.stringify(me)))
  await refreshing
  expect(client.getQueryData(meQueryKey)).toMatchObject({
    subject: 'subject',
    impersonation: { id: 'remote' },
  })
})

it('dispatches Return without waiting for a hung delegated refresh', async () => {
  const info = delegation('held')
  const { promise: oldResponse, resolve: releaseOld } = deferred<Response>()
  const { promise: started, resolve: oldStarted } = deferred<void>()
  let meCalls = 0
  let stopped = false
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url.endsWith('/stop')) {
        stopped = true
        return Promise.resolve(new Response(JSON.stringify({ stopped: true, requestId: 'req' })))
      }
      meCalls += 1
      if (meCalls === 1) {
        oldStarted()
        return oldResponse
      }
      return Promise.resolve(new Response(JSON.stringify(me)))
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, delegatedMe(info))
  configureImpersonation(client, async () => {})
  const refreshing = refreshImpersonation()
  await started
  const switching = switchImpersonation('stop', { impersonationId: info.id })
  expect(stopped).toBe(true)
  await switching
  releaseOld(new Response(JSON.stringify(delegatedMe(info))))
  await refreshing
  expect(client.getQueryData(meQueryKey)).toMatchObject({ subject: 'user_x', impersonation: null })
})

it.each(['start', 'stop'] as const)(
  'holds automatic /me refetch until the committed %s POST response settles',
  async (path) => {
    const info = delegation(`automatic_${path}`)
    const delegated = delegatedMe(info)
    const { promise: postResponse, resolve: releasePost } = deferred<Response>()
    let postHeld = true
    let prematureReads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.endsWith(`/${path}`)) return postResponse
        if (postHeld) prematureReads += 1
        return Promise.resolve(new Response(JSON.stringify(path === 'start' ? delegated : me)))
      }),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryDefaults(meQueryKey, { queryFn: fetchMe })
    client.setQueryData(meQueryKey, path === 'start' ? me : delegated)
    configureImpersonation(client, async () => {})

    const switching = switchImpersonation(
      path,
      path === 'start' ? {} : { impersonationId: info.id },
    )
    const refetching = client.refetchQueries({ queryKey: meQueryKey, type: 'all' })
    // Let the query function attempt dispatch while the committed POST response is held.
    await Promise.resolve()
    await Promise.resolve()
    postHeld = false
    releasePost(
      new Response(
        JSON.stringify(
          path === 'start' ? impersonationStart(info) : { stopped: true, requestId: 'req' },
        ),
      ),
    )
    await expect(switching).resolves.toBeUndefined()
    await refetching
    expect(prematureReads).toBe(0)
    expect(client.getQueryData(meQueryKey)).toMatchObject(path === 'start' ? delegated : me)
  },
)

it.each(['success', 'unauthorized'] as const)(
  'does not apply a stale direct /me %s without an AbortSignal',
  async (outcome) => {
    const info = delegation('new')
    const { promise: oldResponse, resolve: releaseOld } = deferred<Response>()
    const { promise: postResponse, resolve: releasePost } = deferred<Response>()
    const { promise: started, resolve: oldStarted } = deferred<void>()
    let reads = 0
    let probeFence: string | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.endsWith('/start')) return postResponse
        if (url === '/probe') {
          probeFence = new Headers(init?.headers).get('X-Impersonation-Id')
          return Promise.resolve(new Response('{}'))
        }
        reads += 1
        if (reads === 1) {
          oldStarted()
          return oldResponse
        }
        return Promise.resolve(new Response(JSON.stringify(me)))
      }),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQueryKey, me)
    configureImpersonation(client, async () => {})
    setImpersonationFence('original')
    const oldRead = fetchMe()
    await started
    const switching = switchImpersonation('start', {})
    releaseOld(
      outcome === 'success'
        ? new Response(JSON.stringify({ ...me, impersonation: info } satisfies MeResponse))
        : new Response('{}', { status: 401 }),
    )
    await expect(oldRead).rejects.toBeInstanceOf(StalePrincipalError)
    await apiFetch('/probe')
    expect(probeFence).toBe('original')
    releasePost(new Response(JSON.stringify(impersonationStart(info))))
    await expect(switching).resolves.toBeUndefined()
  },
)

it('serializes three queued lifecycle POSTs and then unblocks direct readers', async () => {
  const info = delegation('queued')
  // ES2022 does not include Promise.withResolvers.
  const releases: Array<(response: Response) => void> = []
  const posts = Array.from(
    { length: 3 },
    () =>
      new Promise<Response>((resolve) => {
        releases.push(resolve)
      }),
  )
  const dispatched: Array<() => void> = []
  const dispatches = Array.from(
    { length: 3 },
    () =>
      new Promise<void>((resolve) => {
        dispatched.push(resolve)
      }),
  )
  let postCount = 0
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url.endsWith('/start')) {
        const index = postCount++
        dispatched[index]()
        return posts[index]
      }
      reads += 1
      return Promise.resolve(new Response(JSON.stringify(me)))
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  configureImpersonation(client, async () => {})
  const first = switchImpersonation('start', {})
  const second = switchImpersonation('start', {})
  const third = switchImpersonation('start', {})
  const reader = fetchMe()
  await dispatches[0]
  expect(postCount).toBe(1)
  expect(reads).toBe(0)
  releases[0](new Response(JSON.stringify(impersonationStart(info))))
  await dispatches[1]
  expect(postCount).toBe(2)
  expect(reads).toBe(0)
  releases[1](new Response(JSON.stringify(impersonationStart(info))))
  await dispatches[2]
  expect(postCount).toBe(3)
  expect(reads).toBe(0)
  releases[2](new Response(JSON.stringify(impersonationStart(info))))
  await Promise.all([first, second, third, reader])
  expect(reads).toBeGreaterThan(0)
})

it('accepts a fresh representation read started by an observer during recovery', async () => {
  const session = {
    id: 'rep-observer',
    mode: 'read',
    organizationId: 'org-1',
    actor: { id: 'user_x', name: 'Actor' },
    subject: { id: 'subject-1', name: 'Subject' },
    startedAt: 1,
    active: true,
    appId: 'example',
    expiresAt: 100,
  } satisfies OrganizationRepresentation['session']
  const { promise: meResponse, resolve: releaseMe } = deferred<Response>()
  const { promise: meStarted, resolve: startedMe } = deferred<void>()
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url === '/api/organization-representation/start')
        return Promise.resolve(
          new Response(JSON.stringify({ id: session.id } satisfies RepresentationStartResponse)),
        )
      startedMe()
      return meResponse
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  const observer = new QueryObserver(client, {
    queryKey: meQueryKey,
    queryFn: fetchMe,
    enabled: false,
  })
  const unsubscribe = observer.subscribe(() => {})
  const cancel = client.cancelQueries.bind(client)
  const fetchQuery = client.fetchQuery.bind(client)
  const { promise: joined, resolve: coordinatorJoined } = deferred<void>()
  vi.spyOn(client, 'fetchQuery').mockImplementation((...args) => {
    const result = fetchQuery(...args)
    coordinatorJoined()
    return result
  })
  let cancellations = 0
  vi.spyOn(client, 'cancelQueries').mockImplementation(async (...args) => {
    await cancel(...args)
    cancellations += 1
    if (cancellations === 2) void observer.refetch()
  })
  configureImpersonation(client, async () => {})
  const switching = switchImpersonation(
    'start',
    { confirmationId: 'c' },
    {
      organizationId: 'org-1',
      subject: session.subject,
    },
  )
  await meStarted
  await joined
  releaseMe(
    new Response(
      JSON.stringify({
        ...me,
        subject: 'subject-1',
        organizationRepresentation: { enabled: true, session },
      } satisfies MeResponse),
    ),
  )
  await switching
  expect(client.getQueryData(meQueryKey)).toMatchObject({
    organizationRepresentation: { session: { id: session.id } },
  })
  expect(isImpersonationRecoveryPending()).toBe(false)
  unsubscribe()
})

it('keeps recovery when the last observer cancels and reverts the delegated me refresh', async () => {
  const info = delegation('imp_departure')
  const delegated = delegatedMe(info)
  const { promise: started, resolve: startedMe } = deferred<void>()
  let aborted = false
  let meRequests = 0
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/start'))
        return Promise.resolve(new Response(JSON.stringify(impersonationStart(info))))
      meRequests += 1
      if (meRequests > 1) return Promise.resolve(new Response(JSON.stringify(delegated)))
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        signal?.addEventListener('abort', () => {
          aborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
        startedMe()
      })
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  const observer = new QueryObserver(client, {
    queryKey: meQueryKey,
    queryFn: fetchMe,
    enabled: false,
  })
  const unsubscribe = observer.subscribe(() => {})
  configureImpersonation(client, async () => {})
  const switching = switchImpersonation('start', {})
  await started
  expect(isImpersonationRecoveryPending()).toBe(true)
  expect(client.getQueryState(meQueryKey)?.fetchStatus).toBe('fetching')
  unsubscribe()
  await switching
  expect(aborted).toBe(true)
  expect(meRequests).toBe(1)
  expect(client.getQueryData(meQueryKey)).toEqual(me)
  expect(isImpersonationRecoveryPending()).toBe(true)
  await refreshImpersonation()
  expect(meRequests).toBe(2)
  expect(client.getQueryData(meQueryKey)).toEqual(delegated)
  expect(isImpersonationRecoveryPending()).toBe(false)
})

it('re-reads a channel receiver from storage-only and the native channel, not the storage echo', async () => {
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      reads += 1
      return Response.json(me)
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQueryKey, me)
  configureImpersonation(client, async () => {})
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'remote' }),
  )
  await vi.waitFor(() => expect(reads).toBe(1))
  notifyPrincipalChange()
  const echo = localStorage.getItem('kit.impersonation.notice')
  const cached = { secret: true }
  client.setQueryData(['private'], cached)
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: echo }),
  )
  expect(client.getQueryData(['private'])).toBe(cached)
  const other = new BroadcastChannel('kit.impersonation')
  try {
    other.postMessage('changed')
    await vi.waitFor(() => {
      expect(client.getQueryData(['private'])).toBeUndefined()
      expect(reads).toBe(2)
    })
  } finally {
    other.close()
  }
})
