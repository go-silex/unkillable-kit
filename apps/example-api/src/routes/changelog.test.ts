import { changelogViewSchema, defineChangelog } from '@kit/changelog'
import { expect, it, vi } from 'vitest'
import { createApp } from '../app'
import { requireSession } from '../middleware/require-session'
import { mintApiKey } from '../services/auth'
import { bearerHeaders, sessionHeaders } from '../test/api-fixture'
import { createRouteFixture } from '../test/d1-route-fixture'
import { createMemoryEnv } from '../test/memory-env'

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

it('requires a session for the list and the media', async () => {
  const app = createApp()
  const env = createMemoryEnv()
  for (const path of ['/api/changelog', mediaPath]) {
    expect((await app.request(path, {}, env)).status, path).toBe(401)
  }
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
