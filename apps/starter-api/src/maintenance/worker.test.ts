import { resolveVisualIdentity } from '@kit/ui/visual-identity'
import { afterEach, expect, it, vi } from 'vitest'
import { createStarterHttpFixture } from '../test/d1-route-fixture'
import worker, { createMaintenanceWorker } from './worker'

const web = 'https://web.example.test'
const api = 'https://api.example.test'
const env = {
  MAINTENANCE_MODE: 'on',
  WEB_HOST: 'web.example.test',
  HEALTH_HOST: 'api.example.test',
  PUBLIC_NAME: 'Example service',
  PUBLIC_REASON: 'Scheduled work',
}
const navigation = { accept: 'text/html' }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each(['off', undefined])(
  'passes POST and response through intact with mode %s',
  async (mode) => {
    const request = new Request(`${web}/api/items?view=full`, {
      method: 'POST',
      headers: { authorization: 'Bearer example', 'content-type': 'application/json' },
      body: '{"name":"item"}',
    })
    const created = new Response('created', { status: 201, headers: { 'x-origin': 'yes' } })
    const origin = vi.fn(async () => created)
    vi.stubGlobal('fetch', origin)
    const response = await worker.fetch(request, { ...env, MAINTENANCE_MODE: mode })
    expect(origin).toHaveBeenCalledExactlyOnceWith(request)
    expect(await request.text()).toBe('{"name":"item"}')
    expect(response).toBe(created)
  },
)

it.each([
  ['GET', `${web}/dashboard`],
  ['GET', `${web}/assets/app.js`],
  ['GET', `${web}/api/items`],
  ['POST', `${web}/api/items`],
  ['POST', `${web}/mcp`],
  ['POST', `${web}/mcp-key`],
  ['GET', `${web}/.well-known/oauth-authorization-server`],
  ['GET', `${web}/.well-known/oauth-protected-resource/mcp`],
  ['GET', `${web}/authorize`],
  ['POST', `${web}/token`],
  ['POST', `${web}/register`],
  ['OPTIONS', `${web}/api/items`],
  ['GET', `${api}/health/`],
  ['GET', `${api}/healthcheck`],
  ['GET', `${api}/health/details`],
  ['GET', `${api}/Health`],
  ['GET', `${api}/%68ealth`],
  ['GET', `${api}/api/health`],
  ['GET', `${api}/health?`],
  ['GET', `${api}/health?extra=1`],
  ['GET', `${web}/health`],
  ['POST', `${api}/health`],
  ['OPTIONS', `${api}/health`],
  ['GET', 'https://mcp.example.test/'],
])('blocks %s %s without forwarding', async (method, url) => {
  const origin = vi.fn()
  vi.stubGlobal('fetch', origin)
  const response = await worker.fetch(new Request(url, { method, headers: navigation }), env)
  expect(response.status).toBe(503)
  expect(response.headers.get('cache-control')).toContain('no-store')
  if (url !== `${web}/dashboard` && url !== `${web}/health` && url !== `${web}/assets/app.js`) {
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toMatchObject({ error: 'maintenance' })
  }
  expect(origin).not.toHaveBeenCalled()
})

it('blocks upgrades on the probe and sends no body on a closed HEAD', async () => {
  const origin = vi.fn()
  vi.stubGlobal('fetch', origin)
  const upgrade = new Request(`${api}/health`, { headers: { upgrade: 'websocket' } })
  expect((await worker.fetch(upgrade, env)).status).toBe(503)
  const head = await worker.fetch(new Request(web, { method: 'HEAD', headers: navigation }), env)
  expect(head.status).toBe(503)
  expect(await head.text()).toBe('')
  expect(origin).not.toHaveBeenCalled()
})

it.each(['GET', 'HEAD'])(
  'makes an anonymous %s probe without following redirects',
  async (method) => {
    const redirect = new Response(null, { status: 302, headers: { location: '/elsewhere' } })
    const origin = vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
      const probe = new Request(input, init)
      expect(probe.url).toBe(`${api}/health`)
      expect(probe.method).toBe(method)
      expect(probe.redirect).toBe('manual')
      expect(probe.cache).toBe('no-store')
      expect(probe.headers.has('authorization')).toBe(false)
      expect(probe.headers.has('cookie')).toBe(false)
      return redirect
    })
    vi.stubGlobal('fetch', origin)
    const request = new Request(`http://${env.HEALTH_HOST}/health`, {
      method,
      headers: { authorization: 'Bearer example', cookie: 'session=example' },
    })
    expect(await worker.fetch(request, env)).toBe(redirect)
    expect(origin).toHaveBeenCalledOnce()
  },
)

it('stays closed across real application version changes and isolates another environment', async () => {
  const app = createStarterHttpFixture()
  const origin = vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    return app.request(new URL(request.url).pathname, { method: request.method })
  })
  vi.stubGlobal('fetch', origin)
  const blocked = new Request(`${web}/api/me`)
  const other = new Request('https://staging.example.test/api/me')
  const staging = { MAINTENANCE_MODE: 'off' }
  expect((await worker.fetch(blocked, { ...env, MAINTENANCE_MODE: 'off' })).status).toBe(401)
  origin.mockClear()
  for (const tag of ['a'.repeat(40), 'b'.repeat(40)]) {
    app.env.CF_VERSION_METADATA = { tag, id: 'release', timestamp: '2026-01-01T10:00:00Z' }
    const probe = await worker.fetch(new Request(`${api}/health`), env)
    expect(probe.status).toBe(200)
    expect(probe.headers.get('cache-control')).toContain('no-store')
    expect(await probe.json()).toEqual({ ok: true, versionTag: tag })
    expect((await worker.fetch(blocked, env)).status).toBe(503)
    expect((await worker.fetch(other, staging)).status).toBe(401)
  }
  expect(origin).toHaveBeenCalledTimes(4)
  const restored = await worker.fetch(blocked, { ...env, MAINTENANCE_MODE: 'off' })
  expect(restored.status).toBe(401)
  origin.mockResolvedValueOnce(new Response('unhealthy', { status: 503 }))
  const failure = await worker.fetch(new Request(`${api}/health`), env)
  expect(failure.status).toBe(503)
  expect(await failure.text()).toBe('unhealthy')
})

