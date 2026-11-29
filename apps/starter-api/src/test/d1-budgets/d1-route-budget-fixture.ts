import { countD1RoundTrips } from '@kit/db/testing'
import { expect } from 'vitest'
import { createStarterHttpFixture, starterTestOrigin } from '../d1-route-fixture'

export const routeFixtureCredentials = {
  email: 'route-budget@example.test',
  password: crypto.randomUUID(),
  name: 'Route Budget Fixture',
}

type Route = `${string} /${string}`
type MeasureOptions = {
  path?: string
  headers?: HeadersInit
  body?: unknown
  status?: number
  exact?: boolean
}

function headersWithOrigin(init?: HeadersInit) {
  const headers = new Headers(init)
  if (!headers.has('origin')) headers.set('origin', starterTestOrigin)
  return headers
}

export async function createRouteFixture() {
  const { env, request: dispatch } = createStarterHttpFixture()
  const request = (path: string, init?: RequestInit) =>
    dispatch(path, { ...init, headers: headersWithOrigin(init?.headers) })
  const signup = await request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(routeFixtureCredentials),
  })
  expect(signup.status, 'test session signup').toBe(200)
  const cookie = signup.headers.get('set-cookie')?.split(';', 1)[0]
  if (!cookie) throw new Error('Test session signup did not set a cookie')

  const measure = async (route: Route, ceiling: number, options: MeasureOptions = {}) => {
    const split = route.indexOf(' ')
    const method = route.slice(0, split)
    const path = options.path ?? route.slice(split + 1)
    const headers = headersWithOrigin(options.headers)
    const apiKey = headers.has('authorization')
    if (!(headers.has('cookie') || apiKey)) headers.set('cookie', cookie)
    const body = JSON.stringify(options.body)
    if (body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }
    const counted = countD1RoundTrips(env.DB)
    const response = await dispatch(path, { method, headers, body }, { ...env, DB: counted.db })
    const label = apiKey ? `${route} (api-key)` : route
    expect(response.status, label).toBe(options.status ?? 200)
    if (options.exact) expect(counted.count, `${label}: D1 round trips`).toBe(ceiling)
    else counted.assertAtMost(label, ceiling)
    return response
  }
  return { env, request, cookie, measure }
}
