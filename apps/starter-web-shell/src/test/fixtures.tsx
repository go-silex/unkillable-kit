import type { MeOrg, MeResponse } from '@kit/api-client/me'
import { render } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'
import { App, createAppQueryClient } from '../app'
import { createAppRouter } from '../router'

export const alpha: MeOrg = {
  id: 'org-a',
  name: 'Alpha',
  slug: 'alpha',
  kind: 'client',
  status: 'active',
  role: 'owner',
}
export const beta: MeOrg = { ...alpha, id: 'org-b', name: 'Beta', slug: 'beta', role: 'member' }

export function session(orgs: MeOrg[] = [alpha, beta]): MeResponse {
  return {
    subject: 'user-1',
    email: 'person@example.test',
    name: 'Person',
    authMethod: 'session',
    platformRole: null,
    orgs,
    impersonation: null,
    impersonationPermissions: { read: false, write: false },
    requestId: 'request-1',
  }
}

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function members(...userIds: string[]) {
  return { members: userIds.map((userId) => ({ id: `m-${userId}`, userId, role: 'member' })) }
}

type Handler = (path: string, init?: RequestInit) => Response | Promise<Response>

/** Stubs fetch; every request must send cookies and be handled. */
export function stubApi(handler: Handler) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.credentials !== 'include') throw new Error('request without cookies')
    return handler(String(input), init)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

export function mount(
  path: string,
  router: ReturnType<typeof createAppRouter> = createAppRouter(),
) {
  const queryClient = createAppQueryClient()
  window.history.replaceState(null, '', path)
  const user = userEvent.setup()
  render(<App router={router} queryClient={queryClient} />)
  return { user, queryClient, router }
}