it.each(['GET', 'POST'])(
  'serves standalone HTML on %s and offers only a fresh GET',
  async (method) => {
    const origin = vi.fn()
    vi.stubGlobal('fetch', origin)
    const request = new Request(`${web}/save?secret=private-query`, {
      method,
      headers: { ...navigation, cookie: 'session=private-cookie' },
      body: method === 'POST' ? 'private-write' : null,
    })
    const response = await worker.fetch(request, env)
    const html = await response.text()
    expect(response.status).toBe(503)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(html).toContain(env.PUBLIC_NAME)
    expect(html).toContain(env.PUBLIC_REASON)
    expect(html).toMatch(/<a [^>]*href="\/"/)
    expect(html).not.toMatch(/private-|<form\b|<time\b|<script\b|\bsrc=/)
    expect(origin).not.toHaveBeenCalled()
  },
)

it('serves a readable local mark, isolated artwork and the selected public translation', async () => {
  const identity = resolveVisualIdentity({
    document: { displayName: 'Aster Product', assets: { icon: 'marks/aster.svg' } },
  })
  const artwork =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><style>circle{fill:blue}</style><circle cx="8" cy="8" r="7"/></svg>'
  const branded = createMaintenanceWorker(identity, { 'marks/aster.svg': artwork })
  const request = new Request(web, {
    headers: { ...navigation, 'Accept-Language': 'fr;q=0.4, en-GB;q=0.9' },
  })
  const settings = { ...env, PUBLIC_NAME: ' ', PUBLIC_REASON_EN: 'Service checks in progress.' }
  const response = await branded.fetch(request, settings)
  const html = await response.text()
  expect(response.status).toBe(503)
  expect(response.headers.get('content-language')).toBe('en')
  expect(response.headers.has('set-cookie')).toBe(false)
  expect(html).toContain('<title>Maintenance — Aster Product</title>')
  expect(html).toContain('Maintenance in progress')
  expect(html).toContain(settings.PUBLIC_REASON_EN)
  expect(html).toContain('aria-hidden="true">A</span>')
  expect(html).toContain(`src="data:image/svg+xml,${encodeURIComponent(artwork)}"`)
  expect(html).not.toContain('<style>circle')
  expect(response.headers.get('content-security-policy')).toContain('img-src data:')

  const fallback = await createMaintenanceWorker(identity).fetch(request, settings)
  const fallbackHtml = await fallback.text()
  expect(fallbackHtml).toContain('aria-hidden="true">A</span>')
  expect(fallbackHtml).not.toContain('data:image/svg+xml')
  expect(fallbackHtml).toContain(settings.PUBLIC_REASON_EN)
})

it('preserves the legacy French reason without serving it as English', async () => {
  const settings = { ...env, PUBLIC_REASON: 'Travaux planifiés.' }
  const fallback = await worker.fetch(
    new Request(web, { headers: { ...navigation, 'Accept-Language': 'en' } }),
    settings,
  )
  expect(fallback.headers.get('content-language')).toBe('en')
  const fallbackHtml = await fallback.text()
  expect(fallbackHtml).toContain('The service is temporarily unavailable for maintenance.')
  expect(fallbackHtml).not.toContain(settings.PUBLIC_REASON)

  const french = await worker.fetch(
    new Request(web, { headers: { ...navigation, 'Accept-Language': 'fr-CA, en;q=0.5' } }),
    settings,
  )
  expect(french.headers.get('content-language')).toBe('fr')
  expect(await french.text()).toContain(settings.PUBLIC_REASON)
})

it('escapes public text, honors the offset and reports an overrun without reopening', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2032-04-05T10:29:59Z'))
  const origin = vi.fn()
  vi.stubGlobal('fetch', origin)
  const request = new Request(web, { headers: navigation })
  const settings = {
    ...env,
    PUBLIC_NAME: '  Service <b>One</b>  ',
    PUBLIC_REASON: '  Work & <script>example()</script>  ',
    ESTIMATED_RETURN: '2032-04-05T12:30:00+02:00',
  }
  const response = await worker.fetch(request, settings)
  const html = await response.text()
  expect(html).toContain('Service &lt;b&gt;One&lt;/b&gt;')
  expect(html).toContain('Work &amp; &lt;script&gt;example()&lt;/script&gt;')
  expect(html).toContain('2032-04-05T10:30:00.000Z')
  const nonce = response.headers.get('content-security-policy')?.match(/script-src 'nonce-([^']+)'/)
  expect(html).toContain(`<script nonce="${nonce?.[1]}">`)
  vi.setSystemTime(new Date('2032-04-05T10:30:00Z'))
  const extended = await worker.fetch(request, settings)
  expect(extended.status).toBe(503)
  expect(await extended.text()).toContain('Maintenance prolongée')
  expect(origin).not.toHaveBeenCalled()
})

it.each(['not-a-date', '2032-04-05T12:30:00', '2032-02-31T12:30Z', ''])(
  'omits invalid estimate %s',
  async (estimate) => {
    const request = new Request(web, { headers: navigation })
    const response = await worker.fetch(request, { ...env, ESTIMATED_RETURN: estimate })
    expect(response.status).toBe(503)
    expect(await response.text()).not.toMatch(/<time\b|<script\b|Maintenance prolongée/)
  },
)
