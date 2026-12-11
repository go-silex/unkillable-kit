import { changelogViewSchema, defineChangelog } from '@kit/changelog'
import { expect, it, vi } from 'vitest'
import { requireSession } from '../middleware/require-session'
import { mintApiKey } from '../services/auth'
import { bearerHeaders, sessionHeaders } from '../test/api-fixture'
import { createRouteFixture } from '../test/d1-route-fixture.test-support'

const { mediaKey } = vi.hoisted(() => ({ mediaKey: `${'a'.repeat(64)}.gif` }))
const mediaPath = `/api/changelog/media/${mediaKey}`
const storageKey = `changelog/${mediaKey}`
const gif = 'GIF89a'

vi.mock(import('../middleware/require-session'), { spy: true })

vi.mock(import('../changelog/catalog'), async (importOriginal) => {
  const { catalog } = await importOriginal()
  return {
    catalog: defineChangelog({
      ...catalog,
      releases: catalog.releases.map((release, index) =>
        index === 0 ? { ...release, media: [{ key: mediaKey, alt: { fr: 'Aperçu' } }] } : release,
      ),
    }),
  }
})

it('answers 401 without a session, before any bucket read and with no media response', async () => {
  const { app, env } = await createRouteFixture()
  await env.BUCKET.put(storageKey, gif)
  const get = vi.spyOn(env.BUCKET, 'get')
  const head = vi.fn(async () => null)
  Object.assign(env.BUCKET, { head })
  const forged = sessionHeaders('better-auth.session_token=forged')
  const requests = [
    ['/api/changelog', 'GET', {}],
    ['/api/changelog', 'GET', forged],
    [mediaPath, 'GET', {}],
    [mediaPath, 'GET', forged],
    [mediaPath, 'GET', { Range: 'bytes=0-1' }],
    [mediaPath, 'GET', { 'If-None-Match': '"gif"' }],
    [mediaPath, 'HEAD', {}],
    [mediaPath, 'HEAD', { 'If-None-Match': '"gif"' }],
  ] as const
  for (const [path, method, headers] of requests) {
    const label = `${method} ${path} ${Object.keys(headers).join(',')}`
    const response = await app.request(path, { method, headers }, env)
    expect(response.status, label).toBe(401)
    // No freshness information: a 401 is not heuristically cacheable (RFC 9111 § 4.2.2).
    const cacheControl = response.headers.get('Cache-Control')
    const directives = cacheControl?.split(',').map((part) => part.trim().toLowerCase())
    expect(cacheControl === null || directives?.includes('no-store'), label).toBe(true)
    if (cacheControl === null) expect(response.headers.get('Expires'), label).toBeNull()
    for (const name of ['ETag', 'Last-Modified', 'Content-Range', 'Accept-Ranges']) {
      expect(response.headers.get(name), `${label} ${name}`).toBeNull()
    }
    expect(response.headers.get('Content-Type') ?? '', label).not.toMatch(/^(image|video)\//)
    const body = await response.text()
    expect(body, label).not.toContain(gif)
    if (method === 'GET') expect(JSON.parse(body), label).toMatchObject({ error: {} })
  }
  expect(get).not.toHaveBeenCalled()
  expect(head).not.toHaveBeenCalled()
})

it('rejects an API key even when it has the read scope', async () => {
  const { app, db, env } = await createRouteFixture()
  const orgId = 'org_acme'
  const { key } = await mintApiKey(db, 'user_staff', { organizationId: orgId, scopes: ['read'] })
  for (const path of ['/api/changelog', mediaPath]) {
    expect(
      (await app.request(path, { headers: bearerHeaders(key, orgId) }, env)).status,
      path,
    ).toBe(403)
  }
})

it('returns localized release notes with a private cache and same-API media URL', async () => {
  const { app, cookie, env } = await createRouteFixture()
  const headers = sessionHeaders(cookie)
  vi.mocked(requireSession).mockClear()
  const response = await app.request('/api/changelog?locale=unknown', { headers }, env)
  expect(response.status).toBe(200)
  expect(requireSession).toHaveBeenCalledTimes(1)
  expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
  const view = changelogViewSchema.parse(await response.json())
  expect(view.locale).toBe('fr')
  expect(view.releases[0]).toMatchObject({
    title: 'Retrouvez une version plus vite',
    latest: true,
    media: [{ url: mediaPath, alt: 'Aperçu' }],
  })

  const english = await app.request('/api/changelog?locale=en', { headers }, env)
  expect(english.status).toBe(200)
  expect(changelogViewSchema.parse(await english.json()).releases[0]?.title).toBe(
    'Find a release faster',
  )

  const invalid = await app.request(`/api/changelog?locale=${'x'.repeat(65)}`, { headers }, env)
  expect(invalid.status).toBe(400)
  expect(await invalid.json()).toMatchObject({ error: { message: 'Invalid changelog query' } })
})

it('streams only catalog media from the changelog prefix, and serves HEAD without a body read', async () => {
  const { app, cookie, env } = await createRouteFixture()
  await env.BUCKET.put(storageKey, gif)
  Object.assign(env.BUCKET, {
    async head(key: string) {
      return key === storageKey ? { key, size: gif.length, httpEtag: '"gif"' } : null
    },
  })
  const headers = sessionHeaders(cookie)
  vi.mocked(requireSession).mockClear()
  const response = await app.request(mediaPath, { headers }, env)
  expect(response.status).toBe(200)
  expect(requireSession).toHaveBeenCalledTimes(1)
  expect(response.headers.get('Content-Type')).toBe('image/gif')
  expect(await response.text()).toBe(gif)

  const get = vi
    .spyOn(env.BUCKET, 'get')
    .mockRejectedValueOnce(new Error('HEAD must not read the body'))
  const head = await app.request(mediaPath, { method: 'HEAD', headers }, env)
  expect(head.status).toBe(200)
  expect(head.headers.get('Content-Length')).toBe('6')
  expect(head.body).toBeNull()
  expect(get).not.toHaveBeenCalled()
  get.mockRestore()

  const unlisted = `${'b'.repeat(64)}.gif`
  await env.BUCKET.put(`changelog/${unlisted}`, gif)
  const missing = await app.request(`/api/changelog/media/${unlisted}`, { headers }, env)
  expect(missing.status).toBe(404)
  expect(await missing.json()).toMatchObject({ error: { message: 'Not found' } })
})
